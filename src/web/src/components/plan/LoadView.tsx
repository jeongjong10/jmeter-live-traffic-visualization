import { useEffect, useMemo, useRef, useState } from 'react';
import type { PlanThreadGroup, SeriesPoint, Visit } from '../../services/flowModel';
import { isLoadGroup, LOAD_MAX_STEPS, loadSeries, plannedCurve, plannedUsersAt, responseHistogram, saturationPoint, SAT_P95_FLOOR_MS, SAT_P95_RISE, SAT_THROUGHPUT_SHARE, userLevels, type HistBin, type UserLevel } from '../../services/loadModel';

export type ViewKind = 'flow' | 'load';
/** Per browser: test plan + Thread Group name → the kind the viewer picked when it differs from the auto judgement. */
const KIND_KEY = 'jlt-view-kind';
const readKinds = (): Record<string, ViewKind> => { try { return JSON.parse(localStorage.getItem(KIND_KEY) ?? '{}') as Record<string, ViewKind>; } catch { return {}; } };
const RULE = `단계 ${LOAD_MAX_STEPS}개 이하 · 루프 무한(-1) · 지속 시간 설정이면 부하형으로 자동 판정합니다. 바꾼 선택은 이 브라우저에 Thread Group별로 기억합니다.`;

/** Flow or load screen for this Thread Group: the auto judgement unless the viewer picked the other one. */
export function useViewKind(testPlan: string, group: PlanThreadGroup): [ViewKind, (next: ViewKind) => void, ViewKind] {
  const auto: ViewKind = isLoadGroup(group) ? 'load' : 'flow';
  const key = `${testPlan} / ${group.name}`;
  const [saved, setSaved] = useState(readKinds);
  const set = (next: ViewKind) => setSaved(current => { const copy = { ...current }; if (next === auto) delete copy[key]; else copy[key] = next; try { localStorage.setItem(KIND_KEY, JSON.stringify(copy)); } catch { /* storage unavailable: choice lasts for this page */ } return copy; });
  return [saved[key] ?? auto, set, auto];
}

export function ViewKindSelect({ kind, auto, onChange }: { kind: ViewKind; auto: ViewKind; onChange: (next: ViewKind) => void }) {
  return <div id="jlt-view-kind" role="radiogroup" aria-label="화면 종류" title={RULE} className="flex items-center gap-0.5 rounded-lg border border-slate-600 bg-slate-800 p-0.5 text-xs">
    {([['flow', '업무 흐름형'], ['load', '부하형']] as const).map(([id, label]) => <button key={id} id={`jlt-view-kind-${id}`} role="radio" aria-checked={kind === id} onClick={event => { event.currentTarget.blur(); onChange(id); }} className={`rounded px-2 py-0.5 font-semibold ${kind === id ? 'bg-blue-500 text-white' : 'text-slate-300 hover:bg-slate-700'}`}>{label}{auto === id && <span id={`jlt-view-kind-${id}-auto`} className="ml-1 text-[10px] font-normal opacity-80">(자동)</span>}</button>)}
  </div>;
}

