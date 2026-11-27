import { stagesOf, stepPeaks, stepStates, type PlanThreadGroup, type Visit } from '../../src/web/src/services/flowModel';
import { foldBadges, foldStages, foldStates, sectionsOf, shownAs, type GroupedStep } from '../../src/web/src/services/stepGroups';

let seq = 0;
function visit(stepId: string, start: number, durationMs: number, extra: Partial<Visit> = {}): Visit {
  seq += 1;
  return { id: `v${seq}`, stepId, correlationId: extra.correlationId ?? `u${seq}`, thread: 'tg 1-1', iteration: 1, start, end: start + durationMs, estimated: false, success: true, status: '200', durationMs, latency: 0, connect: 0, bytes: 0, failureMessage: '', ...extra };
}

/** `count` steps; `sections` lists [first index, last index, id, name] of each outermost section, inner sections are added under the first. */
function threadGroup(count: number, sections: [number, number, string, string][] = []): PlanThreadGroup {
  const steps: GroupedStep[] = Array.from({ length: count }, (_, index) => {
    const outer = sections.find(([from, to]) => index >= from && index <= to);
    return { id: `tg1-s${index + 1}`, order: index + 1, label: `step ${index + 1}`, method: 'GET', path: '/x', repeat: false,
      groups: outer ? [{ id: outer[2], name: outer[3] }, ...(outer[2] === 'g2' ? [{ id: 'g3', name: '안쪽 Simple' }] : [])] : [] };
  });
  return { id: 'tg1', name: 'tg', threads: 1, rampUpSeconds: 1, loops: 1, durationSeconds: null, startDelaySeconds: null, scheduler: false, sameUserOnNextIteration: true, delayedStart: false, onSampleError: 'continue', steps };
}

// 25단계: 1번은 구간 밖, 2–11번 '토큰 발급'(g1), 12–25번 If '범위 2'(g2) 안에 Simple(g3).
const LONG = threadGroup(25, [[1, 10, 'g1', '토큰 발급'], [11, 24, 'g2', '범위 2']]);

describe('sectionsOf (구간 적용 조건)', () => {
  it('20단계를 넘고 구간이 있으면 가장 바깥 컨트롤러로 묶는다', () => {
    expect(sectionsOf(LONG.steps)?.map(section => [section.id, section.name, section.stepIds.length])).toEqual([['g1', '토큰 발급', 10], ['g2', '범위 2', 14]]);
  });

  it('20단계 이하이면 구간을 쓰지 않는다', () => {
    expect(sectionsOf(threadGroup(20, [[0, 19, 'g1', '전체']]).steps)).toBeNull();
  });

  it('구간이 없으면(groups 없는 이전 계획 포함) 구간을 쓰지 않는다', () => {
    const steps = threadGroup(30).steps.map(({ groups, ...step }) => step);
    expect(sectionsOf(steps)).toBeNull();
    expect(sectionsOf(threadGroup(30).steps)).toBeNull();
  });
});

describe('foldStages (접기·펼치기)', () => {
  const stages = stagesOf(LONG);

  it('접힌 구간은 한 칸, 구간 밖 단계는 그대로', () => {
    const items = foldStages(stages, LONG.steps, new Set());
    expect(items.map(item => item.stage.id)).toEqual(['tg1-s1', 'sec-g1', 'sec-g2']);
    expect(items[1].section).toMatchObject({ name: '토큰 발급', count: 10, first: 2, last: 11, expanded: false });
  });

  it('펼친 구간은 머리 칸 뒤에 하위 단계를 모두 보인다', () => {
    const items = foldStages(stages, LONG.steps, new Set(['g1']));
    expect(items.map(item => item.stage.id)).toEqual(['tg1-s1', 'sec-g1', ...Array.from({ length: 10 }, (_, index) => `tg1-s${index + 2}`), 'sec-g2']);
    expect(items[1].section?.expanded).toBe(true);
    expect(shownAs(items).get('tg1-s5')).toBe('tg1-s5');
    expect(shownAs(items).get('tg1-s20')).toBe('sec-g2');
  });

  it('20단계 이하이면 단계마다 한 칸(기존 표시와 같음)', () => {
    const short = threadGroup(12, [[0, 5, 'g1', 'a']]);
    expect(foldStages(stagesOf(short), short.steps, new Set()).map(item => item.stage.id)).toEqual(stagesOf(short).map(stage => stage.id));
  });
});

