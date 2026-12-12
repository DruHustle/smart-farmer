import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import Fastify from 'fastify';
import {installJoinEvidence} from '../../scripts/device-fixture/join-evidence.mjs';
import {createDeviceNetworkEvidence, deviceNetworkStage, portalAccountReceipt, portalAccountStage} from '../../scripts/device-fixture/network-evidence.mjs';

test('device network diagnostics preserve responses and reveal only finite phases, statuses and durations', () => {
  const secret = 'private-credential-or-request-body';
  const farm = '12345678-1234-4234-8234-123456789abc';
  assert.equal(deviceNetworkStage('GET', '/v1/onesa/config', false), 'config');
  assert.equal(deviceNetworkStage('GET', `/v1/farms/${farm}/forum/discussions`, false), 'forum-feed');
  // Both hops of the sign-in exchange: the app's code post to Farmer and
  // Farmer's server calls to the issuer through the Portal proxy.
  assert.equal(deviceNetworkStage('POST', '/v1/onesa/sessions', false), 'session');
  assert.equal(deviceNetworkStage('POST', '/api/v1/identity/token', true), 'token');
  assert.equal(deviceNetworkStage('POST', '/api/v1/identity/session', true), 'identity-session');
  for (const [method, path, portal] of [
    ['POST', '/v1/onesa/config', false], ['GET', '/v1/onesa/config', true],
    ['GET', `/v1/farms/${farm}/forum/discussions/${secret}`, false],
    ['GET', '/v1/onesa/config?private=' + secret, false], ['GET', '/unrelated', false],
    ['GET', '/v1/onesa/sessions', false], ['POST', '/v1/onesa/sessions', true],
    ['POST', '/v1/onesa/sessions/' + secret, false],
    ['GET', '/api/v1/identity/token', true], ['POST', '/api/v1/identity/token', false],
    ['POST', '/api/v1/identity/session', false], ['POST', '/api/v1/identity/revoke', true],
    ['POST', '/api/v1/identity/token?code=' + secret, true],
  ] as const) assert.equal(deviceNetworkStage(method, path, portal), null);
  const receipts: string[] = [];
  let time = 10;
  const probe = createDeviceNetworkEvidence('farmer', (line: string) => receipts.push(line), () => time);
  const response = Object.assign(new EventEmitter(), {statusCode:200, body:secret});
  probe.request('config', response);
  time = 135.9;
  response.emit('finish'); response.emit('close');
  assert.deepEqual(receipts, ['ONESA_DEVICE_NETWORK config start 0 0', 'ONESA_DEVICE_NETWORK config finish 200 125']);
  assert.equal(response.statusCode, 200); assert.equal(response.body, secret);
  receipts.length = 0;
  const closed = Object.assign(new EventEmitter(), {statusCode:200});
  probe.request('forum-feed', closed); time += 20000; closed.emit('close'); closed.emit('finish');
  assert.deepEqual(receipts, ['ONESA_DEVICE_NETWORK forum-feed start 0 0', 'ONESA_DEVICE_NETWORK forum-feed close 0 20000']);
  // Farmer aborts its issuer call after 5 s; the proxy sees that as a close without a response.
  receipts.length = 0;
  const issuer = createDeviceNetworkEvidence('portal', (line: string) => receipts.push(line), () => time);
  const token = Object.assign(new EventEmitter(), {statusCode:200, body:secret});
  issuer.request('token', token); time += 5000; token.emit('close');
  const assertion = Object.assign(new EventEmitter(), {statusCode:200, body:secret});
  issuer.request('identity-session', assertion); time += 312; assertion.emit('finish');
  const exchange = Object.assign(new EventEmitter(), {statusCode:503, body:secret});
  probe.request('session', exchange); time += 74; exchange.emit('finish');
  assert.deepEqual(receipts, ['ONESA_DEVICE_NETWORK token start 0 0', 'ONESA_DEVICE_NETWORK token close 0 5000',
    'ONESA_DEVICE_NETWORK identity-session start 0 0', 'ONESA_DEVICE_NETWORK identity-session finish 200 312',
    'ONESA_DEVICE_NETWORK session start 0 0', 'ONESA_DEVICE_NETWORK session finish 503 74']);
  const unrelated = new EventEmitter();
  probe.request(secret, unrelated);
  assert.equal(unrelated.eventNames().length, 0);
  // Each TLS failure carries its handshake duration from TCP accept and the
  // wall-clock time; an unknown accept time reads as 0.
  const tlsProbe = createDeviceNetworkEvidence('portal', (line: string) => receipts.push(line), () => time, () => 1797047765000.7);
  const acceptedAt = time; time += 60012.9;
  for (const code of ['ERR_SSL_TLSV1_ALERT_UNKNOWN_CA', 'ECONNRESET', 'ETIMEDOUT', secret]) tlsProbe.tls({code, message:secret}, acceptedAt);
  tlsProbe.tls({code:'ECONNRESET', message:secret}, undefined);
  assert.deepEqual(receipts.slice(-5), ['ONESA_DEVICE_TLS portal certificate 60012 1797047765000',
    'ONESA_DEVICE_TLS portal reset 60012 1797047765000', 'ONESA_DEVICE_TLS portal timeout 60012 1797047765000',
    'ONESA_DEVICE_TLS portal handshake 60012 1797047765000', 'ONESA_DEVICE_TLS portal reset 0 1797047765000']);
  assert.equal(receipts.join('\n').includes(secret), false);
  assert.equal(receipts.join('\n').includes(farm), false);
});

