import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ApiError, type ApiClient } from '../src/api';
import { LocalRepository } from '../src/repository';
import { mutationRequest, Synchronizer } from '../src/sync';
import type { FarmSnapshot, Mutation, RecordDraft } from '../src/types';
import { activity, attachment, TestDatabase } from './helpers';

function api(handler: (path: string, method: string, body: unknown) => Promise<unknown>, media?: (path: string, body: unknown) => Promise<unknown>): ApiClient {
  return { request: <T>(path: string, method = 'GET', body?: unknown) => handler(path, method, body) as Promise<T>, upload: <T>(path: string, body: unknown) => (media ? media(path, body) : Promise.resolve({ id: (body as { id: string }).id, status: 'stored' })) as Promise<T> };
}

test('SQLite restart keeps one exact field payload; a lost acknowledgement retries its ID and uploads media only after acknowledgement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-farmer-native-'));
  const filename = join(directory, 'account-a.db');
  let repository = new LocalRepository(new TestDatabase(filename));
  try {
    await repository.initialize();
    const mutation = activity();
    const file = attachment(mutation);
    await repository.saveDraft(mutation.farmId, { id: mutation.id, projectId: String(mutation.body.projectId), kind: 'input_use', observedLocal: '2026-11-03T11:00', note: String(mutation.body.note), quantity: '5', unit: 'kg', stockItemId: String(mutation.body.stockItemId), amount: '', currency: '', taskId: '' });
    await repository.attach(file); await repository.enqueue(mutation, true);
    const accepted = new Map<string, unknown>(); let stockEffects = 0; let costEffects = 0; let calls = 0; let mediaCalls = 0;
    const transport = api(async (_path, _method, body) => {
      calls++; const item = body as { id: string };
      if (!accepted.has(item.id)) { accepted.set(item.id, body); stockEffects++; costEffects++; throw new ApiError(0, 'network_error'); }
      assert.deepEqual(accepted.get(item.id), body); return { id: item.id };
    }, async (_path, body) => { mediaCalls++; assert.equal((body as { activityId: string }).activityId, mutation.id); return { id: file.id, status: 'stored' }; });
    await new Synchronizer(repository, transport).flush(mutation.farmId, { media: true });
    assert.equal(mediaCalls, 0); assert.equal((await repository.mutations(mutation.farmId))[0]!.attempts, 0, 'no answer, no attempt');
    await repository.close();
    repository = new LocalRepository(new TestDatabase(filename)); await repository.initialize();
    assert.equal(await repository.draft(mutation.farmId), null);
    assert.deepEqual((await repository.mutations(mutation.farmId))[0]!.body, mutation.body);
    const result = await new Synchronizer(repository, transport).flush(mutation.farmId, { media: true });
    assert.equal(result.accepted, 1); assert.equal(calls, 2); assert.equal(stockEffects, 1); assert.equal(costEffects, 1); assert.equal(mediaCalls, 1);
    assert.deepEqual(await repository.mutations(mutation.farmId), []);
    assert.equal((await repository.attachments(mutation.farmId))[0]!.state, 'synced');
    assert.equal((await repository.attachments(mutation.farmId))[0]!.dataBase64, '');
  } finally { await repository.close(); await rm(directory, { recursive: true, force: true }); }
});

test('media failures retain the photograph without repeating accepted metadata', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const mutation = activity(); const file = attachment(mutation);
    await repository.attach(file); await repository.enqueue(mutation);
    let activities = 0; let uploads = 0;
    const transport = api(async (_path, method) => { if (method === 'POST') activities++; return { id: mutation.id }; }, async () => { uploads++; if (uploads === 1) throw new ApiError(503, 'unavailable'); return { id: file.id, status: 'stored' }; });
    const sync = new Synchronizer(repository, transport);
    await sync.flush(mutation.farmId, { media: true });
    assert.equal(activities, 1); assert.equal((await repository.attachments(mutation.farmId))[0]!.dataBase64, file.dataBase64);
    await sync.flush(mutation.farmId, { media: true }); assert.equal(activities, 1); assert.equal(uploads, 2);
  } finally { await repository.close(); }
});

