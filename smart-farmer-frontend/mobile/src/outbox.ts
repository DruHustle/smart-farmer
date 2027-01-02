import { ApiError } from './api';
import type { Attachment, Mutation, Task } from './types';

/**
 * The rules for work that is saved on this phone until the farm has it. The sender and the screens ask here.
 *
 * pending    Waits and goes out by itself, oldest first. A try that never reached the server does not count, nor does
 *            a server error on a try that nobody asked for; after five other server errors the change is blocked.
 * blocked    Goes out again only when somebody taps Retry: the server had nothing but errors, or it refused the
 *            change (`refused`). Work of a farm that this person lost (access_revoked) is never sent again.
 * conflict   Refused, because the farm is no longer as it was. Somebody reviews it, or taps Retry.
 * resolved   Somebody kept the version of the farm. Never sent again.
 *
 * A session that has ended decides nothing: the change stays as it was and goes out after the next sign-in.
 * One file can be too much for a connection, or for a server, that is fine otherwise. So when a file gets no proper
 * answer, the sender asks the farm for something small. If the farm answers, the try counts for that file, asked for or
 * not, and the next file has its turn; if not, nothing counts and the other files wait as well. If the next file gets
 * no proper answer either, the try ends there and does not count for it, so a bad spell sets aside one file at a time.
 *
 * Until the server refuses a change, it may have arrived with only the answer lost. So it goes out again under the
 * same id with the same content, and its task is not offered for a second answer.
 * A refused field record leaves its task free. If that task has moved on when somebody taps Retry, the record goes
 * without the task, because naming it would get the record refused for ever. That is the only change ever made to
 * saved work, and only after an answer which proves that the farm does not have the record (`notOnFarm`).
 */

/**
 * The server saves a field record with its stock, money and task in one step or not at all. It gives these answers
 * only after it found the id of the record unused. Other refusals can come before it looks.
 */
const notOnFarm = ['version_conflict', 'task_already_final', 'insufficient_stock', 'project_closed', 'treatment_restriction'];

/** There was no answer, or an error instead of one. The same change can get through another time. */
export function undecided(error: unknown): boolean {
  const { status, code } = error instanceof ApiError ? error : { status: 0, code: '' };
  return status < 400 || status === 408 || status === 429 || status >= 500 || code === 'retry_transaction';
}

/** counts: whether a server error is one of the five. */
export function afterFailure(attempts: number, error: unknown, counts = true): { state: 'pending' | 'conflict' | 'blocked'; attempts: number; lastError: string | null; refused: boolean } {
  const status = error instanceof ApiError ? error.status : 0;
  const lastError = error instanceof ApiError ? error.code : 'network_error';
  if (status === 401) return { state: 'pending', attempts, lastError: null, refused: false };
  if (status === 0 || undecided(error) && !counts) return { state: 'pending', attempts, lastError, refused: false };
  // An older app counted a try before sending it, so a waiting change can already stand at five.
  const tries = Math.min(5, attempts + 1);
  if (undecided(error)) return { state: tries < 5 ? 'pending' : 'blocked', attempts: tries, lastError, refused: false };
  return { state: status === 409 ? 'conflict' : 'blocked', attempts: tries, lastError, refused: true };
}

/** An answer to this task is on its way: a change of the task, or a record that names it and so finishes it. */
export function taskWaits(taskId: unknown, mutations: Mutation[]): boolean {
  return mutations.some(item => item.state !== 'resolved' && item.lastError !== 'access_revoked' && (item.kind === 'task-status' ? item.resourceId === taskId
    : item.kind === 'activity' && item.body.taskId === taskId && item.state !== 'conflict' && !item.refused));
}

/** What goes out when somebody taps Retry. */
export function retried(item: Mutation, tasks: Task[], mutations: Mutation[]): Mutation {
  const again: Mutation = { ...item, state: 'pending', attempts: 0, lastError: null, refused: false };
  const { taskId, taskVersion, ...body } = item.body;
  if (item.kind !== 'activity' || !taskId || item.state !== 'conflict' || !notOnFarm.includes(item.lastError || '')) return again;
  const movedOn = ['version_conflict', 'task_already_final'].includes(item.lastError!)
    || tasks.some(task => task.id === taskId && task.version > Number(taskVersion))
    || taskWaits(taskId, mutations.filter(other => other.id !== item.id));
  return movedOn ? { ...again, body } : again;
}

/** Files of a field record follow once the farm has the record. */
export function filesToSend(files: Attachment[], mutations: Mutation[]): Attachment[] {
  return files.filter(file => file.state === 'pending' && !mutations.some(item => item.id === file.activityId));
}

/**
 * How long waiting work rests before it is tried again unasked; undefined when nothing waits. What lacks only a connection
 * goes after half a minute, then less and less often. A server in trouble is left in peace for the longest pause each time.
 */
export function pauseBeforeTry(tries: number, mutations: Mutation[], files: Attachment[]): number | undefined {
  const change = mutations.find(item => item.state === 'pending'), next = change ? [change] : filesToSend(files, mutations);
  if (!next.length) return undefined;
  return next.some(item => !item.lastError || item.lastError === 'network_error') ? Math.min(30_000 * 2 ** tries, 480_000) : 480_000;
}
