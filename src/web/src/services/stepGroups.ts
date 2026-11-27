import type { StageDefinition } from '../components/TopologyCanvas';
import { stepPeaks, stepStates, type Badge, type PlanStep, type StepState, type Visit } from './flowModel';

/**
 * Folding a long flow into sections: the Simple/If Controllers the collector records per step in `groups`
 * (outermost first, src/collector/jmx_plan.py). Only the outermost controller is a section, so an If that
 * wraps a single Simple stays one section and every step belongs to at most one section.
 */
export type StepGroup = { id: string; name: string };
/** A plan step with the sections around it; plans stored before sections existed have no `groups`. */
export type GroupedStep = PlanStep & { groups?: StepGroup[] };

/** Thread groups with more steps than this are shown by section (spec: "단계가 20개를 넘는 TG"). */
export const SECTION_MIN_STEPS = 20;

/** How a section shows in the flow and the summary strip. `expanded`: its steps are shown after this header. */
export type SectionInfo = { name: string; count: number; first: number; last: number; expanded: boolean };
/** One position of the folded view: a step, or a section (collapsed, or the header of an expanded one). */
export type FoldItem = { stage: StageDefinition; stepIds: string[]; section: (SectionInfo & { id: string }) | null };

/** Display id of a section, kept apart from step ids (`tg1-s3`). */
export const sectionKey = (groupId: string) => `sec-${groupId}`;

/** Outermost sections in step order, or null when the thread group is shown step by step (20 steps or fewer, or no sections). */
export function sectionsOf(steps: GroupedStep[]): { id: string; name: string; stepIds: string[] }[] | null {
  if (steps.length <= SECTION_MIN_STEPS) return null;
  const sections = new Map<string, { id: string; name: string; stepIds: string[] }>();
  steps.forEach(step => {
    const top = step.groups?.[0]; if (!top) return;
    const section = sections.get(top.id) ?? { id: top.id, name: top.name, stepIds: [] };
    section.stepIds.push(step.id); sections.set(top.id, section);
  });
  return sections.size ? [...sections.values()] : null;
}

/** The folded view: collapsed sections become one item; an expanded section is a header item followed by its steps. */
export function foldStages(stages: StageDefinition[], steps: GroupedStep[], expanded: ReadonlySet<string>): FoldItem[] {
  const sections = sectionsOf(steps);
  if (!sections) return stages.map(stage => ({ stage, stepIds: [stage.id], section: null }));
  const byStep = new Map(sections.flatMap(section => section.stepIds.map(id => [id, section] as const)));
  const order = new Map(stages.map((stage, index) => [stage.id, stage.order ?? index + 1]));
  const items: FoldItem[] = [];
  stages.forEach(stage => {
    const section = byStep.get(stage.id);
    if (section && section.stepIds[0] === stage.id) {
      const open = expanded.has(section.id);
      const first = order.get(section.stepIds[0])!; const last = order.get(section.stepIds[section.stepIds.length - 1])!;
      items.push({ stage: { id: sectionKey(section.id), name: section.name, order: first, endpoint: `${first}–${last}단계 · ${section.stepIds.length}개 단계 구간` },
        stepIds: section.stepIds, section: { id: section.id, name: section.name, count: section.stepIds.length, first, last, expanded: open } });
    }
    if (!section || expanded.has(section.id)) items.push({ stage, stepIds: [stage.id], section: null });
  });
  return items;
}

/**
 * State of each folded item. A section sums its steps from their requests as if they were one step: reached and
 * waiting users are distinct users, throughput and errors add up, response times are per call across the section.
 * Its slowdown is the largest of its steps (a section mixes APIs, so one median would hide the slow one).
 * `completed`: each item's peaks over the run, like `stepPeaks`.
 */
export function foldStates(items: FoldItem[], stepStateList: StepState[], visits: Visit[], cursor: number, completed: boolean): StepState[] {
  const byStep = new Map(stepStateList.map(state => [state.stepId, state]));
  const sectionItems = items.filter(item => item.section);
  if (!sectionItems.length) return items.map(item => byStep.get(item.stage.id)!);
  const sectionOf = new Map(sectionItems.flatMap(item => item.stepIds.map(id => [id, item.stage.id] as const)));
  const merged = visits.filter(visit => sectionOf.has(visit.stepId)).map(visit => ({ ...visit, stepId: sectionOf.get(visit.stepId)! }));
  const sectionStages = sectionItems.map(item => item.stage);
  const computed = completed ? stepPeaks(merged, sectionStages) : stepStates(merged, sectionStages, cursor).steps;
  const bySection = new Map(computed.map(state => [state.stepId, state]));
  return items.map(item => {
    if (!item.section) return byStep.get(item.stage.id)!;
    const slowdowns = item.stepIds.map(id => byStep.get(id)?.slowdown ?? null).filter((value): value is number => value !== null);
    return { ...bySection.get(item.stage.id)!, slowdown: slowdowns.length ? Math.max(...slowdowns) : null };
  });
}

/** Step id → id of the item that shows it (the step itself, or its collapsed section). */
export function shownAs(items: FoldItem[]): Map<string, string> {
  const shown = new Map<string, string>();
  items.forEach(item => { if (!item.section?.expanded) item.stepIds.forEach(id => shown.set(id, item.stage.id)); });
  return shown;
}

/** A collapsed section carries its steps' comparison badges except errors (its error count is shown as a number). */
export function foldBadges(items: FoldItem[], badges: Map<string, Badge[]>): Map<string, Badge[]> {
  const folded = new Map(badges);
  items.forEach(item => {
    if (!item.section || item.section.expanded) return;
    const carried = item.stepIds.flatMap(id => badges.get(id) ?? []).filter(badge => badge.tone !== 'error');
    if (carried.length) folded.set(item.stage.id, carried);
  });
  return folded;
}
