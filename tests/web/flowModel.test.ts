import { aggregateReport, overallThroughput, slowdownAt, slowdownLevel, stagesOf, stepPeaks, stepStates, timeSeries, type PlanThreadGroup, type Visit } from '../../src/web/src/services/flowModel';
import type { StageDefinition } from '../../src/web/src/components/TopologyCanvas';

let seq = 0;
/** A measured request of `durationMs` that started at `start`; `end: null` keeps it open. */
function visit(stepId: string, start: number, durationMs: number, extra: Partial<Visit> = {}): Visit {
  seq += 1;
  return { id: `v${seq}`, stepId, correlationId: extra.correlationId ?? `u${seq}`, thread: 'tg 1-1', iteration: 1, start, end: start + durationMs, estimated: false, success: true, status: '200', durationMs, latency: 0, connect: 0, bytes: 0, failureMessage: '', ...extra };
}
/** `count` back-to-back requests of one user, each `durationMs` long. */
const series = (stepId: string, from: number, count: number, durationMs: number, user = 'u-repeat') =>
  Array.from({ length: count }, (_, index) => visit(stepId, from + index * durationMs, durationMs, { correlationId: user }));

const STAGES: StageDefinition[] = [{ id: 'login', name: '로그인', endpoint: 'POST /login' }, { id: 'answer', name: '응답 입력', endpoint: 'POST /answer', repeat: true }];

describe('slowdownAt (평소 대비)', () => {
  it('반복 호출이 많아도 응답 시간이 그대로면 ×1.0', () => {
    const finished = series('answer', 0, 40, 100);
    expect(slowdownAt(finished, 4000)).toBe(1);
  });

  it('최근 2초 응답이 평소의 3배면 ×3.0', () => {
    const usual = series('login', 0, 21, 100);
    const slow = [visit('login', 9000, 300), visit('login', 9100, 300), visit('login', 9200, 300)];
    expect(slowdownAt([...usual, ...slow], 9600)).toBe(3);
  });

  it('완료가 5건 미만이면 값이 없다', () => {
    expect(slowdownAt(series('login', 0, 4, 100), 400)).toBeNull();
  });

  it('최근 2초에 완료도 없고 열린 요청도 없으면(유휴) 값이 없다', () => {
    expect(slowdownAt(series('login', 0, 10, 100), 5000)).toBeNull();
  });

  it('응답이 멈춘 요청은 경과 시간으로 반영된다', () => {
    const finished = series('login', 0, 5, 100);
    const stalled = visit('login', 600, 0, { end: null });
    expect(slowdownAt(finished, 2600, [stalled])).toBe(20); // 최근 완료 없이 경과 2000ms ÷ 평소 100ms
  });

  it('추정(estimated) 상태의 열린 요청은 계산에서 뺀다', () => {
    const finished = series('login', 0, 5, 100);
    expect(slowdownAt(finished, 5000, [visit('login', 600, 0, { end: null, estimated: true })])).toBeNull();
  });

  it('평소 시간은 최소 20ms로 본다(2ms → 5ms를 느려짐으로 읽지 않음)', () => {
    const fast = series('login', 0, 10, 2);
    const recent = [visit('login', 5000, 5), visit('login', 5005, 5), visit('login', 5010, 5)];
    expect(slowdownAt([...fast, ...recent], 5020)).toBe(5 / 20); // 평소 2ms가 아니라 20ms로 나눈다
  });
});

describe('slowdownLevel (색 위치)', () => {
  it('×1.2 이하 파랑(0), ×1.6 주황(0.5), ×2 이상 빨강(1)', () => {
    expect(slowdownLevel(1)).toBe(0);
    expect(slowdownLevel(1.2)).toBe(0);
    expect(slowdownLevel(1.6)).toBeCloseTo(.5);
    expect(slowdownLevel(2)).toBe(1);
    expect(slowdownLevel(5)).toBe(1);
  });
});

describe('stepStates', () => {
  it('응답 시간은 호출 1건 기준이라 같은 사용자의 반복 호출이 평균을 키우지 않는다', () => {
    const state = stepStates(series('answer', 0, 30, 100), STAGES, 10_000).steps[1];
    expect(state.calls).toBe(30);
    expect(state.reached).toBe(1);
    expect(state.averageMs).toBe(100);
  });
});

