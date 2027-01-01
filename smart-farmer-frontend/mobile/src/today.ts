import { activityKinds, type Activity, type ActivityKind, type FarmSnapshot, type Mutation, type OutboxState, type Task } from './types';

export function tasksByDueDate(tasks: Task[], includeFinished: boolean): Task[] {
  const finished = (task: Task) => task.status === 'completed' || task.status === 'cancelled';
  const time = (task: Task) => task.due_at ? Date.parse(task.due_at) : Infinity;
  return tasks.filter(task => includeFinished || !finished(task)).sort((a, b) =>
    Number(finished(a)) - Number(finished(b)) || time(a) - time(b) || a.title.localeCompare(b.title));
}

/** A change to the task is on its way. A record that names the task finishes it too, until the server has the record or refuses it. */
export function taskWaits(task: Task, mutations: Mutation[]): boolean {
  return mutations.some(mutation => mutation.kind === 'task-status' ? mutation.state !== 'resolved' && mutation.resourceId === task.id
    : mutation.kind === 'activity' && mutation.state === 'pending' && mutation.body.taskId === task.id);
}

/** The outbox contains several mutation types. Only a scoped field record belongs on Today. */
export function localActivity(snapshot: FarmSnapshot, mutation: Mutation): Activity | undefined {
  const { body } = mutation;
  if (mutation.farmId !== snapshot.farm.id || mutation.kind !== 'activity' || mutation.lastError === 'access_revoked'
    || mutation.state === 'resolved' || !activityKinds.includes(body.kind as ActivityKind)
    || typeof body.projectId !== 'string' || typeof body.observedAt !== 'string'
    || !Number.isFinite(Date.parse(body.observedAt)) || typeof body.note !== 'string') return;
  if (body.kind === 'cost' && !['owner', 'manager'].includes(snapshot.farm.role)) return;
  return {
    id: mutation.id, project_id: body.projectId, kind: body.kind as ActivityKind, observed_at: body.observedAt,
    note: body.note, quantity: body.quantity == null ? null : String(body.quantity), unit: typeof body.unit === 'string' ? body.unit : null,
    amount: body.amount == null ? null : String(body.amount), currency: typeof body.currency === 'string' ? body.currency : null,
  };
}

export function recentRecords(snapshot: FarmSnapshot, mutations: Mutation[]) {
  const rows = new Map<string, { activity: Activity; state: OutboxState | 'synced' }>();
  for (const activity of snapshot.activities.slice(0, 8)) rows.set(activity.id, { activity, state: 'synced' });
  for (const mutation of mutations) {
    const activity = localActivity(snapshot, mutation);
    if (activity) rows.set(activity.id, { activity, state: mutation.state });
  }
  return [...rows.values()].sort((a, b) => Date.parse(b.activity.observed_at) - Date.parse(a.activity.observed_at)).slice(0, 8);
}