const HEIGHT = 150; const PAD = { left: 44, right: 12, top: 12, bottom: 20 };
const niceCeil = (value: number) => { if (value <= 0) return 1; const power = 10 ** Math.floor(Math.log10(value)); return [1, 2, 2.5, 5, 10].map(step => step * power).find(step => step >= value)!; };
const compact = (value: number) => value >= 1000 ? `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}K` : `${Math.round(value * 10) / 10}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
const msText = (ms: number) => ms >= 1000 ? `${(ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })}s` : `${ms}ms`;
const ink = { muted: { fill: 'var(--ink-muted)' }, grid: { stroke: 'var(--chart-grid)' }, axis: { stroke: 'var(--chart-axis)' } };

function useWidth() {
  const ref = useRef<HTMLDivElement>(null); const [width, setWidth] = useState(400);
  useEffect(() => { const el = ref.current; if (!el) return; const observer = new ResizeObserver(([entry]) => setWidth(Math.max(200, entry.contentRect.width))); observer.observe(el); return () => observer.disconnect(); }, []);
  return [ref, width] as const;
}

function YGrid({ max, width, y }: { max: number; width: number; y: (value: number) => number }) {
  return <>{[0, .5, 1].map(f => <g key={f}><line x1={PAD.left} x2={width - PAD.right} y1={y(max * f)} y2={y(max * f)} style={f === 0 ? ink.axis : ink.grid} /><text x={PAD.left - 6} y={y(max * f) + 3} textAnchor="end" fontSize={10} style={{ ...ink.muted, fontVariantNumeric: 'tabular-nums' }}>{compact(max * f)}</text></g>)}</>;
}

/**
 * Load screen for a load-type Thread Group (TASK-38): load curve, users vs throughput·p95 with the saturation point,
 * response-time histogram. Everything is drawn from the data known at `cursor` (live, replay and completed alike).
 */
export default function LoadView({ group, visits, excluded, from, to, cursor, onSeek }: { group: PlanThreadGroup; visits: Visit[]; excluded: ReadonlySet<string>; from: number; to: number; cursor: number; onSeek: (time: number) => void }) {
  // The axis covers the planned duration so a running test fills it from the left.
  const axisEnd = Math.max(to, group.durationSeconds ? from + group.durationSeconds * 1000 : to);
  const series = useMemo(() => loadSeries(visits, from, axisEnd, cursor, excluded), [visits, from, axisEnd, cursor, excluded]);
  const histogram = useMemo(() => responseHistogram(visits, cursor, excluded), [visits, cursor, excluded]);
  return <section id="jlt-load" className="rounded-2xl border border-slate-700 bg-slate-900/80 p-3 sm:p-4">
    <div id="jlt-load-header" className="mb-2 flex flex-wrap items-baseline gap-x-3"><h2 id="jlt-load-heading" className="text-base font-bold text-slate-100">부하 보기</h2><p id="jlt-load-desc" className="text-xs text-slate-400">같은 요청을 정해진 시간 동안 반복하는 부하형 Thread Group입니다. 업무 흐름 대신 부하 곡선·포화 지점·응답시간 분포를 봅니다. 재생 위치까지의 데이터로 그립니다.</p></div>
    <div id="jlt-load-grid" className="grid gap-3 lg:grid-cols-2">
      <LoadCurve group={group} points={series.points} bucketMs={series.bucketMs} from={from} axisEnd={axisEnd} cursor={cursor} onSeek={onSeek} />
      <ScalabilityChart id="jlt-load-scalability" points={series.points} />
      <Histogram bins={histogram.bins} total={histogram.total} p50={histogram.p50} p95={histogram.p95} />
    </div>
  </section>;
}

function LoadCurve({ group, points, bucketMs, from, axisEnd, cursor, onSeek }: { group: PlanThreadGroup; points: SeriesPoint[]; bucketMs: number; from: number; axisEnd: number; cursor: number; onSeek: (time: number) => void }) {
  const [ref, width] = useWidth();
  const span = Math.max(1, axisEnd - from); const plotW = width - PAD.left - PAD.right; const plotH = HEIGHT - PAD.top - PAD.bottom;
  const planned = plannedCurve(group, span);
  const max = niceCeil(Math.max(1, group.threads ?? 0, ...points.map(point => point.active)));
  const x = (t: number) => PAD.left + Math.min(1, Math.max(0, (t - from) / span)) * plotW; const y = (value: number) => PAD.top + plotH - value / max * plotH;
  const plannedPath = planned.map((corner, index) => `${index ? 'L' : 'M'}${x(from + corner.at).toFixed(1)},${y(corner.users).toFixed(1)}`).join('');
  // A bucket's active count covers the whole bucket, so it is drawn flat across it (same step shape as the plan).
  const actualPath = points.map((point, index) => `${index ? 'L' : 'M'}${x(point.t - bucketMs).toFixed(1)},${y(point.active).toFixed(1)}L${x(point.t).toFixed(1)},${y(point.active).toFixed(1)}`).join('');
  const plannedNow = cursor >= from ? plannedUsersAt(group, cursor - from) : null;
  const actualNow = points.length ? points[points.length - 1].active : null;
  return <div ref={ref} id="jlt-load-curve" className="rounded-xl border border-slate-700 bg-slate-900 p-3 lg:col-span-2">
    <p id="jlt-load-curve-title" className="text-xs text-slate-400" title="계획 사용자 수 = 쓰레드 속성(사용자 수·Ramp-up·지속 시간)으로 계산한 시점별 사용자 수(첫 요청 시점 기준). 실제 활성 스레드 = 그 시간 구간에 요청이 있었던 서로 다른 JMeter 스레드 수. 둘이 벌어지면 JMeter가 계획대로 사용자를 띄우지 못한 것입니다.">부하 곡선 — 계획 사용자 수와 실제 활성 스레드<span id="jlt-load-curve-info" className="ml-1 cursor-help text-slate-500">ⓘ</span></p>
    <div id="jlt-load-curve-values" className="mt-1 flex flex-wrap items-end gap-x-4">
      <div id="jlt-load-curve-planned" className="leading-tight" style={{ color: 'var(--ink-secondary)' }}><p id="jlt-load-curve-planned-label" className="flex items-center gap-1 text-[11px] font-semibold"><span id="jlt-load-curve-planned-swatch" className="inline-block w-3 border-t-2 border-dashed" style={{ borderColor: 'var(--ink-secondary)' }} />계획 (Ramp-up {group.rampUpSeconds ?? '변수'}초 · {group.threads ?? '변수'}명{group.durationSeconds ? ` · ${group.durationSeconds}초` : ''})</p><p id="jlt-load-curve-planned-value" className="text-lg font-semibold">{plannedNow === null ? '-' : `${plannedNow}명`}</p></div>
      <div id="jlt-load-curve-actual" className="leading-tight" style={{ color: 'var(--series-1)' }}><p id="jlt-load-curve-actual-label" className="flex items-center gap-1 text-[11px] font-semibold"><span id="jlt-load-curve-actual-swatch" className="inline-block h-0.5 w-3 rounded" style={{ background: 'var(--series-1)' }} />실제 활성 스레드</p><p id="jlt-load-curve-actual-value" className="text-lg font-semibold">{actualNow === null ? '-' : `${actualNow}명`}</p></div>
      <p id="jlt-load-curve-unit" className="pb-0.5 text-xs text-slate-400">재생 위치 {seconds(Math.max(0, cursor - from))} · 그래프를 누르면 그 시점으로 이동</p>
    </div>
    <svg id="jlt-load-curve-plot" width={width} height={HEIGHT} role="img" aria-label="부하 곡선" className="cursor-crosshair" onClick={event => { const box = event.currentTarget.getBoundingClientRect(); onSeek(from + Math.min(1, Math.max(0, (event.clientX - box.left - PAD.left) / plotW)) * span); }}>
      <YGrid max={max} width={width} y={y} />
      {[0, .5, 1].map(f => <text key={f} x={PAD.left + f * plotW} y={HEIGHT - 5} textAnchor={f === 0 ? 'start' : f === 1 ? 'end' : 'middle'} fontSize={10} style={ink.muted}>{seconds(span * f)}</text>)}
      {plannedPath && <path id="jlt-load-curve-planned-line" d={plannedPath} fill="none" strokeWidth={1.5} strokeDasharray="5 4" style={{ stroke: 'var(--ink-secondary)' }} />}
      {actualPath && <path id="jlt-load-curve-actual-line" d={actualPath} fill="none" strokeWidth={2} strokeLinejoin="round" style={{ stroke: 'var(--series-1)' }} />}
      <line id="jlt-load-curve-cursor" x1={x(cursor)} x2={x(cursor)} y1={PAD.top} y2={PAD.top + plotH} strokeWidth={1} style={{ stroke: 'var(--ink-secondary)' }} />
    </svg>
  </div>;
}

const SAT_RULE = `포화 지점 = 처리량이 관측된 최대 처리량의 ${SAT_THROUGHPUT_SHARE * 100}%에 처음 도달한 활성 사용자 수. 그보다 많은 사용자 수가 관측되고, 가장 많은 사용자 수에서 p95가 그 지점의 ${SAT_P95_RISE}배 이상(${SAT_P95_FLOOR_MS}ms 미만은 ${SAT_P95_FLOOR_MS}ms로 봄)일 때만 포화로 표시합니다. 같은 활성 사용자 수였던 시간 구간들의 평균을 씁니다.`;

/**
 * Users vs throughput·p95 with the saturation point (JMeter "vs Threads" graphs). The one chart for both the load screen
 * and the over-time chart list; `id` is the element id prefix of the place it is shown.
 */
export function ScalabilityChart({ id: root, points }: { id: string; points: SeriesPoint[] }) {
  const [ref, width] = useWidth();
  const levels = useMemo(() => userLevels(points), [points]);
  const saturation = useMemo(() => saturationPoint(levels), [levels]);
  const panelW = Math.max(160, (width - 12) / 2); const maxUsers = niceCeil(Math.max(1, ...levels.map(level => level.users)));
  const panel = (id: 'throughput' | 'p95', title: string, color: string, pick: (level: UserLevel) => number | null, format: (value: number) => string) => {
    const rows = levels.map(level => ({ users: level.users, value: pick(level) })).filter((row): row is { users: number; value: number } => row.value !== null);
    const max = niceCeil(Math.max(0, ...rows.map(row => row.value)));
    const plotW = panelW - PAD.left - PAD.right; const plotH = HEIGHT - PAD.top - PAD.bottom;
    const x = (users: number) => PAD.left + users / maxUsers * plotW; const y = (value: number) => PAD.top + plotH - value / max * plotH;
    const c = `${root}-${id}`;
    return <div id={c}><p id={`${c}-title`} className="mb-1 text-[11px] text-slate-400">{title}</p>
      <svg id={`${c}-plot`} width={panelW} height={HEIGHT} role="img" aria-label={title}>
        <YGrid max={max} width={panelW} y={y} />
        {[0, .5, 1].map(f => <text key={f} x={PAD.left + f * plotW} y={HEIGHT - 5} textAnchor={f === 0 ? 'start' : f === 1 ? 'end' : 'middle'} fontSize={10} style={ink.muted}>{`${Math.round(maxUsers * f)}명`}</text>)}
        {saturation && <g id={`${c}-saturation`}><line x1={x(saturation.users)} x2={x(saturation.users)} y1={PAD.top} y2={PAD.top + plotH} strokeWidth={1.5} strokeDasharray="4 3" style={{ stroke: 'var(--critical)' }} /><text x={x(saturation.users) + 4} y={PAD.top + 9} fontSize={10} fontWeight={600} style={{ fill: 'var(--critical)' }}>{`포화 ${saturation.users}명`}</text></g>}
        <path id={`${c}-line`} d={rows.map((row, index) => `${index ? 'L' : 'M'}${x(row.users).toFixed(1)},${y(row.value).toFixed(1)}`).join('')} fill="none" strokeWidth={2} style={{ stroke: color }} />
        {rows.map(row => <circle key={row.users} id={`${c}-point-${row.users}`} cx={x(row.users)} cy={y(row.value)} r={3.5} style={{ fill: color }}><title>{`활성 사용자 ${row.users}명 → ${format(row.value)}`}</title></circle>)}
      </svg></div>;
  };
  return <div ref={ref} id={root} className="rounded-xl border border-slate-700 bg-slate-900 p-3">
    <p id={`${root}-title`} className="text-xs text-slate-400" title={SAT_RULE}>사용자 수 대비 처리량·p95 (포화 지점)<span id={`${root}-info`} className="ml-1 cursor-help text-slate-500">ⓘ</span></p>
    <p id={`${root}-saturation`} className={`mt-1 text-sm font-semibold ${saturation ? 'text-red-300' : 'text-slate-300'}`}>{levels.length < 2 ? '활성 사용자 수가 두 가지 이상 관측되면 그려집니다.' : saturation ? `포화 지점 ${saturation.users}명 · 처리량 ${saturation.throughput.toFixed(1)} req/s · p95 ${Math.round(saturation.p95).toLocaleString()} → ${Math.round(saturation.peakP95).toLocaleString()} ms (${saturation.peakUsers}명)` : '포화 신호 없음 — 사용자 수에 따라 처리량이 늘었거나 p95가 크게 오르지 않았습니다.'}</p>
    {levels.length >= 2 && <div id={`${root}-panels`} className="mt-1 flex flex-wrap gap-3">{panel('throughput', '활성 사용자 → 처리량 (req/s)', 'var(--series-1)', level => level.throughput, value => `${value.toFixed(1)} req/s`)}{panel('p95', '활성 사용자 → p95 응답시간 (ms)', 'var(--series-2)', level => level.p95, value => `${Math.round(value).toLocaleString()} ms`)}</div>}
  </div>;
}

/** Position of `value` on the equal-width bin axis (log inside each bin, linear in the 0-1 ms bin). */
function binPosition(bins: HistBin[], value: number) {
  const index = bins.findIndex(bin => value >= bin.lo && value < bin.hi); if (index < 0) return value < (bins[0]?.lo ?? 0) ? 0 : bins.length;
  const { lo, hi } = bins[index];
  const fraction = !Number.isFinite(hi) ? .5 : lo <= 0 ? value / hi : Math.log(value / lo) / Math.log(hi / lo);
  return index + fraction;
}

function Histogram({ bins, total, p50, p95 }: { bins: HistBin[]; total: number; p50: number; p95: number }) {
  const [ref, width] = useWidth();
  const plotW = width - PAD.left - PAD.right; const plotH = HEIGHT - PAD.top - PAD.bottom;
  const max = niceCeil(Math.max(1, ...bins.map(bin => bin.count)));
  const slot = plotW / Math.max(1, bins.length); const barW = Math.max(1, slot - 2);
  const y = (value: number) => PAD.top + plotH - value / max * plotH;
  const at = (value: number) => PAD.left + binPosition(bins, value) * slot;
  const label = (bin: HistBin) => Number.isFinite(bin.hi) ? `${msText(bin.lo)} ~ ${msText(bin.hi)}` : `${msText(bin.lo)} 이상`;
  const every = Math.max(1, Math.ceil(bins.length / Math.max(1, Math.floor(plotW / 44))));
  return <div ref={ref} id="jlt-load-histogram" className="rounded-xl border border-slate-700 bg-slate-900 p-3">
    <p id="jlt-load-histogram-title" className="text-xs text-slate-400" title="재생 위치까지 끝난 요청(HTTP만, 스크립트 단계 제외)의 응답시간 분포입니다. 구간은 1·2·3·5·7 배수의 고정 로그 구간이라 재생 중 막대가 다시 배치되지 않고 다른 실행과 비교할 수 있습니다. 막대 하나 = 그 구간에 든 요청 수.">응답시간 분포 (히스토그램, 로그 구간)<span id="jlt-load-histogram-info" className="ml-1 cursor-help text-slate-500">ⓘ</span></p>
    <p id="jlt-load-histogram-summary" className="mt-1 text-sm font-semibold text-slate-200">{total ? `${total.toLocaleString()}건 · p50 ${Math.round(p50).toLocaleString()} ms · p95 ${Math.round(p95).toLocaleString()} ms` : '아직 끝난 요청이 없습니다.'}</p>
    {total > 0 && <svg id="jlt-load-histogram-plot" width={width} height={HEIGHT} role="img" aria-label="응답시간 분포">
      <YGrid max={max} width={width} y={y} />
      {bins.map((bin, index) => <g key={bin.lo}>
        {bin.count > 0 && <rect id={`jlt-load-histogram-bin-${index}`} x={PAD.left + index * slot + 1} y={y(bin.count)} width={barW} height={Math.max(0, PAD.top + plotH - y(bin.count))} rx={2} style={{ fill: 'var(--series-1)' }}><title>{`${label(bin)} · ${bin.count.toLocaleString()}건 (${(bin.count / total * 100).toFixed(1)}%)`}</title></rect>}
        {index % every === 0 && <text x={PAD.left + index * slot} y={HEIGHT - 5} textAnchor="start" fontSize={10} style={ink.muted}>{msText(bin.lo)}</text>}
      </g>)}
      {([['p50', p50, 'var(--ink-secondary)'], ['p95', p95, 'var(--series-2)']] as const).map(([id, value, color]) => <g key={id} id={`jlt-load-histogram-${id}`}><line x1={at(value)} x2={at(value)} y1={PAD.top} y2={PAD.top + plotH} strokeWidth={1.5} strokeDasharray="4 3" style={{ stroke: color }} /><text x={at(value) + 3} y={PAD.top + (id === 'p50' ? 9 : 20)} fontSize={10} fontWeight={600} style={{ fill: color }}>{id}</text></g>)}
    </svg>}
  </div>;
}
