import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assertReauthenticatedAccount, consumeOnesaTransaction, managedReauthenticationParameters, onesaTransactionKey} from '../src/lib/browser-transaction.ts';
import {allowCommissioningReview, buildCommissioningDraft, clearCommissioningDraft, commissioningDraft, commissioningMethod, commissioningReview, definiteCommissioningRejection, saveCommissioningDraft} from '../src/lib/commissioning.ts';
import {accountingDataAfterRoleChange} from '../src/lib/accounting-intent.ts';
import {Vault} from '../src/lib/vault.ts';
import {emptyFarmData} from '../src/types.ts';
import {finishOnesa} from '../src/lib/onesa.ts';

test('managed verification requires an explicit same-account/API binding and the supported provider MFA request', () => {
  const origin = 'https://farmer.example.test', userId = crypto.randomUUID();
  const binding = {userId, origin};
  assert.deepEqual(managedReauthenticationParameters(binding, origin), {
    acr_values: 'http://schemas.openid.net/pape/policies/2007/06/multi-factor', prompt: 'login', max_age: '0',
  });
  assert.throws(() => managedReauthenticationParameters(binding, 'https://other.example.test'), /unauthorized/);
  assert.throws(() => managedReauthenticationParameters({...binding, userId: 'email@example.test'}, origin), /unauthorized/);
  assert.doesNotThrow(() => assertReauthenticatedAccount(binding, userId, origin));
  assert.doesNotThrow(() => assertReauthenticatedAccount(undefined, crypto.randomUUID(), origin), 'ordinary sign-in remains a separate account choice');
  assert.throws(() => assertReauthenticatedAccount(binding, crypto.randomUUID(), origin), /onesa_account_mismatch/);
  assert.throws(() => assertReauthenticatedAccount(binding, userId, 'https://other.example.test'), /onesa_account_mismatch/);
  for (const value of [undefined, null, true, 'onesa', '!', 'fresh_mfa']) assert.throws(() => commissioningMethod(value));
  for (const value of ['password', 'managed_mfa']) assert.equal(commissioningMethod(value), value);
});

test('the verification binding survives only its single owned browser callback', () => {
  const origin = 'https://farmer.example.test';
  const saved = {state:'a'.repeat(43), verifier:'v'.repeat(43), issuer:'https://auth.onesa.eu/', language:'sn',
    returnTo:'/?page=equipment', expires:2000, reauthentication:{userId:crypto.randomUUID(), origin}};
  const values = new Map([[onesaTransactionKey, JSON.stringify(saved)]]);
  const storage = {getItem:key=>values.get(key), removeItem:key=>values.delete(key)};
  const callback = new URL(origin+'/auth/onesa/callback?'+new URLSearchParams({state:saved.state, code:'fixture', iss:saved.issuer}));
  const unrelated = new URL(callback); unrelated.searchParams.set('state', 'b'.repeat(43));
  assert.throws(() => consumeOnesaTransaction(storage, unrelated, origin, 1000), /unauthorized/);
  assert.ok(values.has(onesaTransactionKey));
  assert.deepEqual(consumeOnesaTransaction(storage, callback, origin, 1000), saved);
  assert.throws(() => consumeOnesaTransaction(storage, callback, origin, 1000), /unauthorized/);
  values.set(onesaTransactionKey, JSON.stringify({...saved, reauthentication:{origin,userId:null}}));
  assert.throws(() => consumeOnesaTransaction(storage, callback, origin, 1000), /unauthorized/);
  assert.equal(values.has(onesaTransactionKey), false);
});

test('a changed API origin is rejected before the one-time code or verifier is sent', async () => {
  const previous = {fetch:globalThis.fetch, location:globalThis.location, sessionStorage:globalThis.sessionStorage};
  let requests = 0;
  const origin = 'https://farmer.example.test';
  const saved = {state:'a'.repeat(43),verifier:'v'.repeat(43),issuer:'https://auth.onesa.eu/',language:'sn',
    returnTo:'/?page=equipment',expires:Date.now()+300000,reauthentication:{userId:crypto.randomUUID(),origin:'https://old-api.example.test'}};
  const values = new Map([[onesaTransactionKey,JSON.stringify(saved)]]);
  try {
    globalThis.location = {origin};
    globalThis.sessionStorage = {getItem:key=>values.get(key),removeItem:key=>values.delete(key)};
    globalThis.fetch = async () => {requests++; throw new Error('credentials must not be sent');};
    const callback = new URL(origin+'/auth/onesa/callback?'+new URLSearchParams({state:saved.state,code:'one-time-code',iss:saved.issuer}));
    await assert.rejects(finishOnesa(callback), /onesa_account_mismatch/);
    assert.equal(requests,0);
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.location === undefined) delete globalThis.location; else globalThis.location = previous.location;
    if (previous.sessionStorage === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = previous.sessionStorage;
  }
});