test('an idempotency conflict retains the original payload and prevents dependent media upload', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const mutation = activity(); await repository.attach(attachment(mutation)); await repository.enqueue(mutation);
    let calls = 0; let uploads = 0;
    const sync = new Synchronizer(repository, api(async () => { calls++; throw new ApiError(409, 'idempotency_conflict'); }, async () => { uploads++; return {}; }));
    await sync.flush(mutation.farmId, { media: true }); await sync.flush(mutation.farmId, { media: true });
    const retained = (await repository.mutations(mutation.farmId))[0]!;
    assert.equal(retained.state, 'conflict'); assert.deepEqual(retained.body, mutation.body); assert.equal(calls, 1); assert.equal(uploads, 0);
    await assert.rejects(repository.enqueue({ ...mutation, body: { ...mutation.body, quantity: 9 } }), /idempotency_conflict/);
  } finally { await repository.close(); }
});

test('expired access stops synchronisation and leaves the record recoverable', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const first = activity(); const second = activity(first.farmId); await repository.enqueue(first); await repository.enqueue(second);
    let calls = 0;
    const result = await new Synchronizer(repository, api(async () => { calls++; throw new ApiError(401, 'unauthorized'); })).flush(first.farmId, { media: true });
    assert.equal(result.unauthorized, true); assert.equal(calls, 1);
    assert.deepEqual((await repository.mutations(first.farmId)).map(item => [item.state, item.attempts, item.body]), [first, second].map(item => ['pending', 0, item.body]));
    const submitted: string[] = [];
    const signedIn = new Synchronizer(repository, api(async (_path, _method, body) => {
      const { id } = body as { id: string }; submitted.push(id); return { id };
    }));
    await signedIn.flush(first.farmId); assert.deepEqual(submitted, [first.id, second.id], 'both go out after the next sign-in, in their order');

    // The session can also end between a record and its photo.
    const photo = attachment(first); await repository.attach({ ...photo, state: 'pending' });
    const ended = await new Synchronizer(repository, api(async () => assert.fail('nothing else is asked'), async () => { throw new ApiError(401, 'onesa_sign_in_required'); })).flush(first.farmId, { media: true });
    assert.equal(ended.unauthorized, true);
    assert.deepEqual(await repository.attachments(first.farmId), [{ ...photo, state: 'pending' }]);
    assert.equal((await signedIn.flush(first.farmId, { media: true })).mediaUploaded, 1);
  } finally { await repository.close(); }
});

