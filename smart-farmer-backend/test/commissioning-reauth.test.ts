import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import pg from 'pg';
import {buildApp} from '../src/app.js';
import {sha256} from '../src/security.js';

type ClaimInput = {subject?: string; mfaTime?: number; issuedAgo?: number};
type Actor = {userId: string; token: string; headers: {authorization: string}};
type Asset = {id: string; farmId: string};
const now = () => Math.floor(Date.now() / 1000);

async function fixture(t: TestContext, mode: 'managed' | 'portal' = 'managed') {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test') &&
    ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname),
  'Commissioning tests require an explicit local isolated *_test database');
  const schema = 'commission_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({connectionString: url});
  await admin.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({connectionString: url, options: '-c search_path=' + schema});
  for (const file of (await readdir(new URL('../migrations/', import.meta.url))).filter(f => f.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  t.after(async () => {await db.end(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();});

  const {privateKey, publicKey} = await generateKeyPair('RS256', {extractable: true});
  const jwk = {...await exportJWK(publicKey), kid: 'commission-fixture', alg: 'RS256', use: 'sig'};
  const clientId = 'commission-web', nativeId = 'commission-native';
  const secret = 'synthetic-commissioning-confidential-client-secret';
  const origin = 'http://127.0.0.1:5173', audience = 'https://farmer.example.test/api';
  const verifier = 'v'.repeat(43), nonce = 'n'.repeat(43);
  const codes = new Map<string, ClaimInput>();
  const grants = new Map<string, string>();
  let issuer = '', client = 0;
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {res.writeHead(status, {'content-type': 'application/json'}); res.end(JSON.stringify(body));};
    if (req.headers.authorization !== 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64')) return send(401, {});
    let body = ''; for await (const part of req) body += part;
    if (mode === 'portal' && req.url === '/api/v1/identity/session') {
      const subject = grants.get(JSON.parse(body).token);
      return send(200, {active: Boolean(subject), iss: issuer, aud: clientId, sub: subject,
        email_verified: true, auth_time: now() - 1, exp: now() + 180, amr: ['pwd'],
        onesa_roles: [], onesa_applications: ['farmer'], onesa_product_roles: {farmer: 'user'}});
    }
    if (req.url !== (mode === 'managed' ? '/oauth/token' : '/api/v1/identity/token')) return send(404, {});
    const form = new URLSearchParams(body), code = form.get('code') ?? '';
    const input = codes.get(code); codes.delete(code);
    if (!input || form.get('code_verifier') !== verifier || form.get('redirect_uri') !== origin + '/auth/onesa/callback') return send(400, {});
    const subject = input.subject ?? randomUUID();
    if (mode === 'portal') {
      const grant = randomUUID(); grants.set(grant, subject);
      return send(200, {token_type: 'Bearer', access_token: grant});
    }
    const issuedAt = now() - (input.issuedAgo ?? 0), providerSubject = 'oidc|' + subject;
    const sign = (claims: Record<string, unknown>, target: string) => new SignJWT(claims)
      .setProtectedHeader({alg: 'RS256', kid: jwk.kid}).setIssuer(issuer).setAudience(target)
      .setSubject(providerSubject).setIssuedAt(issuedAt).setExpirationTime(issuedAt + 180).sign(privateKey);
    const access = await sign({'https://onesa.eu/claims/user_id': subject,
      'https://onesa.eu/claims/products': ['farmer'], 'https://onesa.eu/claims/roles': ['user'],
      'https://onesa.eu/claims/mfa_time': input.mfaTime, azp: clientId}, audience);
    return send(200, {token_type: 'Bearer', access_token: access, id_token: await sign({nonce}, clientId)});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  issuer = mode === 'managed' ? base + '/' : base + '/api/v1/identity';
  const env = {NODE_ENV: 'test', LOG_LEVEL: 'silent', ONESA_IDENTITY_ENABLED: 'true', ONESA_IDENTITY_MODE: mode,
    ONESA_IDENTITY_ISSUER: issuer, ONESA_IDENTITY_ACCOUNT_ISSUER: base + '/api/v1/identity',
    ONESA_IDENTITY_CLIENT_ID: clientId, ONESA_IDENTITY_NATIVE_CLIENT_ID: nativeId,
    ONESA_IDENTITY_CLIENT_SECRET: secret, ONESA_IDENTITY_AUDIENCE: audience,
    ONESA_IDENTITY_JWKS: JSON.stringify({keys: [jwk]}), ONESA_IDENTITY_JWKS_EXPIRES_AT: String(now() + 3600)};
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {for (const [key, value] of Object.entries(before)) {if (value === undefined) delete process.env[key]; else process.env[key] = value;}});
  const app = buildApp(db, origin); t.after(() => app.close());
  const request = (actor: Actor, method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown) =>
    app.inject({method, url: path, headers: actor.headers, ...(payload === undefined ? {} : {payload})});
  async function signin(input: ClaimInput = {}): Promise<Actor> {
    const code = randomUUID(); codes.set(code, input);
    const result = await app.inject({method: 'POST', url: '/v1/onesa/sessions', remoteAddress: '127.0.0.' + (++client),
      payload: {code, verifier, language: 'sn', ...(mode === 'managed' ? {nonce} : {})}});
    assert.equal(result.statusCode, 200, 'Synthetic signed identity exchange must succeed before commissioning');
    return {...result.json(), headers: {authorization: 'Bearer ' + result.json().token}};
  }
  async function local(): Promise<Actor & {password: string}> {
    const username = 'commission_' + randomUUID().slice(0, 8), password = 'Synthetic-commission-password!';
    const registered = await app.inject({method: 'POST', url: '/v1/register', payload: {username, password, farmName: 'Synthetic local farm', language: 'sn'}});
    assert.equal(registered.statusCode, 201);
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {username, password}});
    assert.equal(session.statusCode, 200);
    return {...session.json(), password, headers: {authorization: 'Bearer ' + session.json().token}};
  }
  async function asset(actor: Actor): Promise<Asset> {
    const farmId = randomUUID(), id = randomUUID();
    await db.query("INSERT INTO farms(id,name,timezone) VALUES($1,'Synthetic commissioning farm','Africa/Harare')", [farmId]);
    await db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'owner')", [farmId, actor.userId]);
    // Synthetic, explicitly supplied fixture feedback; no real equipment is contacted or commissioned.
    await db.query(`INSERT INTO assets(id,farm_id,name,category,model,protocol,integration_state,created_by,configuration_hash,last_real_feedback_at,capabilities)
      VALUES($1,$2,'Synthetic sensor','sensor','Fixture model','http','connected-awaiting-verification',$3,$4,now(),$5)`,
    [id, farmId, actor.userId, 'a'.repeat(64), JSON.stringify({telemetry: ['reading'], commands: ['start', 'stop']})]);
    return {id, farmId};
  }
  const body = () => ({id: randomUUID(), version: 1, mode: 'read_only', confirmed: true,
    checks: {identityVerified: true, mappingVerified: true, localInterlocksVerified: true,
      manualOverrideVerified: true, networkLossVerified: true, feedbackVerified: true},
    evidence: 'Synthetic fixture only; no real farm equipment was commissioned.'});
  const path = (a: Asset) => `/v1/farms/${a.farmId}/assets/${a.id}/commissioning`;
  const effects = async (a: Asset) => (await db.query(`SELECT a.integration_state,a.version,
    (SELECT count(*)::int FROM asset_commissioning c WHERE c.asset_id=a.id) AS commissions,
    (SELECT count(*)::int FROM audit_events e WHERE e.entity_id=a.id AND e.action='commissioned') AS audits
    FROM assets a WHERE a.id=$1`, [a.id])).rows[0];
  const untouched = async (a: Asset) => assert.deepEqual(await effects(a),
    {integration_state: 'connected-awaiting-verification', version: 1, commissions: 0, audits: 0});
  return {app, db, request, signin, local, asset, body, path, effects, untouched};
}

