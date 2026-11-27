import { CHARTS_IN_LOAD_VIEW, HIST_EDGES, isLoadGroup, loadSeries, pickableCharts, plannedCurve, plannedUsersAt, responseHistogram, saturationPoint, userLevels, visitsAt, type UserLevel } from '../../src/web/src/services/loadModel';
import type { PlanStep, PlanThreadGroup, SeriesPoint, Visit } from '../../src/web/src/services/flowModel';

const step = (order: number): PlanStep => ({ id: `tg-s${order}`, order, label: `단계 ${order}`, method: 'POST', path: `/api/${order}`, repeat: false });
/** btoc_test.jmx "btco 결과처리 서버 다이렉트 TG": 30 threads, ramp-up 5 s, loops -1, duration 60 s, one step. */
const BTOC: PlanThreadGroup = { id: 'tg', name: 'btco 결과처리 서버 다이렉트 TG', threads: 30, rampUpSeconds: 5, loops: -1, durationSeconds: 60, startDelaySeconds: 1, scheduler: true, sameUserOnNextIteration: false, delayedStart: false, onSampleError: 'continue', steps: [step(1)] };

let seq = 0;
function visit(start: number, durationMs: number, extra: Partial<Visit> = {}): Visit {
  seq += 1;
  return { id: `v${seq}`, stepId: 'tg-s1', correlationId: `u${seq}`, thread: 'tg 1-1', iteration: 1, start, end: start + durationMs, estimated: false, success: true, status: '200', durationMs, latency: 0, connect: 0, bytes: 0, failureMessage: '', ...extra };
}
const level = (users: number, throughput: number, p95: number | null): UserLevel => ({ users, buckets: 1, throughput, p95 });

describe('isLoadGroup (부하형 자동 판정)', () => {
  it('btoc 결과처리 TG(단계 1개·루프 -1·지속 60초)는 부하형', () => { expect(isLoadGroup(BTOC)).toBe(true); });
  it('단계 3개까지 부하형, 4개부터 아님', () => {
    expect(isLoadGroup({ ...BTOC, steps: [step(1), step(2), step(3)] })).toBe(true);
    expect(isLoadGroup({ ...BTOC, steps: [step(1), step(2), step(3), step(4)] })).toBe(false);
  });
  it('루프가 무한이 아니면 아님', () => { expect(isLoadGroup({ ...BTOC, loops: 10 })).toBe(false); expect(isLoadGroup({ ...BTOC, loops: null })).toBe(false); });
  it('지속 시간이 없거나 생명주기 지정이 꺼져 있으면 아님', () => {
    expect(isLoadGroup({ ...BTOC, scheduler: false, durationSeconds: null })).toBe(false);
    expect(isLoadGroup({ ...BTOC, durationSeconds: 0 })).toBe(false);
  });
  it('단계가 없으면 아님', () => { expect(isLoadGroup({ ...BTOC, steps: [] })).toBe(false); });
});

describe('plannedUsersAt / plannedCurve (Ramp-up 계획 사용자 수)', () => {
  it('30명·5초 Ramp-up: 스레드 i는 i×(5/30)초에 시작, 지속 시간이 지나면 0', () => {
    expect(plannedUsersAt(BTOC, 0)).toBe(1);
    expect(plannedUsersAt(BTOC, 166)).toBe(1);
    expect(plannedUsersAt(BTOC, 167)).toBe(2);
    expect(plannedUsersAt(BTOC, 2500)).toBe(16);
    expect(plannedUsersAt(BTOC, 5000)).toBe(30);
    expect(plannedUsersAt(BTOC, 60000)).toBe(30);
    expect(plannedUsersAt(BTOC, 60001)).toBe(0);
  });
  it('Ramp-up 0이면 처음부터 전원, 사용자 수가 변수면 null', () => {
    expect(plannedUsersAt({ ...BTOC, rampUpSeconds: 0 }, 0)).toBe(30);
    expect(plannedUsersAt({ ...BTOC, threads: null }, 1000)).toBeNull();
  });
  it('계단 꼭짓점: 3명·3초 Ramp-up·지속 10초를 12초 축에', () => {
    const group = { ...BTOC, threads: 3, rampUpSeconds: 3, durationSeconds: 10 };
    expect(plannedCurve(group, 12000)).toEqual([{ at: 0, users: 1 }, { at: 1000, users: 1 }, { at: 1000, users: 2 }, { at: 2000, users: 2 }, { at: 2000, users: 3 }, { at: 10000, users: 3 }, { at: 10000, users: 0 }, { at: 12000, users: 0 }]);
  });
});

describe('visitsAt / loadSeries (재생 위치까지의 데이터)', () => {
  it('커서 뒤에 시작한 요청은 빼고, 커서 뒤에 끝난 요청은 아직 열린 것으로 본다', () => {
    const shown = visitsAt([visit(0, 100), visit(50, 500), visit(900, 10)], 200);
    expect(shown).toHaveLength(2);
    expect(shown[0].end).toBe(100); expect(shown[1].end).toBeNull();
  });
  it('구간 크기는 축 전체로 정하고 커서 이후 구간은 그리지 않는다', () => {
    const visits = Array.from({ length: 40 }, (_, index) => visit(index * 250, 100, { thread: `t${index % 4}` }));
    const series = loadSeries(visits, 0, 60000, 5000, new Set());
    expect(series.bucketMs).toBe(500);
    expect(series.points.every(point => point.t <= 5000)).toBe(true);
    expect(series.points).toHaveLength(10);
    // 0~5초에 끝난 요청만 센다: 5000ms 이후 시작 요청은 처리량에 들어가지 않는다.
    expect(series.points.reduce((sum, point) => sum + point.throughput * .5, 0)).toBe(20);
  });
});

