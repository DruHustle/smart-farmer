import type {ActivityDraft, Farm, Snapshot} from '../types';

export const draftFieldNames = new Set(['projectId', 'kind', 'taskId', 'observedAt', 'note', 'stockItemId', 'quantity', 'unit', 'amount', 'currency']);

export function updateActivityDraft(next: Snapshot, farm: Farm, slot: string, draft: ActivityDraft) {
  const local = next.data[farm.id];
  if (!local || farm.role === 'viewer' || next.farms.find(item => item.id === farm.id)?.role !== farm.role) throw new Error('forbidden');
  local.activityDrafts ??= {};
  local.activityDrafts[slot] = draft;
}
