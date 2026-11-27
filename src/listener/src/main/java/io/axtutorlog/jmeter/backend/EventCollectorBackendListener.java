package io.axtutorlog.jmeter.backend;

import java.net.URI;
import java.net.URISyntaxException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.apache.jmeter.config.Arguments;
import org.apache.jmeter.samplers.SampleResult;
import org.apache.jmeter.visualizers.backend.BackendListenerClient;
import org.apache.jmeter.visualizers.backend.BackendListenerContext;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * JMeter 5.6.3 Backend Listener which prepares event-contract-v1 batches.
 *
 * <p>Delivery is intentionally at-most-once: a failed request is logged and its
 * batch is dropped. Retrying here would risk duplicate load-test samples until
 * the collector supports an idempotency key.</p>
 *
 * <p>Threading: JMeter calls {@code handleSampleResults} from its single listener worker thread, and test
 * threads block only when that worker falls behind its queue. HTTP therefore never runs on the worker: one
 * daemon sender thread posts every batch, flushes what has piled up every {@code flushIntervalMillis}
 * whether or not new samples arrive, and at teardown sends the rest and the ended marker in order.
 * {@code pendingEvents}, the counters and {@code queuedBatches} are guarded by {@code this}; no lock is held
 * during a request.</p>
 */
public final class EventCollectorBackendListener implements BackendListenerClient {
    private static final Logger LOG = LoggerFactory.getLogger(EventCollectorBackendListener.class);
    public static final String COLLECTOR_URL = "collectorUrl";
    public static final String BATCH_SIZE = "batchSize";
    public static final String FLUSH_INTERVAL_MILLIS = "flushIntervalMillis";
    public static final String CONNECT_TIMEOUT_MILLIS = "connectTimeoutMillis";
    public static final String REQUEST_TIMEOUT_MILLIS = "requestTimeoutMillis";
    /** Batches waiting for the sender beyond this are dropped (at-most-once) instead of growing memory while the collector is slow. */
    static final int MAX_QUEUED_BATCHES = 100;
    /** How long teardown waits for the remaining batches and the ended marker. */
    static final long TEARDOWN_WAIT_MILLIS = 10_000;

    private CollectorConfiguration configuration;
    private final List<SampleEventV1> pendingEvents = new ArrayList<>();
    private int queuedBatches;
    private ScheduledExecutorService sender;
    private long normalizedCount;
    private long successfulBatchCount;
    private long failedBatchCount;
    private long droppedEventCount;
    private HttpClient httpClient;

    @Override
    public Arguments getDefaultParameters() {
        Arguments arguments = new Arguments();
        arguments.addArgument(COLLECTOR_URL, "http://127.0.0.1:8765/events");
        arguments.addArgument(BATCH_SIZE, "100");
        arguments.addArgument(FLUSH_INTERVAL_MILLIS, "1000");
        arguments.addArgument(CONNECT_TIMEOUT_MILLIS, "1000");
        arguments.addArgument(REQUEST_TIMEOUT_MILLIS, "2000");
        return arguments;
    }