describe('userLevels', () => {
  it('같은 활성 사용자 수 구간의 처리량·p95를 평균하고 사용자 수 순으로 정렬', () => {
    const point = (active: number, throughput: number, p95: number | null) => ({ t: 0, active, throughput, p95 }) as SeriesPoint;
    expect(userLevels([point(2, 10, 50), point(1, 4, 40), point(2, 20, null), point(0, 0, null)])).toEqual([
      { users: 1, buckets: 1, throughput: 4, p95: 40 }, { users: 2, buckets: 2, throughput: 15, p95: 50 }]);
  });
});

describe('pickableCharts (그래프 선택 목록)', () => {
  const options = ['active', 'throughput', 'response', 'errors', 'scalability', 'breakdown'].map(id => ({ id }));
  it('부하형 화면에서만 부하 보기에 이미 있는 사용자 수 대비 그래프를 뺀다', () => {
    expect([...CHARTS_IN_LOAD_VIEW]).toEqual(['scalability']);
    expect(pickableCharts(options, true).map(option => option.id)).toEqual(['active', 'throughput', 'response', 'errors', 'breakdown']);
    expect(pickableCharts(options, false)).toEqual(options);
  });
});

describe('saturationPoint (포화 지점)', () => {
  it('처리량이 사용자 수에 비례해 늘면 포화 아님', () => {
    expect(saturationPoint([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(users => level(users, users * 10, 50)))).toBeNull();
  });
  it('처리량이 10명에서 멈추고 p95가 오르면 포화 지점 = 처리량이 최대의 90%에 처음 도달한 사용자 수', () => {
    const levels = [5, 8, 10, 15, 20, 30].map(users => level(users, Math.min(users, 10) * 10, users <= 10 ? 50 : users * 5));
    expect(saturationPoint(levels)).toEqual({ users: 10, throughput: 100, p95: 50, peakUsers: 30, peakP95: 150 });
  });
  it('처리량 잡음(최대의 90% 이상)은 같은 평탄 구간으로 본다', () => {
    const levels = [level(4, 40, 30), level(8, 80, 30), level(9, 92, 32), level(12, 95, 60), level(16, 100, 90)];
    expect(saturationPoint(levels)?.users).toBe(9);
  });
  it('처리량이 멈춰도 p95가 1.5배 이상 오르지 않으면 포화 아님', () => {
    expect(saturationPoint([level(5, 50, 100), level(10, 100, 110), level(20, 100, 140)])).toBeNull();
  });
  it('20ms 미만 p95는 20ms로 본다: 2ms → 25ms는 1.5배 미만', () => {
    expect(saturationPoint([level(5, 50, 2), level(10, 100, 2), level(20, 100, 25)])).toBeNull();
    expect(saturationPoint([level(5, 50, 2), level(10, 100, 2), level(20, 100, 30)])?.users).toBe(10);
  });
  it('p95가 있는 사용자 수가 3가지 미만이거나 최대 처리량 지점이 가장 많은 사용자 수면 판단하지 않는다', () => {
    expect(saturationPoint([level(5, 50, 20), level(10, 100, 200)])).toBeNull();
    expect(saturationPoint([level(5, 50, 20), level(10, 100, null), level(20, 100, null), level(25, 100, 200)])).toBeNull();
    expect(saturationPoint([level(5, 50, 20), level(10, 80, 100), level(20, 100, 200)])).toBeNull();
  });
});

describe('responseHistogram (응답시간 분포)', () => {
  it('고정 로그 구간: 0, 1·2·3·5·7 × 10^k, 100초', () => {
    expect(HIST_EDGES.slice(0, 7)).toEqual([0, 1, 2, 3, 5, 7, 10]);
    expect(HIST_EDGES[HIST_EDGES.length - 1]).toBe(100000);
  });
  it('[lo, hi) 구간에 넣고 첫·마지막 빈 아닌 구간까지만 돌려준다, 커서 이후·스크립트 단계는 제외', () => {
    const visits = [visit(0, 30), visit(0, 49), visit(0, 50), visit(0, 120), visit(0, 5000, { start: 10 }), visit(0, 60, { stepId: 'script' })];
    const result = responseHistogram(visits, 1000, new Set(['script']));
    expect(result.total).toBe(4);
    expect(result.bins.map(bin => [bin.lo, bin.count])).toEqual([[30, 2], [50, 1], [70, 0], [100, 1]]);
    expect(result.p50).toBe(49); expect(result.p95).toBe(120);
  });
  it('100초 이상은 마지막 열린 구간, 요청이 없으면 빈 결과', () => {
    const result = responseHistogram([visit(0, 250000)], Infinity, new Set());
    expect(result.bins).toEqual([{ lo: 100000, hi: Infinity, count: 1 }]);
    expect(responseHistogram([], 1000, new Set())).toEqual({ bins: [], total: 0, p50: 0, p95: 0 });
  });
});