test('a file that never gets through holds nobody up and is sent five times at most; without a connection nothing counts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-farmer-heavy-file-'));
  const filename = join(directory, 'account.db');
  let repository = new LocalRepository(new TestDatabase(filename)); await repository.initialize();
  try {
    for (const trouble of [new ApiError(0, 'network_error'), new ApiError(500, 'internal_error')]) {
      const record = activity(), heavy = attachment(record), photo = attachment(record), later = attachment(record);
      let farm: 'answers' | 'unreachable' | 'in trouble' = 'unreachable'; const uploads: string[] = []; let asked = 0;
      const ask = () => { asked++; if (farm !== 'answers') throw farm === 'unreachable' ? new ApiError(0, 'network_error') : new ApiError(503, 'unavailable'); };
      const sync = () => new Synchronizer(repository, api(async path => { assert.equal(path, '/v1/farms', 'a small read, nothing else'); ask(); return { items: [] }; }, async (_path, body) => {
        const { id } = body as { id: string }; uploads.push(id);
        if (farm === 'in trouble') throw new ApiError(503, 'unavailable');
        if (farm === 'unreachable') throw new ApiError(0, 'network_error');
        if (id === heavy.id) throw trouble;
        return { id, status: 'stored' };
      }));
      const files = async () => (await repository.attachments(record.farmId)).map(item => [item.state, item.attempts, item.lastError]);
      for (const file of [heavy, photo]) await repository.attach({ ...file, activityId: undefined, assetId: record.id, state: 'pending' });
      for (const [state, lastError] of [['unreachable', 'network_error'], ['in trouble', 'unavailable']] as const) {
        farm = state; uploads.length = 0; asked = 0;
        for (let turn = 0; turn < 7; turn++) assert.equal((await sync().flush(record.farmId, { media: true, unasked: turn % 2 === 0 })).review, false);
        assert.deepEqual([uploads, asked], [Array(7).fill(heavy.id), 7], 'a try ends with the first file when nothing gets through');
        assert.deepEqual(await files(), [['pending', 0, lastError], ['pending', 0, null]]);
      }

      farm = 'answers'; uploads.length = 0;
      await sync().flush(record.farmId, { media: true });
      assert.deepEqual(uploads, [heavy.id, photo.id], 'the next file goes in the same try');
      await repository.attach({ ...later, activityId: undefined, assetId: record.id, state: 'pending' });
      const reviews: boolean[] = [];
      for (let turn = 0; turn < 12; turn++) reviews.push((await sync().flush(record.farmId, { media: true, unasked: turn % 2 === 0 })).review);
      assert.deepEqual([heavy, photo, later].map(file => uploads.filter(id => id === file.id).length), [5, 1, 1]);
      assert.deepEqual(reviews.map(Number), [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0], 'somebody hears of it once');
      const set = [['blocked', 5, trouble.status ? 'internal_error' : 'request_failed'], ['synced', 1, null], ['synced', 1, null]];
      assert.deepEqual(await files(), set);
      await repository.close();
      repository = new LocalRepository(new TestDatabase(filename)); await repository.initialize();
      await sync().flush(record.farmId, { media: true });
      assert.deepEqual([await files(), uploads.length], [set, 7], 'opening the app again does not start over');
    }
  } finally { await repository.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a bad spell for files sets aside one file, and the others go out by themselves afterwards', async () => {
  for (const trouble of [new ApiError(0, 'network_error'), new ApiError(503, 'unavailable')]) {
    const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
    try {
      const record = activity(), files = [attachment(record), attachment(record), attachment(record)], ids = files.map(file => file.id);
      let storage = false; const uploads: string[] = [];
      const sync = new Synchronizer(repository, api(async () => ({ items: [] }), async (_path, body) => {
        const { id } = body as { id: string }; uploads.push(id);
        if (!storage) throw trouble;
        return { id, status: 'stored' };
      }));
      const states = async () => (await repository.attachments(record.farmId)).map(item => [item.state, item.attempts]);
      for (const file of files) await repository.attach({ ...file, activityId: undefined, assetId: record.id, state: 'pending' });
      // 45 minutes with the app open: one try every eight minutes.
      for (let turn = 0; turn < 6; turn++) await sync.flush(record.farmId, { media: true, unasked: true });
      assert.deepEqual(ids.map(id => uploads.filter(upload => upload === id).length), [5, 6, 1], 'never more than two files in one try');
      assert.deepEqual(await states(), [['blocked', 5], ['pending', 1], ['pending', 0]]);
      storage = true;
      await sync.flush(record.farmId, { media: true, unasked: true });
      assert.deepEqual((await states()).map(([state]) => state), ['blocked', 'synced', 'synced']);
    } finally { await repository.close(); }
  }
});

test('concurrent flushes coalesce and an entry added during upload is not lost', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const first = activity(); const second = activity(first.farmId); await repository.enqueue(first);
    let release: () => void = () => undefined; const gate = new Promise<void>(resolve => { release = resolve; }); let calls = 0;
    const sync = new Synchronizer(repository, api(async (_path, _method, body) => { calls++; await gate; return { id: (body as { id: string }).id }; }));
    const one = sync.flush(first.farmId); const two = sync.flush(first.farmId); assert.equal(one, two);
    await repository.enqueue(second); release(); await Promise.all([one, two]);
    assert.equal(calls, 1); assert.equal((await repository.mutations(first.farmId))[0]!.id, second.id);
    await sync.flush(first.farmId); assert.equal(calls, 2); assert.equal((await repository.mutations(first.farmId)).length, 0);
  } finally { await repository.close(); }
});

