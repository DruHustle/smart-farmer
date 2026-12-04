import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalRepository } from '../src/repository';
import { recentRecords, tasksByDueDate } from '../src/today';
import type { FarmSnapshot, RecordDraft, Task } from '../src/types';
import { activity, attachment, TestDatabase } from './helpers';

function blank(id = randomUUID()): RecordDraft {
  return { id, projectId: '', kind: 'work', observedLocal: '2026-12-01T10:00', note: '', quantity: '', unit: '', stockItemId: '', amount: '', currency: '', taskId: '' };
}

function snapshot(id: string): FarmSnapshot {
  return { farm: { id, timezone: 'Africa/Harare', name: 'Test farm', role: 'owner' }, tasks: [], activities: [], projects: [], members: [], stock: [], assets: [], syncedAt: '2026-11-30T12:00:00Z' };
}

test('reopening and rapid repeated saves preserve the next draft and exactly one local harvest across restart and acknowledgement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'farmer-daybook-'));
  const filename = join(directory, 'fixture.db');
  let repository = new LocalRepository(new TestDatabase(filename));
  const harvest = activity();
  harvest.body = { ...harvest.body, kind: 'harvest', quantity: 18, unit: 'kg' };
  const draft = { ...blank(), id: harvest.id, kind: 'harvest' as const, note: 'First note' };
  try {
    await repository.initialize();
    await repository.saveSnapshot(snapshot(harvest.farmId));
    const [opened, second] = await Promise.all([repository.openDraft(harvest.farmId, draft), repository.openDraft(harvest.farmId, blank())]);
    assert.deepEqual(opened, second);
    const corrected = { ...draft, note: 'Corrected note' };
    await repository.saveDraft(harvest.farmId, corrected);
    harvest.body.note = corrected.note;
    const next = blank();
    const [one, two] = await Promise.allSettled([repository.enqueue(harvest, next), repository.enqueue(harvest, blank())]);
    assert.equal(one.status, 'fulfilled'); assert.equal(two.status, 'rejected');
    await repository.saveDraft(harvest.farmId, draft); // Late text event from the previous editor.
    assert.deepEqual(await repository.openDraft(harvest.farmId, blank()), next);
    await repository.close();
    repository = new LocalRepository(new TestDatabase(filename));
    await repository.initialize();
    const before = recentRecords((await repository.snapshot(harvest.farmId))!, await repository.mutations(harvest.farmId));
    assert.equal(before.length, 1); assert.equal(before[0]?.state, 'pending');
    assert.equal(before[0]?.activity.unit, 'kg'); assert.equal(before[0]?.activity.quantity, '18');
    assert.equal(before[0]?.activity.note, corrected.note);
    await repository.accept(harvest);
    const after = await repository.snapshot(harvest.farmId);
    assert.deepEqual(recentRecords(after!, await repository.mutations(harvest.farmId)), [{ activity: before[0]?.activity, state: 'synced' }]);
    assert.equal(after?.syncedAt, snapshot(harvest.farmId).syncedAt, 'receipt does not advance full-farm freshness');
    await assert.rejects(repository.enqueue(harvest, blank()), /versionConflict/);
    assert.equal((await repository.mutations(harvest.farmId)).length, 0);
  } finally { await repository.close(); await rm(directory, { recursive: true, force: true }); }
});

test('storage failure during draft replacement rolls back the queue, attachments and original record together', async () => {
  const db = new TestDatabase(':memory:'); const repository = new LocalRepository(db);
  try {
    await repository.initialize();
    const entry = activity(); const draft = { ...blank(), id: entry.id };
    await repository.openDraft(entry.farmId, draft); await repository.attach(attachment(entry));
    await db.execAsync("CREATE TRIGGER reject_draft BEFORE UPDATE ON drafts BEGIN SELECT RAISE(FAIL, 'test write failure'); END;");
    await assert.rejects(repository.enqueue(entry, blank()), /test write failure/);
    assert.deepEqual(await repository.draft(entry.farmId), draft); assert.deepEqual(await repository.mutations(entry.farmId), []);
    assert.equal((await repository.attachments(entry.farmId))[0]?.state, 'draft');
  } finally { await repository.close(); }
});

test('Today only shows records for this farm and role, keeps recorded currency, and hides resolved or revoked work', () => {
  const cost = activity(); cost.body = { ...cost.body, kind: 'cost', quantity: null, unit: null, amount: 12.5, currency: 'USD' };
  const farm = snapshot(cost.farmId);
  const items = [cost, activity(), { ...activity(cost.farmId), lastError: 'access_revoked' }, { ...activity(cost.farmId), state: 'resolved' as const }];
  const rows = recentRecords(farm, items);
  assert.equal(rows.length, 1); assert.equal(rows[0]?.activity.amount, '12.5'); assert.equal(rows[0]?.activity.currency, 'USD');
  assert.deepEqual(recentRecords({ ...farm, farm: { ...farm.farm, role: 'worker' } }, items), []);
});

test('open tasks with the earliest due date lead Today, and completed work is available in history', () => {
  const task: Task = { id: 'a', title: 'No date', due_at: null, project_id: null, assignee_id: null, status: 'planned', version: 1, instructions: '', evidence: null };
  const items = [task, { ...task, id: 'b', due_at: '2026-12-03T08:00:00Z' }, { ...task, id: 'c', due_at: '2026-11-30T08:00:00Z' }, { ...task, id: 'd', status: 'completed' as const, due_at: '2026-11-29T08:00:00Z' }];
  assert.deepEqual(tasksByDueDate(items, false).map(item => item.id), ['c', 'b', 'a']);
  assert.deepEqual(tasksByDueDate(items, true).map(item => item.id), ['c', 'b', 'a', 'd']);
  assert.equal(items[0], task);
});
