import { aggregateReport, stagesOf, type AggregateRow, type Plan, type PlanThreadGroup, type Visit } from './flowModel';

/**
 * Baseline-run comparison (TASK-39). The baseline is aggregated from its own stored plan and events;
 * a step of the viewed run pairs with a baseline step only when the Thread Group name, the step order
 * and the step name are all the same. Step ids (`tg1-s3`) are positions, so they are not used alone.
 */
export type BaselineReport = { rows: Map<string, AggregateRow>; total: AggregateRow | null };

/** Current step id → paired baseline step id. Steps without a pair are absent. */
export function pairSteps(group: PlanThreadGroup, basePlan: Plan | null): { baseGroup: PlanThreadGroup | null; pairs: Map<string, string> } {
  const baseGroup = basePlan?.threadGroups.find(item => item.name === group.name) ?? null;
  const pairs = new Map<string, string>();
  if (!baseGroup) return { baseGroup, pairs };
  const byKey = new Map(baseGroup.steps.map(step => [`${step.order}\u0000${step.label}`, step.id]));
  group.steps.forEach(step => { const match = byKey.get(`${step.order}\u0000${step.label}`); if (match) pairs.set(step.id, match); });
  return { baseGroup, pairs };
}

/** Whole-run aggregate of the baseline, keyed by the paired step id of the viewed run. */
export function baselineReport(group: PlanThreadGroup, basePlan: Plan | null, visitsOf: (journeyId: string) => Visit[]): BaselineReport {
  const { baseGroup, pairs } = pairSteps(group, basePlan);
  if (!baseGroup) return { rows: new Map(), total: null };
  const report = aggregateReport(visitsOf(baseGroup.id), stagesOf(baseGroup), Infinity);
  const byBaseId = new Map(report.rows.map(row => [row.stepId, row]));
  const rows = new Map<string, AggregateRow>();
  pairs.forEach((baseId, stepId) => { const row = byBaseId.get(baseId); if (row) rows.set(stepId, row); });
  return { rows, total: report.total };
}

/** `none`: no paired baseline step. `empty`: either side has no finished sample yet. */
export type Comparison =
  | { kind: 'none' }
  | { kind: 'empty'; base: AggregateRow }
  | { kind: 'ok'; base: AggregateRow; averageRatio: number | null; p95Ratio: number | null; errorDiffPp: number };

/** Times as a ratio (viewed ÷ baseline, null when the baseline time is 0); error rate as a percentage-point difference. */
export function compareRow(current: AggregateRow, base: AggregateRow | undefined | null): Comparison {
  if (!base) return { kind: 'none' };
  if (!base.samples || !current.samples) return { kind: 'empty', base };
  const ratio = (value: number, reference: number) => reference > 0 ? value / reference : null;
  return { kind: 'ok', base, averageRatio: ratio(current.averageMs, base.averageMs), p95Ratio: ratio(current.p95Ms, base.p95Ms), errorDiffPp: current.errorPct - base.errorPct };
}

export type ReportComparison = { rows: Map<string, Comparison>; total: Comparison };

export function compareReport(report: { rows: AggregateRow[]; total: AggregateRow }, base: BaselineReport): ReportComparison {
  return { rows: new Map(report.rows.map(row => [row.stepId, compareRow(row, base.rows.get(row.stepId))])), total: compareRow(report.total, base.total) };
}

/** `×1.4`, like the node's "평소 대비" figure; two decimals below ×0.1 so a large speed-up does not read as ×0.0. */
export const ratioText = (ratio: number | null) => ratio === null ? '—' : `×${ratio.toFixed(ratio < .1 ? 2 : 1)}`;
/** Error-rate change in percentage points: `+2.5%p`, `-1.0%p`, `±0.0%p`. */
export const pointText = (diff: number) => { const rounded = Math.round(diff * 10) / 10; return `${rounded > 0 ? '+' : rounded < 0 ? '-' : '±'}${Math.abs(rounded).toFixed(1)}%p`; };

export function comparisonText(comparison: Comparison): string {
  if (comparison.kind === 'none') return '기준 없음';
  if (comparison.kind === 'empty') return '표본 없음';
  return `평균 ${ratioText(comparison.averageRatio)} · p95 ${ratioText(comparison.p95Ratio)} · 오류 ${pointText(comparison.errorDiffPp)}`;
}

/** Tooltip: the baseline's own whole-run figures behind the ratios. */
export function baselineTitle(comparison: Comparison): string {
  if (comparison.kind === 'none') return '기준 기록에 TG 이름·단계 순서·이름이 같은 단계가 없습니다';
  const { base } = comparison;
  return `기준 기록 전체: 샘플 ${base.samples.toLocaleString()}건 · 평균 ${Math.round(base.averageMs).toLocaleString()} ms · p95 ${Math.round(base.p95Ms).toLocaleString()} ms · 오류 ${base.errorPct.toFixed(2)}%`;
}