    @Override
    public synchronized void setupTest(BackendListenerContext context) {
        configuration = CollectorConfiguration.from(context);
        httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(configuration.connectTimeoutMillis()))
                .build();
        pendingEvents.clear();
        normalizedCount = 0;
        successfulBatchCount = 0;
        failedBatchCount = 0;
        droppedEventCount = 0;
        queuedBatches = 0;
        LOG.info("event-collector listener initialized (collectorUrl={}, batchSize={}, flushIntervalMillis={})",
                configuration.collectorUrl(), configuration.batchSize(), configuration.flushIntervalMillis());
        sendTestTree();
        sendLifecycle("started");
        sender = Executors.newSingleThreadScheduledExecutor(task -> {
            Thread thread = new Thread(task, "event-collector-sender");
            thread.setDaemon(true);
            return thread;
        });
        long interval = configuration.flushIntervalMillis();
        sender.scheduleAtFixedRate(this::flushOnInterval, interval, interval, TimeUnit.MILLISECONDS);
    }

    @Override
    public synchronized void handleSampleResults(
            List<SampleResult> sampleResults, BackendListenerContext context) {
        ensureConfigured();
        for (SampleResult result : sampleResults) {
            try {
                pendingEvents.add(SampleEventNormalizer.normalize(result));
            } catch (RuntimeException exception) {
                // An exception here would end JMeter's listener worker thread and silently
                // lose every later sample, so skip only this one.
                droppedEventCount++;
                LOG.warn("event-collector sample skipped (label={}, failure={})", result.getSampleLabel(), exception.toString());
                continue;
            }
            normalizedCount++;
            if (pendingEvents.size() >= configuration.batchSize()) {
                enqueue(takePending(), "batch-size");
            }
        }
    }

    /**
     * Not synchronized: it waits for the sender, whose tasks take the lock to record results.
     * JMeter calls it only after the listener worker has handled the last sample.
     */
    @Override
    public void teardownTest(BackendListenerContext context) {
        ScheduledExecutorService stopping;
        List<SampleEventV1> rest;
        synchronized (this) {
            if (configuration == null || sender == null) return;
            stopping = sender;
            sender = null;
            rest = takePending();
        }
        // Same single thread as every earlier batch, so the ended marker follows them.
        stopping.execute(() -> {
            if (!rest.isEmpty()) send(rest, "teardown");
            sendLifecycle("ended");
        });
        // Cancels the interval task; tasks already submitted still run.
        stopping.shutdown();
        try {
            if (!stopping.awaitTermination(TEARDOWN_WAIT_MILLIS, TimeUnit.MILLISECONDS)) {
                LOG.warn("event-collector sender did not finish within {} ms; remaining batches are dropped", TEARDOWN_WAIT_MILLIS);
                stopping.shutdownNow();
            }
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            stopping.shutdownNow();
        }
    }

    /** Package-visible diagnostics for unit tests and future health reporting. */
    synchronized ListenerMetrics metrics() {
        return new ListenerMetrics(normalizedCount, successfulBatchCount, failedBatchCount,
                droppedEventCount, pendingEvents.size());
    }

    private void ensureConfigured() {
        if (configuration == null) {
            throw new IllegalStateException("setupTest must run before receiving samples");
        }
    }

    /** Caller holds the lock. */
    private List<SampleEventV1> takePending() {
        List<SampleEventV1> batch = List.copyOf(pendingEvents);
        pendingEvents.clear();
        return batch;
    }

    /** Caller holds the lock. Hands a full batch to the sender thread without waiting for it. */
    private void enqueue(List<SampleEventV1> batch, String reason) {
        if (queuedBatches >= MAX_QUEUED_BATCHES) {
            recordFailedBatch(reason, batch.size(), "sender backlog full (" + MAX_QUEUED_BATCHES + " batches)");
            return;
        }
        queuedBatches++;
        sender.execute(() -> {
            try {
                send(batch, reason);
            } finally {
                synchronized (this) {
                    queuedBatches--;
                }
            }
        });
    }

    /** Sender thread, every flushIntervalMillis: sends whatever piled up, even if no sample arrived since. */
    private void flushOnInterval() {
        List<SampleEventV1> batch;
        synchronized (this) {
            batch = takePending();
        }
        try {
            if (!batch.isEmpty()) send(batch, "interval");
        } catch (RuntimeException exception) {
            // An exception would cancel the periodic task and stop interval delivery for the rest of the test.
            recordFailedBatch("interval", batch.size(), exception.toString());
        }
    }

    /** Sender thread only; holds no lock during the request. */
    private void send(List<SampleEventV1> batch, String reason) {
        String body = EventBatchJson.serialize(batch);
        HttpRequest request = HttpRequest.newBuilder(configuration.collectorUrl())
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .timeout(Duration.ofMillis(configuration.requestTimeoutMillis()))
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        try {
            HttpResponse<Void> response = httpClient.send(request, HttpResponse.BodyHandlers.discarding());
            if (response.statusCode() >= 200 && response.statusCode() < 300) {
                long delivered;
                synchronized (this) {
                    delivered = ++successfulBatchCount;
                }
                LOG.info("event-collector batch delivered (reason={}, events={}, status={}, deliveredBatches={})",
                        reason, batch.size(), response.statusCode(), delivered);
            } else {
                recordFailedBatch(reason, batch.size(), "HTTP " + response.statusCode());
            }
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            recordFailedBatch(reason, batch.size(), "request interrupted");
        } catch (Exception exception) {
            recordFailedBatch(reason, batch.size(), exception.getClass().getSimpleName() + ": " + exception.getMessage());
        }
    }

    /** The plan JMeter is running (unsaved GUI edits included), best-effort like lifecycle markers. */
    private void sendTestTree() {
        String tree = TestTreeCapture.capture();
        if (tree == null) {
            LOG.warn("event-collector test tree not captured; the collector keeps its registered plan");
            return;
        }
        HttpRequest request = HttpRequest.newBuilder(configuration.collectorUrl().resolve("/api/test-tree"))
                .header("Content-Type", "application/json")
                .timeout(Duration.ofMillis(configuration.requestTimeoutMillis()))
                .POST(HttpRequest.BodyPublishers.ofString(tree))
                .build();
        try {
            httpClient.send(request, HttpResponse.BodyHandlers.discarding());
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            LOG.warn("event-collector test tree not delivered (request interrupted)");
        } catch (Exception exception) {
            LOG.warn("event-collector test tree not delivered ({})", exception.getMessage());
        }
    }

    /** Lifecycle markers are best-effort and are not counted as sample batches. */
    private void sendLifecycle(String phase) {
        HttpRequest request = HttpRequest.newBuilder(configuration.collectorUrl())
                .header("Content-Type", "application/json")
                .timeout(Duration.ofMillis(configuration.requestTimeoutMillis()))
                .POST(HttpRequest.BodyPublishers.ofString(
                        EventBatchJson.testLifecycle(phase, System.currentTimeMillis())))
                .build();
        try {
            httpClient.send(request, HttpResponse.BodyHandlers.discarding());
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            LOG.warn("event-collector test {} marker not delivered (request interrupted)", phase);
        } catch (Exception exception) {
            LOG.warn("event-collector test {} marker not delivered ({})", phase, exception.getMessage());
        }
    }

    private synchronized void recordFailedBatch(String reason, int eventCount, String detail) {
        failedBatchCount++;
        droppedEventCount += eventCount;
        LOG.warn("event-collector batch dropped (reason={}, events={}, failure={}, policy=at-most-once-no-retry)",
                reason, eventCount, detail);
    }

    record ListenerMetrics(long normalized, long successfulBatches, long failedBatches,
                           long droppedEvents, int pending) {
    }

    private record CollectorConfiguration(URI collectorUrl, int batchSize, long flushIntervalMillis,
                                          long connectTimeoutMillis, long requestTimeoutMillis) {
        static CollectorConfiguration from(BackendListenerContext context) {
            Objects.requireNonNull(context, "context");
            String urlValue = context.getParameter(COLLECTOR_URL, "http://127.0.0.1:8765/events");
            String batchValue = context.getParameter(BATCH_SIZE, "100");
            String intervalValue = context.getParameter(FLUSH_INTERVAL_MILLIS, "1000");
            String connectTimeout = context.getParameter(CONNECT_TIMEOUT_MILLIS, "1000");
            String requestTimeout = context.getParameter(REQUEST_TIMEOUT_MILLIS, "2000");
            return new CollectorConfiguration(parseHttpUrl(urlValue), positiveInt(BATCH_SIZE, batchValue),
                    positiveLong(FLUSH_INTERVAL_MILLIS, intervalValue),
                    positiveLong(CONNECT_TIMEOUT_MILLIS, connectTimeout),
                    positiveLong(REQUEST_TIMEOUT_MILLIS, requestTimeout));
        }

        private static URI parseHttpUrl(String value) {
            try {
                URI uri = new URI(value);
                if (( !"http".equalsIgnoreCase(uri.getScheme()) && !"https".equalsIgnoreCase(uri.getScheme()))
                        || uri.getHost() == null || !isLoopbackHost(uri.getHost())) {
                    throw new IllegalArgumentException(COLLECTOR_URL + " must be an absolute loopback HTTP(S) URL");
                }
                return uri;
            } catch (URISyntaxException exception) {
                throw new IllegalArgumentException(COLLECTOR_URL + " is not a valid URI", exception);
            }
        }

        private static boolean isLoopbackHost(String host) {
            return "localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host)
                    || "::1".equals(host) || "[::1]".equals(host);
        }

        private static int positiveInt(String name, String value) {
            try {
                int parsed = Integer.parseInt(value);
                if (parsed <= 0) throw new NumberFormatException("must be positive");
                return parsed;
            } catch (NumberFormatException exception) {
                throw new IllegalArgumentException(name + " must be a positive integer", exception);
            }
        }

        private static long positiveLong(String name, String value) {
            try {
                long parsed = Long.parseLong(value);
                if (parsed <= 0) throw new NumberFormatException("must be positive");
                return parsed;
            } catch (NumberFormatException exception) {
                throw new IllegalArgumentException(name + " must be a positive integer", exception);
            }
        }
    }
}