test('farm/account caches are isolated; revoked membership clears cached reads but retains blocked drafts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-farmer-native-'));
  const a = new LocalRepository(new TestDatabase(join(directory, 'user-a.db'))); const b = new LocalRepository(new TestDatabase(join(directory, 'user-b.db')));
  await a.initialize(); await b.initialize();
  try {
    const first = activity(); const other = activity();
    const snapshot: FarmSnapshot = { farm: { id: first.farmId, name: 'Isolated fixture farm', role: 'owner', timezone: 'Africa/Harare' }, projects: [], tasks: [], activities: [], stock: [], members: [], assets: [], syncedAt: first.createdAt };
    await a.saveSnapshot(snapshot); await a.enqueue(first); await a.enqueue(other); await a.setPreference(`farm:${first.farmId}:project:test`, { confidential: true });
    assert.equal(await b.snapshot(first.farmId), null); assert.deepEqual(await b.mutations(first.farmId), []);
    await a.revokeFarm(first.farmId);
    assert.equal(await a.snapshot(first.farmId), null); assert.equal(await a.preference(`farm:${first.farmId}:project:test`), null);
    assert.equal((await a.mutations(first.farmId))[0]!.lastError, 'access_revoked'); assert.equal((await a.mutations(other.farmId))[0]!.state, 'pending');
  } finally { await a.close(); await b.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a local transaction failure keeps the draft and media without creating a partial outbox entry', async () => {
  const db = new TestDatabase(':memory:'); const repository = new LocalRepository(db); await repository.initialize();
  try {
    const mutation = activity(); const file = attachment(mutation); await repository.attach(file);
    const draft: RecordDraft = { id: mutation.id, projectId: String(mutation.body.projectId), kind: 'input_use', observedLocal: '2026-11-03T11:00', note: 'Draft', quantity: '5', unit: 'kg', stockItemId: String(mutation.body.stockItemId), amount: '', currency: '', taskId: '' };
    await repository.saveDraft(mutation.farmId, draft);
    await db.execAsync("CREATE TRIGGER fail_attachment BEFORE UPDATE ON attachments BEGIN SELECT RAISE(FAIL, 'test disk failure'); END;");
    await assert.rejects(repository.enqueue(mutation, true), /test disk failure/);
    assert.deepEqual(await repository.mutations(mutation.farmId), []); assert.deepEqual(await repository.draft(mutation.farmId), draft); assert.equal((await repository.attachments(mutation.farmId))[0]!.state, 'draft');
  } finally { await repository.close(); }
});

test('five failed attempts stop automatic retries; explicit retry preserves the same client ID', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const mutation = activity(); await repository.enqueue(mutation); let calls = 0;
    const sync = new Synchronizer(repository, api(async () => { calls++; throw new ApiError(503, 'unavailable'); }));
    for (let attempt = 0; attempt < 7; attempt++) await sync.flush(mutation.farmId);
    assert.equal(calls, 5); const blocked = (await repository.mutations(mutation.farmId))[0]!; assert.equal(blocked.state, 'blocked');
    await repository.updateMutation({ ...blocked, state: 'pending', attempts: 0 });
    await new Synchronizer(repository, api(async (_path, _method, body) => { assert.equal((body as { id: string }).id, mutation.id); return { id: mutation.id }; })).flush(mutation.farmId);
    assert.deepEqual(await repository.mutations(mutation.farmId), []);
  } finally { await repository.close(); }
});

test('tries without a connection never block a record or its photo; work that an older app blocked for that waits again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-farmer-unreached-'));
  const filename = join(directory, 'account.db');
  let repository = new LocalRepository(new TestDatabase(filename)); await repository.initialize();
  try {
    const record = activity(), photo = attachment(record), refused = activity(record.farmId), unheard = activity(record.farmId); let connected = false; const calls: string[] = [];
    await repository.attach(photo); await repository.enqueue(record);
    const answer = (path: string, body: unknown) => { if (!connected) throw new ApiError(0, 'network_error'); calls.push(path.split('/').at(-1)!); return { id: (body as { id: string }).id, status: 'stored' }; };
    const sync = () => new Synchronizer(repository, api(async (path, _method, body) => answer(path, body), async (path, body) => answer(path, body)));
    for (let turn = 0; turn < 7; turn++) await sync().flush(record.farmId, { media: true });
    assert.deepEqual(await repository.mutations(record.farmId), [{ ...record, lastError: 'network_error', refused: false }]);

    // Older apps blocked these, and after the end of a session too; they did not note down what was refused.
    const older = [{ ...refused, state: 'blocked', attempts: 1, lastError: 'invalid_input' }, { ...unheard, state: 'blocked', attempts: 5, lastError: 'internal_error' }] as const;
    for (const item of [refused, unheard]) await repository.enqueue(item);
    for (const item of older) await repository.updateMutation(item);
    for (const [lastError, attempts] of [['network_error', 5], ['unauthorized', 1], ['onesa_sign_in_required', 3]] as const) {
      await repository.updateMutation({ ...record, state: 'blocked', attempts, lastError });
      await repository.updateAttachment({ ...photo, state: 'blocked', attempts, lastError });
      await repository.close();
      repository = new LocalRepository(new TestDatabase(filename)); await repository.initialize();
      assert.deepEqual(await repository.mutations(record.farmId), [record, { ...older[0], refused: true }, older[1]]);
      assert.deepEqual(await repository.attachments(record.farmId), [{ ...photo, state: 'pending' }]);
    }
    connected = true;
    assert.deepEqual(await sync().flush(record.farmId, { media: true }), { accepted: 1, failed: 0, review: false, unauthorized: false, mediaUploaded: 1 });
    assert.deepEqual(calls, ['activities', 'media']);
  } finally { await repository.close(); await rm(directory, { recursive: true, force: true }); }
});

