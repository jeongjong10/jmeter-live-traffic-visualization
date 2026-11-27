package io.axtutorlog.jmeter.backend;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import java.util.concurrent.atomic.AtomicReference;
import org.apache.jmeter.samplers.SampleResult;
import org.apache.jmeter.visualizers.backend.BackendListenerContext;
import org.junit.jupiter.api.Test;

class EventCollectorBackendListenerTest {
    @Test
    void postsTheV1BatchToALoopbackCollector() throws IOException {
        AtomicReference<String> method = new AtomicReference<>();
        AtomicReference<String> contentType = new AtomicReference<>();
        AtomicReference<String> body = new AtomicReference<>();
        List<String> bodies = new java.util.concurrent.CopyOnWriteArrayList<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/events", exchange -> {
            method.set(exchange.getRequestMethod());
            contentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
            String received = new String(exchange.getRequestBody().readAllBytes());
            bodies.add(received);
            if (received.contains("\"label\"")) body.set(received);
            exchange.sendResponseHeaders(202, -1);
            exchange.close();
        });
        server.start();
        try {
        EventCollectorBackendListener listener = new EventCollectorBackendListener();
        BackendListenerContext context = new BackendListenerContext(Map.of(
                EventCollectorBackendListener.COLLECTOR_URL,
                "http://127.0.0.1:" + server.getAddress().getPort() + "/events",
                EventCollectorBackendListener.BATCH_SIZE, "2",
                EventCollectorBackendListener.FLUSH_INTERVAL_MILLIS, "60000"));
        listener.setupTest(context);

        listener.handleSampleResults(List.of(sample("one"), sample("two")), context);
        listener.teardownTest(context);

        EventCollectorBackendListener.ListenerMetrics metrics = listener.metrics();
        assertEquals(2, metrics.normalized());
        assertEquals(1, metrics.successfulBatches());
        assertEquals(0, metrics.failedBatches());
        assertEquals(0, metrics.pending());
        assertEquals(3, bodies.size());
        assertTrue(bodies.get(0).startsWith("[{\"eventType\":\"test\",\"phase\":\"started\""));
        assertTrue(bodies.get(2).startsWith("[{\"eventType\":\"test\",\"phase\":\"ended\""));
        assertEquals("POST", method.get());
        assertTrue(contentType.get().startsWith("application/json"));
        assertEquals("[{\"timestamp\":1000,\"label\":\"one\",\"elapsed\":1,\"success\":false,\"responseCode\":\"\",\"latency\":0,\"connect\":0,\"bytes\":0,\"flowId\":\"\",\"correlationId\":\"\",\"journeyId\":\"\",\"stepId\":\"\",\"stepOrder\":0,\"previousStepId\":\"\",\"phase\":\"aborted\",\"outcome\":\"failure\",\"startTime\":999,\"threadName\":\"\",\"failureMessage\":\"\"},{\"timestamp\":1000,\"label\":\"two\",\"elapsed\":1,\"success\":false,\"responseCode\":\"\",\"latency\":0,\"connect\":0,\"bytes\":0,\"flowId\":\"\",\"correlationId\":\"\",\"journeyId\":\"\",\"stepId\":\"\",\"stepOrder\":0,\"previousStepId\":\"\",\"phase\":\"aborted\",\"outcome\":\"failure\",\"startTime\":999,\"threadName\":\"\",\"failureMessage\":\"\"}]", body.get());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void dropsAFailedBatchWithoutRetryingIt() throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/events", exchange -> {
            exchange.sendResponseHeaders(503, -1);
            exchange.close();
        });
        server.start();
        try {
            EventCollectorBackendListener listener = new EventCollectorBackendListener();
            BackendListenerContext context = new BackendListenerContext(Map.of(
                    EventCollectorBackendListener.COLLECTOR_URL,
                    "http://127.0.0.1:" + server.getAddress().getPort() + "/events",
                    EventCollectorBackendListener.BATCH_SIZE, "1",
                    EventCollectorBackendListener.FLUSH_INTERVAL_MILLIS, "60000"));
            listener.setupTest(context);

            listener.handleSampleResults(List.of(sample("unavailable")), context);
            listener.teardownTest(context);

            EventCollectorBackendListener.ListenerMetrics metrics = listener.metrics();
            assertEquals(0, metrics.successfulBatches());
            assertEquals(1, metrics.failedBatches());
            assertEquals(1, metrics.droppedEvents());
            assertEquals(0, metrics.pending());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void sendsPendingSamplesOnTheIntervalWithoutANewSample() throws Exception {
        List<String> bodies = new CopyOnWriteArrayList<>();
        HttpServer server = recordingServer(bodies, 0);
        try {
            EventCollectorBackendListener listener = new EventCollectorBackendListener();
            BackendListenerContext context = context(server, "100", "200");
            listener.setupTest(context);

            listener.handleSampleResults(List.of(sample("lonely")), context);
            // No further handleSampleResults call: only the interval timer can deliver it.
            assertTrue(waitFor(() -> listener.metrics().successfulBatches() == 1, 2_000),
                    "interval flush did not deliver the sample");
            assertTrue(bodies.stream().anyMatch(body -> body.contains("\"label\":\"lonely\"")));
            assertEquals(0, listener.metrics().pending());

            listener.teardownTest(context);
            assertEquals(1, listener.metrics().successfulBatches());
            assertTrue(bodies.get(bodies.size() - 1).startsWith("[{\"eventType\":\"test\",\"phase\":\"ended\""));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void doesNotBlockTheCallerWhileTheCollectorIsSlow() throws Exception {
        List<String> bodies = new CopyOnWriteArrayList<>();
        HttpServer server = recordingServer(bodies, 800);
        try {
            EventCollectorBackendListener listener = new EventCollectorBackendListener();
            BackendListenerContext context = context(server, "1", "60000");
            listener.setupTest(context);

            long startedAt = System.nanoTime();
            listener.handleSampleResults(List.of(sample("slow-1"), sample("slow-2")), context);
            long elapsedMillis = (System.nanoTime() - startedAt) / 1_000_000;
            assertTrue(elapsedMillis < 400, "handleSampleResults waited " + elapsedMillis + " ms for the collector");

            listener.teardownTest(context);
            assertEquals(2, listener.metrics().successfulBatches());
            assertEquals(0, listener.metrics().failedBatches());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void teardownSendsTheRestBeforeTheEndedMarker() throws Exception {
        List<String> bodies = new CopyOnWriteArrayList<>();
        HttpServer server = recordingServer(bodies, 0);
        try {
            EventCollectorBackendListener listener = new EventCollectorBackendListener();
            BackendListenerContext context = context(server, "100", "60000");
            listener.setupTest(context);

            listener.handleSampleResults(List.of(sample("last")), context);
            listener.teardownTest(context);

            assertEquals(3, bodies.size());
            assertTrue(bodies.get(1).contains("\"label\":\"last\""));
            assertTrue(bodies.get(2).startsWith("[{\"eventType\":\"test\",\"phase\":\"ended\""));
            assertEquals(1, listener.metrics().successfulBatches());
            assertEquals(0, listener.metrics().pending());
        } finally {
            server.stop(0);
        }
    }

    /** Loopback collector that records each body and answers 202 after `delayMillis`. */
    private static HttpServer recordingServer(List<String> bodies, long delayMillis) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setExecutor(Executors.newCachedThreadPool());
        server.createContext("/events", exchange -> {
            String received = new String(exchange.getRequestBody().readAllBytes());
            try {
                Thread.sleep(delayMillis);
            } catch (InterruptedException exception) {
                Thread.currentThread().interrupt();
            }
            bodies.add(received);
            exchange.sendResponseHeaders(202, -1);
            exchange.close();
        });
        server.start();
        return server;
    }

    private static BackendListenerContext context(HttpServer server, String batchSize, String flushIntervalMillis) {
        return new BackendListenerContext(Map.of(
                EventCollectorBackendListener.COLLECTOR_URL,
                "http://127.0.0.1:" + server.getAddress().getPort() + "/events",
                EventCollectorBackendListener.BATCH_SIZE, batchSize,
                EventCollectorBackendListener.FLUSH_INTERVAL_MILLIS, flushIntervalMillis));
    }

    private static boolean waitFor(BooleanSupplier condition, long timeoutMillis) throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMillis;
        while (System.currentTimeMillis() < deadline) {
            if (condition.getAsBoolean()) return true;
            Thread.sleep(20);
        }
        return condition.getAsBoolean();
    }

    private static SampleResult sample(String label) {
        SampleResult result = new SampleResult();
        result.setSampleLabel(label);
        result.setStampAndTime(1_000L, 1L);
        return result;
    }
}
