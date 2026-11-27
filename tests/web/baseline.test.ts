import { baselineReport, compareReport, compareRow, comparisonText, pairSteps, pointText, ratioText } from '../../src/web/src/services/baseline';
import { aggregateReport, stagesOf, type AggregateRow, type Plan, type PlanStep, type PlanThreadGroup, type Visit } from '../../src/web/src/services/flowModel';

const step = (groupId: string, order: number, label: string): PlanStep => ({ id: `${groupId}-s${order}`, order, label, method: 'GET', path: `/${order}`, repeat: false });
function group(id: string, name: string, labels: string[]): PlanThreadGroup {
  return { id, name, threads: 1, rampUpSeconds: 0, loops: 1, durationSeconds: null, startDelaySeconds: null, scheduler: false, sameUserOnNextIteration: true, delayedStart: false, onSampleError: 'continue', steps: labels.map((label, index) => step(id, index + 1, label)) };
}
const plan = (...groups: PlanThreadGroup[]): Plan => ({ testPlan: 'plan', threadGroups: groups, warnings: [] });

let seq = 0;
function visit(stepId: string, durationMs: number, success = true): Visit {
  seq += 1;
  return { id: `b${seq}`, stepId, correlationId: `u${seq}`, thread: 't', iteration: 1, start: seq * 1000, end: seq * 1000 + durationMs, estimated: false, success, status: success ? '200' : '500', durationMs, latency: 0, connect: 0, bytes: 0, failureMessage: '' };
}
const row = (extra: Partial<AggregateRow>): AggregateRow => ({ stepId: 's', label: 's', samples: 10, averageMs: 100, medianMs: 100, p90Ms: 100, p95Ms: 100, p99Ms: 100, minMs: 100, maxMs: 100, errorPct: 0, throughput: 1, receivedKBs: 0, ...extra });

describe('pairSteps (TG 이름·단계 순서·이름)', () => {
  const current = group('tg1', '구매', ['로그인', '검색', '결제']);

  it('세 가지가 모두 같은 단계만 짝짓는다', () => {
    // 기준 기록에서는 TG가 두 번째였고(id tg2), 2번 단계 이름이 달랐다.
    const base = plan(group('tg1', '관리자', ['로그인']), group('tg2', '구매', ['로그인', '상품 검색', '결제']));
    const { baseGroup, pairs } = pairSteps(current, base);
    expect(baseGroup?.id).toBe('tg2');
    expect([...pairs]).toEqual([['tg1-s1', 'tg2-s1'], ['tg1-s3', 'tg2-s3']]);
  });

  it('순서가 바뀐 단계는 이름이 같아도 짝이 없다', () => {
    const { pairs } = pairSteps(current, plan(group('tg1', '구매', ['로그인', '결제', '검색'])));
    expect([...pairs.keys()]).toEqual(['tg1-s1']);
  });

  it('TG 이름이 다르거나 기준 계획이 없으면 짝이 없다', () => {
    expect(pairSteps(current, plan(group('tg1', '구매 v2', ['로그인', '검색', '결제']))).pairs.size).toBe(0);
    expect(pairSteps(current, null).baseGroup).toBeNull();
  });
});

describe('baselineReport·compareReport', () => {
  it('기준은 기준 기록 자체의 계획과 이벤트 전체로 집계하고, 짝 없는 단계는 기준 없음', () => {
    const current = group('tg1', '구매', ['로그인', '검색', '결제']);
    const baseGroup = group('tg1', '구매', ['로그인', '검색']);
    const baseVisits = [visit('tg1-s1', 100), visit('tg1-s1', 100), visit('tg1-s2', 200), visit('tg1-s2', 200, false)];
    const base = baselineReport(current, plan(baseGroup), id => id === 'tg1' ? baseVisits : []);
    expect(base.rows.get('tg1-s1')?.averageMs).toBe(100);
    expect(base.rows.get('tg1-s2')?.errorPct).toBe(50);
    expect(base.rows.has('tg1-s3')).toBe(false);

    const now = [visit('tg1-s1', 150), visit('tg1-s1', 150), visit('tg1-s2', 200), visit('tg1-s2', 200), visit('tg1-s3', 50)];
    const comparison = compareReport(aggregateReport(now, stagesOf(current), Infinity), base);
    expect(comparisonText(comparison.rows.get('tg1-s1')!)).toBe('평균 ×1.5 · p95 ×1.5 · 오류 ±0.0%p');
    expect(comparisonText(comparison.rows.get('tg1-s2')!)).toBe('평균 ×1.0 · p95 ×1.0 · 오류 -50.0%p');
    expect(comparisonText(comparison.rows.get('tg1-s3')!)).toBe('기준 없음');
    expect(comparison.total.kind).toBe('ok');
  });
});

describe('compareRow (배수·%p)', () => {
  it('시간은 이 실행 ÷ 기준, 오류율은 %p 차이', () => {
    const result = compareRow(row({ averageMs: 120, p95Ms: 280, errorPct: 3.5 }), row({ averageMs: 100, p95Ms: 200, errorPct: 1 }));
    expect(result).toMatchObject({ kind: 'ok', averageRatio: 1.2, p95Ratio: 1.4, errorDiffPp: 2.5 });
    expect(comparisonText(result)).toBe('평균 ×1.2 · p95 ×1.4 · 오류 +2.5%p');
  });

  it('기준 시간이 0이면 배수 없음, 어느 쪽이든 표본이 없으면 표본 없음', () => {
    expect(compareRow(row({}), row({ averageMs: 0, p95Ms: 0 }))).toMatchObject({ averageRatio: null, p95Ratio: null });
    expect(compareRow(row({ samples: 0 }), row({})).kind).toBe('empty');
    expect(compareRow(row({}), row({ samples: 0 })).kind).toBe('empty');
    expect(compareRow(row({}), undefined).kind).toBe('none');
  });

  it('표기', () => {
    expect(ratioText(1.04)).toBe('×1.0');
    expect(ratioText(0.04)).toBe('×0.04');
    expect(ratioText(null)).toBe('—');
    expect(pointText(0.04)).toBe('±0.0%p');
    expect(pointText(-1)).toBe('-1.0%p');
  });
});