describe('overallThroughput (상단 KPI 처리량)', () => {
  // 1 VU, a request every 400 ms (2.5 req/s): a 250·500 ms chart bucket is often empty, the last 1 s never is.
  const visits = Array.from({ length: 20 }, (_, index) => visit(index % 2 ? 'answer' : 'login', index * 400, 100, { correlationId: 'u-1vu' }));

  it('최근 1초 완료 수를 단계 처리량과 같은 규칙으로 합한다', () => {
    const { steps } = stepStates(visits, STAGES, 4_050);
    expect(overallThroughput(steps, new Set())).toBe(steps[0].throughput + steps[1].throughput);
    // Ends at 3300, 3700 and 4100 > 4050: only (3050, 4050] counts.
    expect(overallThroughput(steps, new Set())).toBe(2);
  });

  it('저부하(1 VU)에서 실행 중에 0이 되지 않는다', () => {
    const values = Array.from({ length: 30 }, (_, index) => overallThroughput(stepStates(visits, STAGES, 1_200 + index * 200).steps, new Set()));
    expect(Math.min(...values)).toBeGreaterThan(0);
  });

  it('스크립트 단계는 빼고 센다', () => {
    const stages: StageDefinition[] = [{ id: 'prepare', name: '준비', endpoint: '스크립트 · KPI 제외', script: true }, ...STAGES];
    const all = [visit('prepare', 0, 100), visit('login', 100, 100), visit('answer', 200, 100)];
    const { steps } = stepStates(all, stages, 500);
    expect(overallThroughput(steps, new Set())).toBe(3);
    expect(overallThroughput(steps, new Set(['prepare']))).toBe(2);
  });
});

describe('stepPeaks (완료 상태 최대치)', () => {
  it('재생 중 어느 시점의 평소 대비 값도 완료 상태 최대치를 넘지 않는다', () => {
    const visits = [...series('login', 0, 20, 100), ...series('login', 5000, 4, 250, 'u-slow'), visit('login', 6000, 900), ...series('login', 8000, 10, 100), ...series('answer', 0, 40, 100)];
    const peaks = stepPeaks(visits, STAGES);
    let shown = 0;
    for (let cursor = 0; cursor <= 12_000; cursor += 10) shown = Math.max(shown, stepStates(visits, STAGES, cursor).steps[0].slowdown ?? 0);
    expect(shown).toBeGreaterThan(1);
    expect(peaks[0].slowdown).toBeGreaterThanOrEqual(shown);
    expect(peaks[1].slowdown).toBe(1);
  });

  it('한 사용자의 연속 요청은 동시 사용자로 겹쳐 세지 않고, 최대 처리량은 1초 안 완료 수', () => {
    const peaks = stepPeaks(series('answer', 0, 30, 100), STAGES);
    expect(peaks[1].users).toBe(1);
    expect(peaks[1].throughput).toBe(10);
  });

  it('끝나지 않은 요청은 최대치에서 뺀다', () => {
    const peaks = stepPeaks([visit('login', 0, 100), visit('login', 0, 0, { end: null }), visit('login', 0, 0, { end: null })], STAGES);
    expect(peaks[0].users).toBe(1);
    expect(peaks[0].done).toBe(1);
    expect(peaks[0].slowdown).toBeNull();
  });
});

describe('스크립트 단계 (비HTTP Sampler)', () => {
  const STAGES_WITH_SCRIPT: StageDefinition[] = [{ id: 'prepare', name: '준비', endpoint: '스크립트 · KPI 제외', script: true }, ...STAGES];
  // A slow failing setup script and two fast API calls.
  const visits = [visit('prepare', 0, 900, { success: false, status: '500' }), visit('login', 1000, 100), visit('answer', 1100, 100)];

  it('stagesOf는 비HTTP 단계를 스크립트로 표시한다', () => {
    const group = { id: 'tg1', name: 'TG', steps: [
      { id: 'tg1-s1', order: 1, label: '준비', method: '', path: '', repeat: false, sampler: 'JSR223Sampler', script: true },
      { id: 'tg1-s2', order: 2, label: '로그인', method: 'POST', path: '/login', repeat: false, sampler: 'HTTPSamplerProxy', script: false },
    ] } as PlanThreadGroup;
    expect(stagesOf(group).map(stage => [stage.script, stage.endpoint])).toEqual([[true, '스크립트 · KPI 제외'], [false, 'POST /login']]);
  });

  it('집계 보고서 합계에서 스크립트를 빼되 단계 행은 남긴다', () => {
    const report = aggregateReport(visits, STAGES_WITH_SCRIPT, Infinity);
    expect(report.total.samples).toBe(2);
    expect(report.total.errorPct).toBe(0);
    expect(report.total.maxMs).toBe(100);
    expect(report.rows[0].samples).toBe(1);
  });

  it('전체 시간축 값(처리량·오류·응답시간)에서 스크립트를 빼고, 활성 사용자는 그대로 센다', () => {
    const scripts = new Set(['prepare']);
    const points = timeSeries(visits, 0, 2000, null, scripts).points;
    const sum = (key: 'throughput' | 'errors') => points.reduce((total, point) => total + (point[key] ?? 0), 0);
    const all = timeSeries(visits, 0, 2000, null).points;
    expect(sum('errors')).toBe(0);
    expect(Math.max(...points.map(point => point.p95 ?? 0))).toBe(100);
    expect(sum('throughput')).toBeLessThan(all.reduce((total, point) => total + point.throughput, 0));
    expect(points.map(point => point.active)).toEqual(all.map(point => point.active));
  });
});
