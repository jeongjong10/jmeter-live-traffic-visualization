import type { Baseline } from '../../hooks/useBaseline';
import { baselineTitle, comparisonText, type Comparison } from '../../services/baseline';

const timeOfDay = (value: number) => new Date(value).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** Header control: the current baseline with a clear button, and a button to make the viewed run the baseline. */
export function BaselineControl({ baseline, targetId, targetRunning }: { baseline: Baseline; targetId: string | null; targetRunning: boolean }) {
  const { info, error } = baseline;
  return <div id="jlt-baseline" className="flex items-center gap-1 text-xs">
    {info && <span id="jlt-baseline-current" className="rounded-lg border border-blue-400/50 bg-blue-500/10 px-2 py-1 text-blue-100" title={`기준 실행: ${info.testPlan || '이름 없는 계획'} · 보관 개수 제한에서 제외됩니다`}>기준: {timeOfDay(info.startedAt)}{info.id === targetId ? ' (보는 기록)' : ''}</span>}
    {info && <button id="jlt-baseline-clear" onClick={() => void baseline.clear()} title="기준 해제 (기록은 다시 보관 개수 제한을 따릅니다)" className="rounded-lg border border-slate-600 px-2 py-1 text-slate-300 hover:bg-slate-800">기준 해제</button>}
    {targetId && targetId !== info?.id && <button id="jlt-baseline-set" onClick={() => void baseline.mark(targetId)} disabled={targetRunning} title={targetRunning ? '실행이 끝나면 기준으로 지정할 수 있습니다' : '지금 보는 실행 기록을 기준으로 지정합니다'} className="rounded-lg border border-blue-400/50 px-2 py-1 font-semibold text-blue-200 hover:bg-blue-500/10 disabled:opacity-40">{info ? '이 기록으로 기준 변경' : '이 기록을 기준으로'}</button>}
    {error && <span id="jlt-baseline-error" className="text-red-300">{error}</span>}
  </div>;
}

/** Step detail line: the selected step against its paired baseline step. */
export function BaselineStepLine({ comparison, partial }: { comparison: Comparison; partial: boolean }) {
  return <p id="jlt-selected-step-baseline" className="mt-1 text-slate-300" title={baselineTitle(comparison)}>
    <span id="jlt-selected-step-baseline-label" className="text-blue-200">기준 대비{partial ? ' (진행 중 값)' : ''}</span> <span id="jlt-selected-step-baseline-value">{comparisonText(comparison)}</span>
  </p>;
}
