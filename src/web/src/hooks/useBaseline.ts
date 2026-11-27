import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AggregateRow, FlowEvent, Plan, PlanThreadGroup } from '../services/flowModel';
import { FlowStore } from '../services/flowStore';
import { baselineReport, compareReport, type ReportComparison } from '../services/baseline';

const COLLECTOR = '/collector';

export type BaselineInfo = { id: string; startedAt: number; endedAt: number | null; testPlan: string };
/** The baseline run as stored: its own plan and events. */
export type BaselineRun = BaselineInfo & { plan: Plan | null; store: FlowStore };

/** Baseline run kept by the collector (GET/POST/DELETE /api/baseline), loaded with its own plan for comparison. */
export function useBaseline() {
  const [info, setInfo] = useState<BaselineInfo | null>(null);
  const [run, setRun] = useState<BaselineRun | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    void fetch(`${COLLECTOR}/api/baseline`).then(async response => { if (response.ok) setInfo(((await response.json()) as { baseline: BaselineInfo | null }).baseline); }).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!info) { setRun(null); return; }
    let alive = true;
    void fetch(`${COLLECTOR}/api/runs/${info.id}`).then(async response => {
      if (!response.ok || !alive) return;
      const body = await response.json() as { run: { plan: Plan | null }; events: FlowEvent[] };
      const store = new FlowStore(); store.ingest(body.events);
      if (alive) setRun({ ...info, plan: body.run.plan, store });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [info]);

  const request = useCallback(async (method: 'POST' | 'DELETE', id?: string) => {
    const response = await fetch(`${COLLECTOR}/api/baseline`, { method, headers: { 'Content-Type': 'application/json' }, body: id ? JSON.stringify({ id }) : undefined }).catch(() => undefined);
    const body = response ? await response.json().catch(() => ({})) as { baseline?: BaselineInfo | null; error?: string } : {};
    if (!response?.ok) { setError(body.error ?? '기준 기록을 바꾸지 못했습니다'); return; }
    setError(''); setInfo(body.baseline ?? null);
  }, []);
  const mark = useCallback((id: string) => request('POST', id), [request]);
  const clear = useCallback(() => request('DELETE'), [request]);

  return { info, run, error, mark, clear };
}

export type Baseline = ReturnType<typeof useBaseline>;

/**
 * Viewed run vs. baseline for one Thread Group. The baseline aggregate is computed once per baseline/group;
 * only the cheap ratio step follows the playback cursor. No comparison when the viewed run is the baseline itself.
 */
export function useBaselineComparison(baseline: Baseline, group: PlanThreadGroup, report: { rows: AggregateRow[]; total: AggregateRow }, viewedRunId: string | null): ReportComparison | null {
  const { run } = baseline;
  const base = useMemo(() => run ? baselineReport(group, run.plan, id => run.store.visits(id)) : null, [run, group]);
  return useMemo(() => base && run!.id !== viewedRunId ? compareReport(report, base) : null, [base, run, viewedRunId, report]);
}