describe('foldStates (구간 합산)', () => {
  const stages = stagesOf(LONG);
  const items = foldStages(stages, LONG.steps, new Set());
  // 사용자 a·b가 g1의 두 단계를, c가 g2의 한 단계를 지남. b의 두 번째 요청은 실패.
  const visits = [
    visit('tg1-s2', 0, 100, { correlationId: 'a' }), visit('tg1-s3', 100, 100, { correlationId: 'a' }),
    visit('tg1-s2', 50, 100, { correlationId: 'b' }), visit('tg1-s3', 150, 100, { correlationId: 'b', success: false }),
    visit('tg1-s12', 0, 400, { correlationId: 'c' }),
  ];

  it('도달·처리 중은 서로 다른 사용자, 처리량·오류는 합산', () => {
    const states = foldStates(items, stepStates(visits, stages, 200).steps, visits, 200, false);
    const g1 = states[1];
    expect(g1.stepId).toBe('sec-g1');
    expect(g1.reached).toBe(2); // 단계별 도달 2 + 2가 아니라 구간에 도달한 사용자 2명
    expect(g1.users).toBe(1); // 200ms: a는 s3를 막 마쳤고 b만 s3 응답 대기 중
    expect(g1.done).toBe(3);
    expect(states[2]).toMatchObject({ stepId: 'sec-g2', reached: 1, users: 1 });
    const after = foldStates(items, stepStates(visits, stages, 300).steps, visits, 300, false)[1];
    expect(after).toMatchObject({ done: 4, errors: 1, throughput: 4, users: 0 });
  });

  it('평소 대비는 하위 단계 중 최대', () => {
    const slow = stepStates(visits, stages, 200).steps.map(state => state.stepId === 'tg1-s3' ? { ...state, slowdown: 2.5 } : state.stepId === 'tg1-s2' ? { ...state, slowdown: 1.1 } : state);
    expect(foldStates(items, slow, visits, 200, false)[1].slowdown).toBe(2.5);
    expect(foldStates(items, stepStates(visits, stages, 200).steps, visits, 200, false)[1].slowdown).toBeNull();
  });

  it('실행 완료면 구간 전체의 최대치(최대 동시·1초 최대 처리량)', () => {
    const peaks = foldStates(items, stepPeaks(visits, stages), visits, Infinity, true)[1];
    expect(peaks).toMatchObject({ users: 2, throughput: 4, reached: 2, errors: 1 });
  });

  it('구간 밖 단계와 펼친 단계는 단계 값 그대로', () => {
    const open = foldStages(stages, LONG.steps, new Set(['g1']));
    const steps = stepStates(visits, stages, 300).steps;
    const states = foldStates(open, steps, visits, 300, false);
    expect(states[0]).toBe(steps[0]);
    expect(states[2]).toBe(steps[1]);
  });
});

describe('foldBadges', () => {
  it('접힌 구간은 하위 단계의 평균·p95 최대 배지를 이어받고 오류 배지는 숫자로 대신한다', () => {
    const items = foldStages(stagesOf(LONG), LONG.steps, new Set());
    const badges = foldBadges(items, new Map([['tg1-s3', [{ text: '⏱ 평균 최대', tone: 'warn' as const }, { text: '✖ 오류 1건 (25.0%)', tone: 'error' as const }]]]));
    expect(badges.get('sec-g1')).toEqual([{ text: '⏱ 평균 최대', tone: 'warn' }]);
    expect(badges.has('sec-g2')).toBe(false);
  });
});