test('commissioning review survives encrypted reauthentication without password, confirmation, replay or role leakage', async () => {
  const values = new Map();
  const storage = {async get(key) {return structuredClone(values.get(key));}, async set(key, value) {values.set(key, structuredClone(value));}, async remove(key) {values.delete(key);}};
  const farm = {id:crypto.randomUUID(), name:'Fixture', timezone:'Africa/Harare', role:'owner'};
  const assetId = crypto.randomUUID(), userId = crypto.randomUUID();
  const snapshot = {version:1, identity:{userId, username:'owner', token:'fixture', language:'sn', expiresAt:'2099-01-01T00:00:00Z'}, language:'sn',
    farms:[farm], currentFarmId:farm.id, data:{[farm.id]:emptyFarmData()}, outbox:[]};
  let vault = await Vault.unlock('https://farmer.example.test', 'owner', 'fixture-vault-key', snapshot, storage);
  const form = new FormData(); form.set('mode', 'read_only'); form.set('identityVerified', 'on');
  form.set('evidence', 'PRIVATE-COMMISSIONING-REVIEW-CANARY'); form.set('password','NEVER-PERSIST-PASSWORD'); form.set('confirmed','on');
  const draft = buildCommissioningDraft(form, crypto.randomUUID(), 3);
  for (const version of [undefined, NaN, 0, -1, 1.5]) assert.throws(() => buildCommissioningDraft(form, crypto.randomUUID(), version), /invalid_input/);
  assert.equal('password' in draft, false); assert.equal('confirmed' in draft, false);
  await saveCommissioningDraft(vault, farm, assetId, draft);
  assert.deepEqual(vault.snapshot().outbox, []);
  const ciphertext = Buffer.from(values.get('https://farmer.example.test|owner').bytes);
  for (const canary of ['PRIVATE-COMMISSIONING-REVIEW-CANARY','NEVER-PERSIST-PASSWORD']) assert.equal(ciphertext.includes(Buffer.from(canary)), false);
  vault = await Vault.unlock('https://farmer.example.test', 'owner', 'fixture-vault-key', {...snapshot, identity:{...snapshot.identity, token:'fresh-same-owner'}}, storage);
  assert.deepEqual(commissioningDraft(vault.snapshot().data[farm.id], assetId), draft);
  assert.deepEqual(vault.snapshot().outbox, []);
  await saveCommissioningDraft(vault, farm, assetId, draft, true);
  await assert.rejects(saveCommissioningDraft(vault, farm, assetId, {...draft,evidence:'Edited after a lost response'}), /commissioning_pending_review/);
  await assert.rejects(saveCommissioningDraft(vault, farm, assetId, {...draft,id:crypto.randomUUID()},true), /commissioning_pending_review/);
  await saveCommissioningDraft(vault, farm, assetId, draft);
  vault = await Vault.unlock('https://farmer.example.test', 'owner', 'fixture-vault-key', undefined, storage);
  assert.deepEqual(commissioningReview(vault.snapshot().data[farm.id], assetId), {payload:draft,submitted:true}, 'verification and encrypted restart keep the original unresolved payload');
  await allowCommissioningReview(vault, farm.id, assetId, crypto.randomUUID());
  assert.equal(commissioningReview(vault.snapshot().data[farm.id], assetId).submitted,true);
  await clearCommissioningDraft(vault, farm.id, assetId, crypto.randomUUID());
  assert.equal(commissioningDraft(vault.snapshot().data[farm.id], assetId).id, draft.id);
  const downgraded = accountingDataAfterRoleChange(vault.snapshot().data[farm.id], 'owner', 'manager');
  assert.equal(commissioningDraft(downgraded, assetId), undefined, 'even another financial role cannot retain owner commissioning evidence');
  await clearCommissioningDraft(vault, farm.id, assetId, draft.id);
  assert.equal(commissioningDraft(vault.snapshot().data[farm.id], assetId), undefined);
  await vault.mutate(next => {next.farms[0].role = 'manager';});
  await assert.rejects(saveCommissioningDraft(vault, farm, assetId, draft), /forbidden/);
});

test('only a monotonic version conflict or immutable false required check can settle an earlier uncertain commissioning request', () => {
  const error = (status,code) => Object.assign(new Error(code),{status});
  assert.equal(definiteCommissioningRejection(error(403,'fresh_mfa_required'),false),true);
  assert.equal(definiteCommissioningRejection(error(403,'fresh_mfa_required'),true),false);
  assert.equal(definiteCommissioningRejection(error(401,'unauthorized'),true),false);
  for (const status of [0,429,500,502,503]) assert.equal(definiteCommissioningRejection(error(status,'network_error'),false),false);
  assert.equal(definiteCommissioningRejection(error(409,'version_conflict'),true),true);
  for (const [status,code] of [[400,'feedback_required'],[409,'capability_unavailable'],[422,'invalid_input'],[404,'not_found']]) {
    assert.equal(definiteCommissioningRejection(error(status,code),true),false);
    assert.equal(definiteCommissioningRejection(error(status,code),false),true);
  }
  assert.equal(definiteCommissioningRejection(error(409,'idempotency_conflict'),true),false);
  assert.equal(definiteCommissioningRejection(error(503,'retry_transaction'),true),false);
  const draft = {id:crypto.randomUUID(),version:4,mode:'read_only',evidence:'Reviewed fixture evidence',
    checks:{identityVerified:true,mappingVerified:true,feedbackVerified:true,localInterlocksVerified:false,manualOverrideVerified:false,networkLossVerified:false}};
  assert.equal(definiteCommissioningRejection(error(409,'commissioning_incomplete'),true),false,'a missing payload cannot prove permanent rejection');
  assert.equal(definiteCommissioningRejection(error(409,'commissioning_incomplete'),true,draft),false,'read-only does not require the control-only checks');
  assert.equal(definiteCommissioningRejection(error(409,'commissioning_incomplete'),true,{...draft,mode:'control'}),true);
  assert.equal(definiteCommissioningRejection(error(409,'commissioning_incomplete'),true,{...draft,checks:{...draft.checks,feedbackVerified:false}}),true);
  const allTrue = {...draft,mode:'control',checks:Object.fromEntries(Object.keys(draft.checks).map(key=>[key,true]))};
  assert.equal(definiteCommissioningRejection(error(409,'commissioning_incomplete'),true,allTrue),false,'mutable missing command capability does not settle an earlier request');
});
