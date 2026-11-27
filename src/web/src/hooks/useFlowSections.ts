import { useCallback, useMemo, useState } from 'react';
import type { StageDefinition } from '../components/TopologyCanvas';
import type { Badge, Halt, PlanThreadGroup, StepState, Visit } from '../services/flowModel';
import { foldBadges, foldStages, foldStates, sectionKey, shownAs, type GroupedStep, type SectionInfo } from '../services/stepGroups';

type FlowInputs = {
  group: PlanThreadGroup; stages: StageDefinition[]; states: StepState[]; visits: Visit[]; cursor: number; completed: boolean;
  candidates: Visit[]; previous: Map<string, number>; halts: Halt[]; badges: Map<string, Badge[]>; selectedStage: string | null;
  onSelectStage: (id: string) => void; onPick: (id: string) => void;
};
const NONE: ReadonlySet<string> = new Set();

/**
 * The step flow and the summary strip by section (stepGroups.ts): what both views draw, with requests, halts and the
 * selection moved onto the item that shows their step. Pressing a section opens it; pressing it again closes it.
 * A thread group that is not folded gets its inputs back unchanged.
 */
export function useFlowSections(input: FlowInputs) {
  const { group, stages, states, visits, cursor, completed, candidates, previous, halts, badges, selectedStage } = input;
  const [open, setOpen] = useState<{ group: string; ids: ReadonlySet<string> }>({ group: '', ids: new Set() });
  const expanded = open.group === group.id ? open.ids : NONE;
  const items = useMemo(() => foldStages(stages, group.steps as GroupedStep[], expanded), [stages, group.steps, expanded]);
  const folded = items.some(item => item.section);
  const shownStates = useMemo(() => folded ? foldStates(items, states, visits, cursor, completed) : states, [folded, items, states, visits, cursor, completed]);
  const view = useMemo(() => {
    if (!folded) return null;
    const shown = shownAs(items);
    const index = new Map(items.map((item, at) => [item.stage.id, at]));
    const itemIndex = stages.map(stage => index.get(shown.get(stage.id)!)!);
    return {
      stages: items.map(item => item.stage),
      sections: new Map<string, SectionInfo>(items.flatMap(item => item.section ? [[item.stage.id, item.section] as const] : [])),
      candidates: candidates.map(visit => ({ ...visit, stepId: shown.get(visit.stepId) ?? visit.stepId })),
      previous: new Map(candidates.map(visit => { const from = previous.get(visit.id) ?? -1; return [visit.id, from < 0 ? -1 : itemIndex[from]] as const; })),
      halts: halts.map(halt => ({ ...halt, stepId: shown.get(halt.stepId) ?? halt.stepId })),
      badges: foldBadges(items, badges),
      selectedStage: selectedStage ? shown.get(selectedStage) ?? selectedStage : null,
    };
  }, [folded, items, stages, candidates, previous, halts, badges, selectedStage]);
  const toggle = useCallback((key: string) => setOpen(current => {
    const ids = new Set(current.group === group.id ? current.ids : []);
    const id = key.slice(sectionKey('').length);
    if (ids.has(id)) ids.delete(id); else ids.add(id);
    return { group: group.id, ids };
  }), [group.id]);
  const sections = view?.sections;
  const { onSelectStage, onPick } = input;
  const selectStage = useCallback((id: string) => sections?.has(id) ? toggle(id) : onSelectStage(id), [sections, toggle, onSelectStage]);
  return {
    stages: view?.stages ?? stages, states: shownStates, candidates: view?.candidates ?? candidates, previous: view?.previous ?? previous,
    halts: view?.halts ?? halts, badges: view?.badges ?? badges, selectedStage: view ? view.selectedStage : selectedStage,
    sections, onSelectStage: selectStage,
    onPick: (id: string) => sections?.has(id) ? toggle(id) : onPick(id),
  };
}