test('the offline path cannot queue delayed actuator commands or inject a resource path', () => {
  const mutation = activity();
  assert.throws(() => mutationRequest({ ...mutation, kind: 'equipment-command' } as unknown as Mutation), /unsafe_offline_action/);
  assert.throws(() => mutationRequest({ ...mutation, kind: 'task-status', resourceId: '../assets/pump/commands' }), /invalid_record/);
  assert.match(mutationRequest(mutation).path, /\/activities$/);
});

test('restart resumes legacy pending records and photos interrupted on their fifth attempt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-farmer-interrupted-'));
  const filename = join(directory, 'account.db');
  let repository = new LocalRepository(new TestDatabase(filename)); await repository.initialize();
  try {
    const record = activity(); const photo = attachment(record);
    await repository.attach(photo); await repository.enqueue(record);
    await repository.updateMutation({ ...record, attempts: 5 });
    await repository.updateAttachment({ ...photo, state: 'pending', attempts: 5 });
    await repository.close();
    repository = new LocalRepository(new TestDatabase(filename)); await repository.initialize();
    const sync = new Synchronizer(repository, api(async (_path, _method, body) => {
      assert.deepEqual(body, record.body); return { id: record.id };
    }, async (_path, body) => {
      const payload = body as { id: string; dataBase64: string };
      assert.equal(payload.id, photo.id); assert.equal(payload.dataBase64, photo.dataBase64);
      return { id: photo.id, status: 'stored' };
    }));
    const result = await sync.flush(record.farmId, { media: true });
    assert.equal(result.accepted, 1); assert.equal(result.mediaUploaded, 1);
    assert.deepEqual(await repository.mutations(record.farmId), []);
    assert.equal((await repository.attachments(record.farmId))[0]!.state, 'synced');
  } finally { await repository.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a late response cannot reopen a revoked queue or send later work under an old role', async () => {
  for (const during of ['record', 'photo', 'question'] as const) {
    const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
    try {
      const first = activity(); const second = activity(first.farmId);
      for (const record of [first, second]) {
        await repository.attach(attachment(record)); await repository.enqueue(record);
      }
      let calls = 0;
      const lateFailure = async () => {
        calls++; await repository.revokeFarm(first.farmId); throw new ApiError(503, 'unavailable');
      };
      const sync = new Synchronizer(repository, api(during === 'record' ? lateFailure : async (path, _method, body) => path === '/v1/farms' ? lateFailure() : { id: (body as { id: string }).id },
        during === 'photo' ? lateFailure : async () => { throw new ApiError(0, 'network_error'); }));
      await sync.flush(first.farmId, { media: true });
      assert.equal(calls, 1);
      const pending = await repository.mutations(first.farmId);
      assert.equal(pending.length, during === 'record' ? 2 : 0);
      for (const item of [...pending, ...await repository.attachments(first.farmId)]) {
        assert.equal(item.state, 'blocked'); assert.equal(item.lastError, 'access_revoked');
      }
      await sync.flush(first.farmId, { media: true }); assert.equal(calls, 1);
    } finally { await repository.close(); }
  }
});

test('submitting a recovered field draft does not requeue a previously revoked photograph', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const record = activity(); const photo = attachment(record);
    await repository.attach(photo);
    await repository.revokeFarm(record.farmId);
    await repository.enqueue(record);
    assert.equal((await repository.attachments(record.farmId))[0]!.state, 'blocked');
    const sync = new Synchronizer(repository, api(async () => ({ id: record.id }), async () => assert.fail('revoked photo was sent')));
    const result = await sync.flush(record.farmId, { media: true });
    assert.equal(result.accepted, 1); assert.equal(result.mediaUploaded, 0); assert.equal(result.failed, 0);
  } finally { await repository.close(); }
});