test('device network observations have a fixed output budget and bounded numeric duration', () => {
  const receipts: string[] = [];
  let time = 0;
  const probe = createDeviceNetworkEvidence('portal', (line: string) => receipts.push(line), () => time);
  const response = Object.assign(new EventEmitter(), {statusCode:9999});
  probe.request('config', response); time = 9_000_000; response.emit('finish');
  assert.equal(receipts[1], 'ONESA_DEVICE_NETWORK config finish 0 3600000');
  for (let count = 0; count < 1000; count++) probe.tls({code:'ECONNRESET'});
  assert.equal(receipts.length, 128);
  assert.throws(() => createDeviceNetworkEvidence('private-owner'), /Invalid fixture owner/);
});

test('Portal account-load receipts expose only the stage and an error status or fixed category', () => {
  const secret = 'private-interaction-or-credential';
  assert.equal(portalAccountStage('GET', '/api/v1/account/config', true), 'config');
  assert.equal(portalAccountStage('GET', '/api/v1/account/interaction/abc_DEF-123', true), 'interaction');
  for (const [method, path, portal] of [
    ['POST', '/api/v1/account/config', true], ['GET', '/api/v1/account/config', false],
    ['GET', '/api/v1/account/interaction/abc/login', true], ['GET', '/api/v1/account/me', true],
    ['GET', '/api/v1/account/interaction/' + secret + '?x=1', true],
  ] as const) assert.equal(portalAccountStage(method, path, portal), null);
  assert.equal(portalAccountReceipt('config', 503), 'ONESA_DEVICE_ACCOUNT config 503');
  assert.equal(portalAccountReceipt('interaction', 404), 'ONESA_DEVICE_ACCOUNT interaction 404');
  assert.equal(portalAccountReceipt('config', 'upstream-error'), 'ONESA_DEVICE_ACCOUNT config upstream-error');
  for (const [stage, status] of [['config', 200], ['config', 302], ['config', 999], [null, 503], [secret, 503],
    ['config', secret], ['config', '503']] as const) assert.equal(portalAccountReceipt(stage as never, status as never), null);
});

