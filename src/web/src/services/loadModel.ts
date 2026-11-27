import { timeSeries, type PlanThreadGroup, type SeriesPoint, type Visit } from './flowModel';

/** Load-type Thread Group: a few steps repeated forever for a set time (e.g. btoc_test.jmx "btco 결과처리 서버 다이렉트 TG": 1 step, loops -1, 60 s). */
export const LOAD_MAX_STEPS = 3;

/** Auto judgement: at most 3 steps, infinite loop (-1) and a duration set (scheduler on, duration > 0). */
export function isLoadGroup(group: PlanThreadGroup): boolean {
  // Older stored plans have no scheduler flag; a duration was only recorded when it was on.
  const scheduler = group.scheduler ?? group.durationSeconds !== null;
  return group.steps.length > 0 && group.steps.length <= LOAD_MAX_STEPS && group.loops === -1 && scheduler && (group.durationSeconds ?? 0) > 0;
}

/**
 * Planned users `elapsedMs` after the first thread started, from the Thread Group settings: JMeter starts thread i
 * (0-based) at i × ramp-up / threads and stops all threads when the duration ends. Null when the thread count is a variable.
 */
export function plannedUsersAt(group: PlanThreadGroup, elapsedMs: number): number | null {
  const threads = group.threads; if (threads === null) return null;
  if (elapsedMs < 0) return 0;
  if (group.durationSeconds && elapsedMs > group.durationSeconds * 1000) return 0;
  const ramp = (group.rampUpSeconds ?? 0) * 1000;
  if (ramp <= 0 || threads <= 1) return threads;
  return Math.min(threads, Math.floor(elapsedMs / (ramp / threads)) + 1);
}

/** Corners of the planned-users step line from 0 to `spanMs` (elapsed ms, users). Empty when the thread count is a variable. */
export function plannedCurve(group: PlanThreadGroup, spanMs: number): { at: number; users: number }[] {
  const threads = group.threads; if (threads === null || threads <= 0) return [];
  const ramp = (group.rampUpSeconds ?? 0) * 1000; const end = group.durationSeconds ? Math.min(spanMs, group.durationSeconds * 1000) : spanMs;
  const corners: { at: number; users: number }[] = [];
  const steps = ramp > 0 && threads > 1 ? threads : 1;
  for (let index = 0; index < steps; index++) {
    const at = steps === 1 ? 0 : index * ramp / threads; if (at > end) break;
    const users = steps === 1 ? threads : index + 1;
    if (index > 0) corners.push({ at, users: users - 1 });
    corners.push({ at, users });
  }
  const last = corners[corners.length - 1].users;
  corners.push({ at: end, users: last });
  if (group.durationSeconds && end < spanMs) corners.push({ at: end, users: 0 }, { at: spanMs, users: 0 });
  return corners;
}

/** What was known at `cursor`: requests started by then, and those still running then reopened (end unknown). */
export function visitsAt(visits: Visit[], cursor: number): Visit[] {
  return visits.filter(visit => visit.start <= cursor).map(visit => visit.end !== null && visit.end > cursor ? { ...visit, end: null } : visit);
}

/** Time buckets from `from` to `axisEnd` (the bucket size follows the whole axis), kept only up to `cursor`. */
export function loadSeries(visits: Visit[], from: number, axisEnd: number, cursor: number, excluded: ReadonlySet<string>): { bucketMs: number; points: SeriesPoint[] } {
  const series = timeSeries(visitsAt(visits, cursor), from, axisEnd, null, excluded);
  return { bucketMs: series.bucketMs, points: series.points.filter(point => point.t <= cursor) };
}

/** Over-time chart ids the load screen already draws (users vs throughput·p95), left out of the chart picker there. */
export const CHARTS_IN_LOAD_VIEW: ReadonlySet<string> = new Set(['scalability']);

/** Picker options for the over-time charts: on the load screen the charts it already draws are left out. */
export function pickableCharts<T extends { id: string }>(options: T[], loadView: boolean): T[] {
  return loadView ? options.filter(option => !CHARTS_IN_LOAD_VIEW.has(option.id)) : options;
}

/** One observed active-user count: the average throughput and p95 of the time buckets that had that many users. */
export type UserLevel = { users: number; buckets: number; throughput: number; p95: number | null };