test('a photo stays queued until the API confirms that its exact ID was stored', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const record = activity(); const photo = attachment(record);
    await repository.attach(photo); await repository.enqueue(record);
    const receipts = [null, { id: record.id, status: 'stored' }, { id: photo.id, status: 'pending' }, { id: photo.id, status: 'stored' }];
    const sync = new Synchronizer(repository, api(async () => ({ id: record.id }), async () => receipts.shift()));
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await sync.flush(record.farmId, { media: true });
      assert.equal(result.failed, 1);
      const retained = (await repository.attachments(record.farmId))[0]!;
      assert.equal(retained.state, 'pending'); assert.equal(retained.lastError, 'invalid_response');
      assert.equal(retained.dataBase64, photo.dataBase64);
    }
    const result = await sync.flush(record.farmId, { media: true }); assert.equal(result.mediaUploaded, 1);
    assert.equal((await repository.attachments(record.farmId))[0]!.dataBase64, '');
  } finally { await repository.close(); }
});

test('field records require a matching acknowledgement and task edits match the server task ID', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const record = activity(); const task = activity(record.farmId); const taskId = String(task.body.projectId);
    await repository.attach(attachment(record)); await repository.enqueue(record);
    await repository.enqueue({ ...task, kind: 'task-status', resourceId: taskId, body: { version: 2, status: 'started' } });
    let correct = false;
    const sync = new Synchronizer(repository, api(async (_path, method) => ({
      id: method === 'PATCH' ? taskId : correct ? record.id : task.id,
    })));
    const first = await sync.flush(record.farmId, { media: true });
    assert.equal(first.accepted, 0); assert.equal(first.mediaUploaded, 0);
    assert.equal((await repository.mutations(record.farmId))[0]!.lastError, 'invalid_response');
    correct = true;
    const second = await sync.flush(record.farmId, { media: true });
    assert.equal(second.accepted, 2); assert.equal(second.mediaUploaded, 1);
    assert.deepEqual(await repository.mutations(record.farmId), []);
  } finally { await repository.close(); }
});

test('a task change whose answer was lost is accepted once; a change by someone else stays a conflict', async () => {
  const repository = new LocalRepository(new TestDatabase(':memory:')); await repository.initialize();
  try {
    const base = activity(), id = String(base.body.projectId), farm = base.farmId;
    const task = { id, project_id: null, assignee_id: null, title: 'Weed the rows', instructions: '', due_at: null, status: 'planned' as const, version: 2, evidence: '' };
    const change: Mutation = { ...base, kind: 'task-status', resourceId: id, body: { version: 2, status: 'completed', evidence: 'Done as planned' } };
    await repository.saveSnapshot({ farm: { id: farm, name: 'Isolated fixture farm', role: 'owner', timezone: 'Africa/Harare' }, projects: [], tasks: [task], activities: [], stock: [], members: [], assets: [], syncedAt: base.createdAt });
    await repository.enqueue(change);
    const saved = { ...task, status: 'completed', version: 3, evidence: 'Done as planned' };
    const answers: unknown[] = [undefined, { ...saved, evidence: 'Done by a neighbour' }, { ...saved, version: 4 }, { ...saved, status: 'blocked' }, null];
    let current: unknown;
    const sync = new Synchronizer(repository, api(async () => { throw new ApiError(409, 'version_conflict', current); }));
    for (current of answers) {
      assert.equal((await sync.flush(farm)).accepted, 0);
      assert.equal((await repository.mutations(farm))[0]!.state, 'conflict');
      await repository.updateMutation(change);
    }
    assert.deepEqual((await repository.snapshot(farm))!.tasks, [task]);
    current = saved;
    assert.deepEqual(await sync.flush(farm), { accepted: 1, failed: 0, review: false, unauthorized: false, mediaUploaded: 0 });
    assert.deepEqual(await repository.mutations(farm), []);
    assert.deepEqual((await repository.snapshot(farm))!.tasks, [saved], 'the saved farm shows it without a new download');

    await repository.accept(change);
    assert.deepEqual((await repository.snapshot(farm))!.tasks, [saved], 'an answer for an older version does not touch a newer task');
  } finally { await repository.close(); }
});