test('isolated invitation observer preserves requests and emits only exact role matches and status', async () => {
  const app = Fastify();
  const directory = mkdtempSync(join(tmpdir(), 'farmer-join-evidence-'));
  const ready = join(directory, 'ready.json');
  const member = 'm'.repeat(43), admin = 'a'.repeat(43), secret = 'private-credential-and-callback';
  const receipts: string[] = [];
  writeFileSync(ready, JSON.stringify({MEMBER_INVITE:member, ADMIN_INVITE:admin, PASSWORD:secret}));
  let received: unknown;
  app.post('/v1/invitations/accept', async (request, reply) => {
    received = request.body;
    reply.code(201);
    return {accepted:true};
  });
  app.get('/unrelated', async () => ({ok:true}));
  // Match buildApp(): routes are registered before the fixture adds its hooks.
  installJoinEvidence(app, ready, (value: string) => receipts.push(value));
  try {
    await app.inject({url:'/unrelated?private=' + secret});
    assert.deepEqual(receipts, []);
    for (const [token, memberMatch, adminMatch] of [[member,true,false], [admin,false,true], [secret,false,false]] as const) {
      receipts.length = 0;
      const body = {token, private:secret};
      const response = await app.inject({method:'POST', url:'/v1/invitations/accept?private=' + secret,
        headers:{authorization:'Bearer ' + secret}, payload:body});
      assert.equal(response.statusCode, 201, 'observations cannot change the handler result');
      assert.deepEqual(received, body, 'the observer cannot edit the submitted invitation');
      assert.deepEqual(receipts, ['ONESA_DEVICE_JOIN request',
        `ONESA_DEVICE_JOIN input member ${memberMatch}`, `ONESA_DEVICE_JOIN input admin ${adminMatch}`,
        'ONESA_DEVICE_JOIN response 201']);
      for (const privateValue of [member,admin,secret]) assert.equal(receipts.join('\n').includes(privateValue), false);
    }
    receipts.length = 0;
    const malformed = await app.inject({method:'POST', url:'/v1/invitations/accept',
      headers:{'content-type':'application/json'}, payload:'{"token":'});
    assert.equal(malformed.statusCode, 400);
    assert.deepEqual(receipts, ['ONESA_DEVICE_JOIN request', 'ONESA_DEVICE_JOIN response 400']);
    rmSync(ready);
    receipts.length = 0;
    assert.equal((await app.inject({method:'POST', url:'/v1/invitations/accept', payload:{token:admin}})).statusCode, 201);
    assert.deepEqual(receipts, ['ONESA_DEVICE_JOIN request', 'ONESA_DEVICE_JOIN input-unavailable', 'ONESA_DEVICE_JOIN response 201']);
  } finally { await app.close(); rmSync(directory, {recursive:true,force:true}); }
});

test('post-failure membership observation stays finite and secret-free when no isolated database is available', () => {
  const directory = mkdtempSync(join(tmpdir(), 'farmer-membership-evidence-'));
  const ready = join(directory, 'ready.json');
  const secret = 'private-fixture-value';
  const verifier = fileURLToPath(new URL('../../smart-farmer-frontend/mobile/acceptance/onesa/verify.mjs', import.meta.url));
  writeFileSync(ready, JSON.stringify({ADMIN_SUBJECT:'12345678-1234-4234-8234-123456789abc',
    ISSUER:'https://localhost:46501/api/v1/identity', FARM_ID:'12345678-1234-4234-8234-123456789def', PASSWORD:secret}));
  try {
    for (const database of ['postgresql://fixture@127.0.0.1:1/production', 'postgresql://fixture@127.0.0.1:1/fixture_test']) {
      const result = execFileSync(process.execPath, [verifier,'admin',ready,'--presence'], {
        env:{...process.env,DATABASE_URL:database}, encoding:'utf8', timeout:8000,
      });
      assert.equal(result, 'ONESA_DEVICE_MEMBERSHIP probe-unavailable\n');
      assert.equal(result.includes(secret), false);
    }
  } finally { rmSync(directory, {recursive:true,force:true}); }
});
