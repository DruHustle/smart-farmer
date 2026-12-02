import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '../src/api';
import { commissioningReauthentication } from '../src/commissioning-auth';
import { commissioningChecks, commissioningValues, createCommissioningReview, newCommissioningIntent, readPendingCommissioning, submitCommissioning, type CommissioningIntent, type PendingCommissioning } from '../src/commissioning-intent';
import { nativeAuthorizationUrl, ONESA_MFA_ACR, type OnesaConfig } from '../src/onesa-authorization';
import { createSessionWriter, requireSameAccount } from '../src/session-reauthentication';
import { LocalRepository } from '../src/repository';
import type { Session } from '../src/types';
import { TestDatabase } from './helpers';

const origin = 'https://farmer.example.test';
const session = (): Session => ({ origin, userId: randomUUID(), username: 'Synthetic owner', token: 'synthetic-old-token', language: 'sn', expiresAt: new Date(Date.now() + 600_000).toISOString() });
const config: OnesaConfig = { issuer: 'https://auth.example.test/', audience: 'https://api.farmer.example.test', clientId: 'web-fixture', nativeClientId: 'native-fixture', callback: origin + '/auth/onesa/callback' };
const proof = { state: 'native_' + 'a'.repeat(64), challenge: 'synthetic-S256-challenge', nonce: 'b'.repeat(64) };
const intent = (): CommissioningIntent => newCommissioningIntent({ id: randomUUID(), mode: 'control', evidence: 'Synthetic physical commissioning evidence.', ...Object.fromEntries(commissioningChecks.map(key => [key, true])) }, 7);
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