export function userLevels(points: SeriesPoint[]): UserLevel[] {
  const groups = new Map<number, { throughput: number[]; p95: number[] }>();
  points.forEach(point => { if (point.active <= 0) return; const group = groups.get(point.active) ?? { throughput: [], p95: [] }; group.throughput.push(point.throughput); if (point.p95 !== null) group.p95.push(point.p95); groups.set(point.active, group); });
  const avg = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([users, group]) => ({ users, buckets: group.throughput.length, throughput: avg(group.throughput), p95: group.p95.length ? avg(group.p95) : null }));
}

/** Share of the peak throughput that counts as "throughput no longer rising". */
export const SAT_THROUGHPUT_SHARE = 0.9;
/** p95 rise from the saturation point to the largest user count that confirms saturation. */
export const SAT_P95_RISE = 1.5;
/** Below this the p95 is treated as this many ms (same floor as the node colour, project.md 8.3), so 2 ms → 5 ms is not a rise. */
export const SAT_P95_FLOOR_MS = 20;
export const SAT_MIN_LEVELS = 3;

export type Saturation = { users: number; throughput: number; p95: number; peakUsers: number; peakP95: number };

/**
 * Saturation point: the smallest active-user count whose throughput reaches 90% of the highest observed throughput,
 * provided more users than that were observed and, at the largest user count, p95 is at least 1.5× the p95 at that
 * point (p95 below 20 ms counted as 20 ms). Only user counts with a p95 are used; needs at least 3 of them.
 * Null = no saturation seen (throughput kept rising with users, or response times did not grow).
 */
export function saturationPoint(levels: UserLevel[]): Saturation | null {
  const usable = levels.filter((level): level is UserLevel & { p95: number } => level.p95 !== null);
  if (usable.length < SAT_MIN_LEVELS) return null;
  const peakThroughput = Math.max(...usable.map(level => level.throughput));
  if (peakThroughput <= 0) return null;
  const knee = usable.find(level => level.throughput >= peakThroughput * SAT_THROUGHPUT_SHARE)!;
  const top = usable[usable.length - 1];
  if (top.users <= knee.users) return null;
  if (top.p95 < SAT_P95_RISE * Math.max(SAT_P95_FLOOR_MS, knee.p95)) return null;
  return { users: knee.users, throughput: knee.throughput, p95: knee.p95, peakUsers: top.users, peakP95: top.p95 };
}

/**
 * Fixed response-time bin edges in ms: 1-2-3-5-7 per decade (log scale), from 1 ms to 100 s, plus 0-1 ms and ≥100 s.
 * Fixed edges keep bars from reshuffling during playback and make runs comparable; the log scale covers
 * loopback milliseconds and multi-second tails on one axis.
 */
export const HIST_EDGES: number[] = [0, ...[1, 10, 100, 1000, 10000].flatMap(decade => [1, 2, 3, 5, 7].map(step => step * decade)), 100000];

export type HistBin = { lo: number; hi: number; count: number };
const percentile = (sorted: number[], q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)] : 0;

/**
 * Response-time histogram of the requests finished by `cursor`, `excluded` (script) steps left out. Bins are [lo, hi);
 * the last bin is open-ended (hi = Infinity). Only the bins from the first to the last non-empty one are returned.
 */
export function responseHistogram(visits: Visit[], cursor: number, excluded: ReadonlySet<string>): { bins: HistBin[]; total: number; p50: number; p95: number } {
  const durations = visits.filter(visit => visit.end !== null && visit.end <= cursor && !excluded.has(visit.stepId)).map(visit => visit.durationMs).sort((a, b) => a - b);
  const bins: HistBin[] = HIST_EDGES.map((lo, index) => ({ lo, hi: HIST_EDGES[index + 1] ?? Infinity, count: 0 }));
  durations.forEach(value => { let index = bins.length - 1; while (index > 0 && value < bins[index].lo) index--; bins[index].count++; });
  const first = bins.findIndex(bin => bin.count > 0);
  const last = bins.length - 1 - [...bins].reverse().findIndex(bin => bin.count > 0);
  return { bins: first < 0 ? [] : bins.slice(first, last + 1), total: durations.length, p50: percentile(durations, .5), p95: percentile(durations, .95) };
}