test('fresh managed owner can commission read-only without a local password and replay exactly once', async t => {
  const f = await fixture(t), actor = await f.signin({mfaTime: now()}), asset = await f.asset(actor), body = f.body();
  assert.equal((await f.db.query('SELECT password_hash FROM users WHERE id=$1', [actor.userId])).rows[0].password_hash, '!');
  const response = await f.request(actor, 'POST', f.path(asset), {...body, password: 'not-a-local-password'});
  assert.equal(response.statusCode, 200, 'Fresh signed managed MFA must replace the impossible local-password challenge');
  assert.equal(response.json().integration_state, 'verified-read-only');
  const replay = await f.request(actor, 'POST', f.path(asset), body);
  assert.equal(replay.statusCode, 200); assert.equal(replay.json().replayed, true);
  assert.deepEqual(await f.effects(asset), {integration_state: 'verified-read-only', version: 2, commissions: 1, audits: 1});
  const withoutPassword = await f.asset(actor);
  assert.equal((await f.request(actor, 'POST', f.path(withoutPassword), f.body())).statusCode, 200);
  for (const method of ['GET', 'PATCH'] as const) {
    const me = await f.request(actor, method, '/v1/me', method === 'PATCH' ? {language: 'nd'} : undefined);
    assert.equal(me.statusCode, 200); assert.equal(me.json().commissioningReauthentication, 'managed_mfa');
  }
});

