import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ApiError } from '../src/api';
import { afterFailure, filesToSend, pauseBeforeTry, retried, taskWaits } from '../src/outbox';
import type { Attachment, Mutation, Task } from '../src/types';
import { activity, attachment } from './helpers';

const task: Task = { id: randomUUID(), project_id: null, assignee_id: null, title: 'Feed the maize', instructions: '', due_at: null, status: 'planned', version: 1, evidence: '' };
const base = activity();
const plain = base.body;
/** A field record that names the task, as the phone keeps it after this answer. */
function after(...answers: unknown[]): Mutation {
  return answers.reduce<Mutation>((record, answer) => ({ ...record, ...afterFailure(record.attempts, answer) }), { ...base, body: { ...plain, taskId: task.id, taskVersion: 1 } });
}
const unreached = new TypeError('Network request failed');
const no = (status: number, code: string) => new ApiError(status, code);
const five = (error: unknown) => Array.from({ length: 5 }, () => error);

test('a try that never reached the server does not count; five server errors block a change without refusing it', () => {
  const states = (...answers: unknown[]) => { const { state, attempts, refused } = after(...answers); return [state, attempts, refused]; };
  assert.deepEqual(states(...five(unreached), ...five(new ApiError(0, 'network_error'))), ['pending', 0, false]);
  assert.deepEqual(states(no(503, 'unavailable'), unreached, no(502, 'invalid_response'), unreached), ['pending', 2, false]);
  for (const error of [no(500, 'internal_error'), no(408, 'request_failed'), no(429, 'rate_limited'), no(200, 'invalid_response'), no(409, 'retry_transaction')]) {
    assert.deepEqual(states(...five(error).slice(1)), ['pending', 4, false], error.code);
    assert.deepEqual(states(...five(error)), ['blocked', 5, false], error.code);
  }
  assert.deepEqual(states(no(409, 'insufficient_stock')), ['conflict', 1, true]);
  assert.deepEqual(states(no(400, 'invalid_input')), ['blocked', 1, true]);
  // The app asked by itself: a server error is noted, and only a real answer changes anything.
  assert.deepEqual(afterFailure(4, no(503, 'unavailable'), false), { state: 'pending', attempts: 4, lastError: 'unavailable', refused: false });
  assert.deepEqual(afterFailure(0, no(403, 'forbidden'), false), { state: 'blocked', attempts: 1, lastError: 'forbidden', refused: true });
  // The session had ended, whatever the server calls that.
  for (const code of ['unauthorized', 'onesa_sign_in_required']) assert.deepEqual(afterFailure(4, no(401, code)), { state: 'pending', attempts: 4, lastError: null, refused: false });
});

test('a task is free again only when its answer was refused, given up or can never be sent', () => {
  const waits = (item: Mutation) => taskWaits(task.id, [item]);
  for (const answers of [[], [unreached], five(no(500, 'internal_error')), [no(401, 'unauthorized')]]) assert.equal(waits(after(...answers)), true);
  for (const refusal of [no(409, 'insufficient_stock'), no(409, 'version_conflict'), no(403, 'task_permission_required'), no(400, 'invalid_input')]) assert.equal(waits(after(refusal)), false, refusal.code);
  const change: Mutation = { ...base, kind: 'task-status', resourceId: task.id, body: { version: 1, status: 'started' } };
  assert.deepEqual([change, { ...change, state: 'conflict' as const }, { ...change, state: 'resolved' as const }].map(waits), [true, true, false]);
  // The person lost the farm or changed role: this work stays here for good, so it cannot hold the task.
  for (const item of [change, after()]) assert.equal(waits({ ...item, state: 'blocked', lastError: 'access_revoked' }), false);
  assert.equal(taskWaits(randomUUID(), [after(), change]), false);
});

test('Retry changes a record only when the server has proved that it is not on the farm and its task has moved on', () => {
  const finished = { ...task, status: 'completed' as const, version: 2 };
  const done: Mutation = { ...activity(base.farmId), kind: 'task-status', resourceId: task.id, body: { version: 1, status: 'completed' } };
  const sent = (item: Mutation, tasks: Task[], others: Mutation[] = []) => {
    const again = retried(item, tasks, [...others, item]);
    assert.deepEqual({ ...again, body: item.body }, { ...item, state: 'pending', attempts: 0, lastError: null, refused: false });
    return again.body;
  };
  for (const code of ['insufficient_stock', 'project_closed', 'treatment_restriction']) {
    const record = after(no(409, code));
    assert.deepEqual(sent(record, [finished]), plain, code);
    assert.deepEqual(sent(record, [task], [done]), plain, 'an answer that still waits here comes first');
    assert.deepEqual(sent(record, [task]), record.body, 'the record can still finish its task');
    assert.deepEqual(sent(record, []), record.body, 'nothing is known about the task');
  }
  for (const code of ['version_conflict', 'task_already_final']) assert.deepEqual(sent(after(unreached, no(409, code)), [task]), plain, code);
  // It may be on the farm, or nothing says that it is not.
  for (const answers of [[], [unreached], five(no(500, 'internal_error')), [unreached, no(401, 'unauthorized')], [unreached, no(403, 'forbidden')], [unreached, no(404, 'not_found')], [unreached, no(400, 'invalid_input')],
    [no(409, 'idempotency_conflict')], [no(409, 'record_conflict')], [no(409, 'invalid_response')], five(no(409, 'retry_transaction'))]) {
    const record = after(...answers);
    assert.deepEqual(sent(record, [finished], [done]), record.body, record.lastError ?? 'never sent');
  }
  // Delivered without its task but unheard of, it is repeated as it then was.
  const without = { ...retried(after(no(409, 'version_conflict')), [finished], []), ...afterFailure(0, unreached) };
  assert.deepEqual(sent(without, [finished]), plain);
  const change = { ...done, state: 'conflict' as const, lastError: 'version_conflict' };
  assert.deepEqual(sent(change, [finished]), done.body);
});

test('waiting work is tried again soon and then less often, at once seldom after a server error, and files follow their record', () => {
  const photo: Attachment = { ...attachment(base), state: 'pending' }, tooMuch = { ...photo, lastError: 'request_failed', attempts: 1 };
  const minutes = (mutations: Mutation[], files: Attachment[] = []) => [0, 1, 2, 3, 4, 9].map(tries => (pauseBeforeTry(tries, mutations, files) ?? NaN) / 60_000);
  const soon = [0.5, 1, 2, 4, 8, 8], seldom = [8, 8, 8, 8, 8, 8], never = soon.map(() => NaN);
  assert.deepEqual(minutes([]), never);
  assert.deepEqual(minutes([after()]), soon);
  assert.deepEqual(minutes([after(no(401, 'unauthorized'))]), soon);
  assert.deepEqual(minutes([after(no(500, 'internal_error')), after()]), seldom, 'the oldest goes first, and the server was in trouble');
  assert.deepEqual(minutes([after(no(409, 'insufficient_stock')), after(no(503, 'unavailable'), unreached)]), soon);
  assert.deepEqual(minutes([after(no(409, 'insufficient_stock'))], [photo]), never, 'the photo waits for its record');
  assert.deepEqual(minutes([], [photo]), soon);
  assert.deepEqual(minutes([], [tooMuch]), seldom);
  assert.deepEqual(minutes([], [tooMuch, photo]), soon, 'one file does not slow down the others');
  assert.deepEqual(filesToSend([photo, { ...photo, state: 'draft' }, { ...photo, state: 'synced' }, { ...photo, state: 'blocked' }], [{ ...activity(base.farmId) }]), [photo]);
});