test('managed step-up preserves code, PKCE, state and nonce and requests the supported PAPE policy only', () => {
  const ordinary = new URL(nativeAuthorizationUrl(origin, config, proof, false));
  const stepped = new URL(nativeAuthorizationUrl(origin, config, proof, false, session()));
  assert.equal(stepped.origin + stepped.pathname, 'https://auth.example.test/authorize');
  assert.equal(stepped.searchParams.get('acr_values'), ONESA_MFA_ACR);
  assert.equal(stepped.searchParams.get('prompt'), 'login');
  assert.equal(stepped.searchParams.get('max_age'), '0');
  for (const key of ['acr_values', 'prompt', 'max_age']) { assert.equal(ordinary.searchParams.has(key), false); stepped.searchParams.delete(key); }
  assert.equal(stepped.href, ordinary.href);
  assert.equal(ordinary.searchParams.get('response_type'), 'code');
  assert.equal(ordinary.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(ordinary.searchParams.get('code_challenge'), proof.challenge);
  assert.equal(ordinary.searchParams.get('state'), proof.state);
  assert.equal(ordinary.searchParams.get('nonce'), proof.nonce);
  assert.equal(ordinary.searchParams.get('client_id'), config.nativeClientId);
  assert.equal(ordinary.searchParams.get('audience'), config.audience);
  assert.equal(ordinary.searchParams.get('redirect_uri'), config.callback);
});

test('MFA cannot target another API account context, legacy issuer or unsafe callback', () => {
  const expected = session();
  assert.throws(() => nativeAuthorizationUrl(origin, config, proof, false, { ...expected, origin: 'https://another.example.test' }), /invalid_response/);
  assert.throws(() => nativeAuthorizationUrl(origin, config, proof, false, { ...expected, userId: '' }), /invalid_response/);
  const legacy = { issuer: 'https://portal.example.test/api/v1/identity', clientId: 'legacy-fixture', callback: config.callback };
  const legacyUrl = new URL(nativeAuthorizationUrl(origin, legacy, proof, false));
  assert.equal(legacyUrl.pathname, '/api/v1/identity/auth');
  assert.equal(legacyUrl.searchParams.has('acr_values'), false);
  assert.throws(() => nativeAuthorizationUrl(origin, legacy, proof, false, expected), /invalid_response/);
  for (const bad of [
    { ...config, nativeClientId: undefined }, { ...config, issuer: 'http://auth.example.test/' },
    { ...config, callback: origin + '/elsewhere' }, { ...config, callback: config.callback + '?return=elsewhere' },
    { ...config, callback: 'https://user:secret@farmer.example.test/auth/onesa/callback' },
  ]) assert.throws(() => nativeAuthorizationUrl(origin, bad, proof, false, expected), /invalid_response/);
});

test('only the authenticated current user response selects a commissioning challenge', () => {
  const owner = session();
  for (const mode of ['password', 'managed_mfa'] as const)
    assert.equal(commissioningReauthentication({ id: owner.userId, commissioningReauthentication: mode }, owner.userId), mode);
  for (const value of [null, {}, { id: owner.userId }, { id: owner.userId, username: 'onesa+fixture', password_hash: '!' },
    { id: owner.userId, commissioningReauthentication: 'skip' }, { id: randomUUID(), commissioningReauthentication: 'managed_mfa' }])
    assert.equal(commissioningReauthentication(value, owner.userId), null);
});

test('same-account replacement refuses mismatched, expired and detached results before any storage write', async () => {
  const expected = session(); let current: Session | null = expected; let writes = 0; let commits = 0;
  const writer = createSessionWriter({ save: async () => { writes++; }, forget: async () => { writes++; } });
  const replace = (next: Session, active = true) => writer.replace(expected, next, () => current, () => active, () => { commits++; });
  for (const next of [{ ...expected, userId: randomUUID() }, { ...expected, origin: 'https://other.example.test' }]) {
    assert.throws(() => requireSameAccount(expected, next), /onesa_account_mismatch/);
    await assert.rejects(replace(next), /onesa_account_mismatch/);
  }
  await assert.rejects(replace({ ...expected, expiresAt: new Date(0).toISOString() }), /invalid_response/);
  await assert.rejects(replace({ ...expected, token: 'new' }, false), /onesa_reauthentication_cancelled/);
  current = { ...expected, token: 'already-replaced' };
  await assert.rejects(replace({ ...expected, token: 'new' }), /onesa_reauthentication_cancelled/);
  current = null;
  await assert.rejects(replace({ ...expected, token: 'new' }), /onesa_reauthentication_cancelled/);
  assert.equal(writes, 0); assert.equal(commits, 0);
});

test('a lock or form unmount during SecureStore persistence restores the old record without adoption', async () => {
  const expected = session(); const next = { ...expected, token: 'new-token' };
  const started = deferred(); const finish = deferred(); let active = true; let current = expected;
  const writes: (Session | null)[] = [];
  const writer = createSessionWriter({ save: async value => { writes.push(value); if (value.token === next.token) { started.resolve(); await finish.promise; } }, forget: async () => { writes.push(null); } });
  const outcome = assert.rejects(writer.replace(expected, next, () => current, () => active, value => { current = value; }), /onesa_reauthentication_cancelled/);
  await started.promise; active = false; finish.resolve(); await outcome;
  assert.equal(current, expected); assert.deepEqual(writes, [next, expected]);
});

test('sign-out queued during replacement remains the last persisted operation and cannot resurrect a session', async () => {
  const expected = session(); const next = { ...expected, token: 'new-token' };
  const started = deferred(); const finish = deferred(); let active = true; let current: Session | null = expected;
  const writes: (Session | null)[] = [];
  const writer = createSessionWriter({ save: async value => { writes.push(value); if (value.token === next.token) { started.resolve(); await finish.promise; } }, forget: async () => { writes.push(null); } });
  const outcome = assert.rejects(writer.replace(expected, next, () => current, () => active, () => assert.fail('A signed-out form cannot adopt the return')), /onesa_reauthentication_cancelled/);
  await started.promise; active = false;
  const logout = writer.forget().then(() => { current = null; });
  finish.resolve(); await Promise.all([outcome, logout]);
  assert.equal(current, null); assert.deepEqual(writes, [next, expected, null]);
});

test('a queued language save reads the replaced token rather than overwriting it with the old session', async () => {
  const expected = session(); const next = { ...expected, token: 'new-token' };
  const started = deferred(); const finish = deferred(); let current: Session | null = expected;
  const writes: Session[] = [];
  const writer = createSessionWriter({ save: async value => { writes.push(value); if (writes.length === 1) { started.resolve(); await finish.promise; } }, forget: async () => undefined });
  const replacement = writer.replace(expected, next, () => current, () => true, value => { current = { ...value, language: 'nd' }; });
  await started.promise; current = { ...expected, language: 'nd' };
  const language = writer.saveCurrent(() => current);
  finish.resolve(); await Promise.all([replacement, language]);
  assert.deepEqual(writes.at(-1), { ...next, language: 'nd' });
  assert.equal(current?.userId, expected.userId); assert.equal(current?.origin, expected.origin);
});

test('lost commissioning response retains exact intent through fresh-MFA refusal and explicit reconciliation', async () => {
  const original = intent(); let saved: CommissioningIntent | null = null; const sent: CommissioningIntent[] = [];
  const persist = async (value: CommissioningIntent) => { saved = structuredClone(value); };
  const clear = async () => { saved = null; };
  const failure = new ApiError(0, 'network_error');
  await assert.rejects(submitCommissioning({ retained: null, proposed: () => original, persist, clear, cleanupError: error => assert.fail(String(error)),
    send: async value => { sent.push(structuredClone(value)); throw failure; } }), error => error === failure);
  assert.deepEqual(saved, original);
  await assert.rejects(submitCommissioning({ retained: saved, proposed: () => assert.fail('An uncertain intent cannot be rebuilt from edited fields'), persist, clear, cleanupError: error => assert.fail(String(error)),
    send: async value => { sent.push(structuredClone(value)); throw new ApiError(403, 'fresh_mfa_required'); } }), /fresh_mfa_required/);
  assert.deepEqual(saved, original, 'A later MFA refusal does not settle the first request');
  const result = await submitCommissioning({ retained: saved, proposed: () => intent(), persist, clear, cleanupError: error => assert.fail(String(error)),
    send: async value => { sent.push(structuredClone(value)); return { id: value.id, replayed: true }; } });
  assert.equal(result.id, original.id); assert.deepEqual(sent, [original, original, original]); assert.equal(saved, null);
});

test('asset refresh cannot move entered checks to a new version without settlement and a new explicit review', () => {
  const review = createCommissioningReview(4);
  review.review(5); assert.equal(review.version, 4, 'Even opening review cannot rebase the original form silently');
  review.review(6); assert.equal(review.version, 4, 'Background props or repeated review keep the version that was entered');
  review.settle(); assert.equal(review.version, 4, 'Settlement itself cannot silently rebase or send a new request');
  review.review(6); assert.equal(review.version, 6);
  review.review(7); assert.equal(review.version, 6, 'A refresh after Review cannot change the eventual Confirm payload');
  review.settle(); review.review(7); assert.equal(review.version, 7);
});

test('a first definitive refusal permits editing; failed persistence or invalid receipts cannot discard uncertainty', async () => {
  const original = intent(); let saved: CommissioningIntent | null = null; let sends = 0;
  const persist = async (value: CommissioningIntent) => { saved = value; }; const clear = async () => { saved = null; };
  await assert.rejects(submitCommissioning({ retained: null, proposed: () => original, persist, clear, cleanupError: error => assert.fail(String(error)),
    send: async () => { sends++; throw new ApiError(403, 'fresh_mfa_required'); } }), /fresh_mfa_required/);
  assert.equal(saved, null);
  await assert.rejects(submitCommissioning({ retained: null, proposed: () => original, persist: async () => { throw new Error('storage-failed'); }, clear, cleanupError: error => assert.fail(String(error)),
    send: async () => { sends++; return { id: original.id }; } }), /storage-failed/);
  assert.equal(sends, 1);
  await assert.rejects(submitCommissioning({ retained: null, proposed: () => original, persist, clear, cleanupError: error => assert.fail(String(error)),
    send: async () => ({ id: randomUUID() }) }), /invalid_response/);
  assert.deepEqual(saved, original);
  const cleanupErrors: unknown[] = [];
  assert.equal((await submitCommissioning({ retained: saved, proposed: () => assert.fail('Keep the original'), persist,
    send: async value => ({ id: value.id }), clear: async () => { throw new Error('cleanup-failed'); }, cleanupError: error => { cleanupErrors.push(error); } })).id, original.id);
  assert.equal(cleanupErrors.length, 1); assert.deepEqual(saved, original);
});

test('an exact retry version conflict settles the unknown request and permits a separately reviewed new intent', async () => {
  const original = intent(); let saved: CommissioningIntent | null = original; let sends = 0; const reviewResets: boolean[] = [];
  const persist = async (value: CommissioningIntent) => { saved = value; }; const clear = async (newReview: boolean) => { saved = null; reviewResets.push(newReview); };
  for (const error of [new ApiError(403, 'fresh_mfa_required'), new ApiError(409, 'idempotency_conflict'), new ApiError(503, 'request_failed')]) {
    await assert.rejects(submitCommissioning({ retained: saved, proposed: () => assert.fail('No new review yet'), persist, clear, cleanupError: error => assert.fail(String(error)),
      send: async value => { sends++; assert.deepEqual(value, original); throw error; } }), value => value === error);
    assert.deepEqual(saved, original);
  }
  await assert.rejects(submitCommissioning({ retained: saved, proposed: () => assert.fail('Reconcile the original first'), persist, clear, cleanupError: error => assert.fail(String(error)),
    send: async value => { sends++; assert.deepEqual(value, original); throw new ApiError(409, 'version_conflict'); } }), /version_conflict/);
  assert.equal(saved, null); assert.equal(sends, 4, 'Settlement must not submit a replacement automatically');
  assert.deepEqual(reviewResets, [true]);
  const reviewed = { ...original, id: randomUUID(), version: original.version + 1, evidence: 'Separately reviewed changed hardware evidence.' };
  const result = await submitCommissioning({ retained: saved, proposed: () => reviewed, persist, clear, cleanupError: error => assert.fail(String(error)),
    send: async value => { sends++; assert.deepEqual(value, reviewed); return { id: value.id }; } });
  assert.equal(result.id, reviewed.id); assert.notEqual(result.id, original.id); assert.equal(sends, 5);
  assert.deepEqual(reviewResets, [true, false]);
});

test('only permanently invalid required checks settle an older incomplete request; changing hardware remains unknown', async () => {
  const valid = intent(); const invalid = { ...valid, checks: { ...valid.checks, identityVerified: false } };
  let saved: CommissioningIntent | null = null; const resets: boolean[] = [];
  const persist = async (value: CommissioningIntent) => { saved = value; };
  const clear = async (newReview: boolean) => { resets.push(newReview); saved = null; };
  for (const error of [new ApiError(409, 'commissioning_incomplete'), new ApiError(409, 'fresh_hardware_feedback_required')]) {
    await assert.rejects(submitCommissioning({ retained: valid, proposed: () => assert.fail('Retain the original'), persist, clear, cleanupError: error => assert.fail(String(error)),
      send: async () => { throw error; } }), value => value === error);
    assert.deepEqual(saved, valid); assert.deepEqual(resets, []);
  }
  await assert.rejects(submitCommissioning({ retained: invalid, proposed: () => assert.fail('Retain the original'), persist, clear, cleanupError: error => assert.fail(String(error)),
    send: async () => { throw new ApiError(409, 'commissioning_incomplete'); } }), /commissioning_incomplete/);
  assert.equal(saved, null); assert.deepEqual(resets, [true]);
});

test('commissioning recovery survives SQLite reopen, excludes credentials, resists stale cleanup and clears on role revocation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-commissioning-')); const file = join(directory, 'owner.db');
  const farmId = randomUUID(); const key = `farm:${farmId}:commissioning:${randomUUID()}`;
  const first: PendingCommissioning = { attemptId: randomUUID(), intent: intent() };
  let repository = new LocalRepository(new TestDatabase(file)); await repository.initialize();
  try {
    await repository.setPreference(key, first); await repository.close(); repository = new LocalRepository(new TestDatabase(file)); await repository.initialize();
    const recovered = readPendingCommissioning(await repository.preference(key)); assert.deepEqual(recovered, first);
    assert.deepEqual(commissioningValues(recovered!.intent), { mode: first.intent.mode, evidence: first.intent.evidence, ...first.intent.checks });
    for (const extra of ['password', 'token', 'confirmed']) assert.throws(() => readPendingCommissioning({ ...first, intent: { ...first.intent, [extra]: 'forbidden' } }), /invalid_response/);
    assert.throws(() => readPendingCommissioning({ ...first, intent: { ...first.intent, checks: {} } }), /invalid_response/);
    const later = { ...first, attemptId: randomUUID() }; await repository.setPreference(key, later);
    await repository.removePreferenceIf(key, first); assert.deepEqual(await repository.preference(key), later);
    await repository.removePreferenceIf(key, later); assert.equal(await repository.preference(key), null);
    await repository.setPreference(key, first); await repository.revokeFarm(farmId); assert.equal(await repository.preference(key), null);
    assert.deepEqual(await repository.mutations(farmId), [], 'A review record is never an offline commissioning command');
  } finally { await repository.close(); await rm(directory, { recursive: true, force: true }); }
});