test('managed commissioning rejects missing, stale, future and token-postdated MFA without effects', async t => {
  const f = await fixture(t);
  for (const proof of [{}, {mfaTime: now() - 301}, {mfaTime: now() + 30}, {mfaTime: now(), issuedAgo: 10}]) {
    const actor = await f.signin(proof), asset = await f.asset(actor);
    const response = await f.request(actor, 'POST', f.path(asset), {...f.body(), password: 'any-password-cannot-bypass-MFA'});
    assert.equal(response.statusCode, 403); assert.equal(response.json().error, 'fresh_mfa_required');
    await f.untouched(asset);
  }
});

test('fresh managed MFA never supplies farm ownership, cross-farm access or a revoked session', async t => {
  const f = await fixture(t), owner = await f.signin({mfaTime: now()}), asset = await f.asset(owner);
  for (const role of ['manager', 'worker', 'adviser', 'viewer']) {
    const actor = await f.signin({mfaTime: now()});
    await f.db.query('INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,$3)', [asset.farmId, actor.userId, role]);
    assert.equal((await f.request(actor, 'POST', f.path(asset), f.body())).statusCode, 404);
  }
  const other = await f.signin({mfaTime: now()}), otherAsset = await f.asset(other);
  assert.equal((await f.request(other, 'POST', f.path(asset), f.body())).statusCode, 404);
  assert.equal((await f.request(other, 'POST', f.path({...asset, farmId: otherAsset.farmId}), f.body())).statusCode, 404);
  await f.db.query('DELETE FROM sessions WHERE token_hash=$1', [sha256(owner.token)]);
  assert.equal((await f.request(owner, 'POST', f.path(asset), f.body())).statusCode, 401);
  await f.untouched(asset);
});

test('managed commissioning retains hardware feedback, mapping, control interlocks and explicit confirmation', async t => {
  const f = await fixture(t), actor = await f.signin({mfaTime: now()}), asset = await f.asset(actor);
  await f.db.query("UPDATE assets SET last_real_feedback_at=now()-interval '1 hour' WHERE id=$1", [asset.id]);
  let response = await f.request(actor, 'POST', f.path(asset), f.body());
  assert.equal(response.statusCode, 409); assert.equal(response.json().error, 'fresh_hardware_feedback_required');
  await f.db.query('UPDATE assets SET last_real_feedback_at=now() WHERE id=$1', [asset.id]);
  const incomplete = f.body(); incomplete.checks.mappingVerified = false;
  response = await f.request(actor, 'POST', f.path(asset), incomplete);
  assert.equal(response.statusCode, 409); assert.equal(response.json().error, 'commissioning_incomplete');
  const control = {...f.body(), mode: 'control'}; control.checks.networkLossVerified = false;
  response = await f.request(actor, 'POST', f.path(asset), control);
  assert.equal(response.statusCode, 409); assert.equal(response.json().error, 'commissioning_incomplete');
  await f.db.query("UPDATE assets SET capabilities='{}'::jsonb || jsonb_build_object('commands','[]'::jsonb) WHERE id=$1", [asset.id]);
  response = await f.request(actor, 'POST', f.path(asset), {...f.body(), mode: 'control'});
  assert.equal(response.statusCode, 409); assert.equal(response.json().error, 'commissioning_incomplete');
  response = await f.request(actor, 'POST', f.path(asset), {...f.body(), confirmed: false});
  assert.equal(response.statusCode, 400); await f.untouched(asset);
});

test('local sessions keep their password challenge even beside a configured managed authority', async t => {
  const f = await fixture(t), actor = await f.local(), asset = await f.asset(actor);
  for (const method of ['GET', 'PATCH'] as const) {
    const me = await f.request(actor, method, '/v1/me', method === 'PATCH' ? {language: 'nd'} : undefined);
    assert.equal(me.statusCode, 200); assert.equal(me.json().commissioningReauthentication, 'password');
  }
  for (const password of [undefined, 'incorrect-password']) {
    const response = await f.request(actor, 'POST', f.path(asset), {...f.body(), ...(password === undefined ? {} : {password})});
    assert.equal(response.statusCode, 403); assert.equal(response.json().error, 'reauthentication_required');
    await f.untouched(asset);
  }
  const forged = await f.request(actor, 'POST', f.path(asset), {...f.body(), commissioningReauthentication: 'managed_mfa'});
  assert.equal(forged.statusCode, 400); await f.untouched(asset);
  assert.equal((await f.request(actor, 'POST', f.path(asset), {...f.body(), password: actor.password})).statusCode, 200);
});

test('legacy Portal subjects are never mistaken for managed MFA and retain password verification', async t => {
  const f = await fixture(t, 'portal'), actor = await f.signin(), asset = await f.asset(actor);
  const me = await f.request(actor, 'GET', '/v1/me');
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().commissioningReauthentication, 'password');
  assert.equal((await f.db.query('SELECT password_hash FROM users WHERE id=$1', [actor.userId])).rows[0].password_hash, '!');
  for (const password of [undefined, 'anything']) {
    const denied = await f.request(actor, 'POST', f.path(asset), {...f.body(), ...(password === undefined ? {} : {password})});
    assert.equal(denied.statusCode, 403); assert.equal(denied.json().error, 'reauthentication_required');
    await f.untouched(asset);
  }
});

test('commissioning waits for concurrent owner demotion and refuses after the demotion commits', async t => {
  const f = await fixture(t), actor = await f.signin({mfaTime: now()}), asset = await f.asset(actor);
  const otherOwner = await f.signin({mfaTime: now()});
  await f.db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'owner')", [asset.farmId, otherOwner.userId]);
  const revoker = await f.db.connect();
  let pending: ReturnType<typeof f.request> | undefined;
  try {
    await revoker.query('BEGIN');
    const pid = (await revoker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await revoker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE', [asset.farmId]);
    await revoker.query("UPDATE memberships SET role='manager' WHERE farm_id=$1 AND user_id=$2", [asset.farmId, actor.userId]);
    let settled = false;
    pending = f.request(actor, 'POST', f.path(asset), f.body()).then(result => {settled = true; return result;});
    let blocked = false;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !settled) {
      blocked = (await f.db.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT id FROM farms WHERE id=%FOR NO KEY UPDATE') AS blocked", [pid])).rows[0].blocked;
      if (blocked) break;
      await delay(10);
    }
    assert.equal(blocked, true, 'Commissioning must serialize behind the exact farm lock held by owner demotion');
    await revoker.query('COMMIT');
    const response = await pending;
    assert.equal(response.statusCode, 404); await f.untouched(asset);
  } finally {
    await revoker.query('ROLLBACK'); revoker.release();
    if (pending) await pending;
  }
});
