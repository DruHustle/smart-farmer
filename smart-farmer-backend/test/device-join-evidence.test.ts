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
import {createDeviceNetworkEvidence, deviceNetworkStage} from '../../scripts/device-fixture/network-evidence.mjs';

test('device network diagnostics preserve responses and reveal only finite phases, statuses and durations', () => {
  const secret = 'private-credential-or-request-body';
  const farm = '12345678-1234-4234-8234-123456789abc';
  assert.equal(deviceNetworkStage('GET', '/v1/onesa/config', false), 'config');
  assert.equal(deviceNetworkStage('GET', `/v1/farms/${farm}/forum/discussions`, false), 'forum-feed');
  for (const [method, path, portal] of [
    ['POST', '/v1/onesa/config', false], ['GET', '/v1/onesa/config', true],
    ['GET', `/v1/farms/${farm}/forum/discussions/${secret}`, false],
    ['GET', '/v1/onesa/config?private=' + secret, false], ['GET', '/unrelated', false],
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
  const unrelated = new EventEmitter();
  probe.request(secret, unrelated);
  assert.equal(unrelated.eventNames().length, 0);
  for (const code of ['ERR_SSL_TLSV1_ALERT_UNKNOWN_CA', 'ECONNRESET', 'ETIMEDOUT', secret]) probe.tls({code, message:secret});
  assert.deepEqual(receipts.slice(-4), ['ONESA_DEVICE_TLS farmer certificate', 'ONESA_DEVICE_TLS farmer reset',
    'ONESA_DEVICE_TLS farmer timeout', 'ONESA_DEVICE_TLS farmer handshake']);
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

test('callback asset observations separate transfer duration from the existing page and config timeline', () => {
  for (const [path, stage] of [
    ['/auth/onesa/callback', 'callback-page'], ['/farmer.js', 'callback-script'], ['/farmer.css', 'callback-style'],
  ]) {
    assert.equal(deviceNetworkStage('GET', path, false), stage);
    assert.equal(deviceNetworkStage('GET', path, true), null);
    assert.equal(deviceNetworkStage('POST', path, false), null);
    assert.equal(deviceNetworkStage('GET', path + '?code=private-callback-code', false), null);
  }
  const receipts: string[] = [];
  let time = 0, at = 1_796_178_619_565;
  const probe = createDeviceNetworkEvidence('farmer', (line: string) => receipts.push(line), () => time, () => at);
  const page = Object.assign(new EventEmitter(), {statusCode:200});
  probe.request('callback-page', page); time += 5; page.emit('finish');
  // The HTML route already supplies its HTTP receipt; do not duplicate it.
  assert.deepEqual(receipts, ['ONESA_DEVICE_NETWORK callback-page start 0 0',
    'ONESA_DEVICE_NETWORK callback-page finish 200 5']);
  receipts.length = 0;
  const script = Object.assign(new EventEmitter(), {statusCode:200, body:'private-body'});
  probe.request('callback-script', script); time += 27.8; at += 1000;
  script.emit('finish'); script.emit('close');
  assert.deepEqual(receipts, ['ONESA_DEVICE_NETWORK callback-script start 0 0',
    'ONESA_DEVICE_NETWORK callback-script finish 200 27', 'ONESA_DEVICE_HTTP callback-script 200 1796178620565']);
  assert.equal(script.body, 'private-body');
  receipts.length = 0;
  const style = Object.assign(new EventEmitter(), {statusCode:200});
  probe.request('callback-style', style); time += 90000; style.emit('close'); style.emit('finish');
  assert.deepEqual(receipts, ['ONESA_DEVICE_NETWORK callback-style start 0 0',
    'ONESA_DEVICE_NETWORK callback-style close 0 90000']);
  assert.equal(receipts.join('\n').includes('private'), false);
});

test('callback timing cannot export malformed clocks or exceed the shared fixed budget', () => {
  const receipts: string[] = [];
  let at: unknown = 'private-clock-value';
  const probe = createDeviceNetworkEvidence('farmer', (line: string) => receipts.push(line), () => 0, () => at);
  for (at of ['private-clock-value', NaN, Infinity, -1, 999_999_999_999, 10_000_000_000_000, 1_796_178_619_565.5]) {
    const response = Object.assign(new EventEmitter(), {statusCode:200});
    probe.request('callback-script', response); response.emit('finish');
  }
  assert.equal(receipts.some(line => line.startsWith('ONESA_DEVICE_HTTP')), false);
  assert.equal(receipts.join('\n').includes('private'), false);
  at = 1_796_178_619_565;
  for (let count = 0; count < 1000; count++) {
    const response = Object.assign(new EventEmitter(), {statusCode:304});
    probe.request('callback-style', response); response.emit('finish'); response.emit('close');
  }
  assert.equal(receipts.length, 128);
  assert(receipts.every(line => /^ONESA_DEVICE_(NETWORK callback-(script|style) (start|finish) (0|200|304) 0|HTTP callback-style 304 1796178619565)$/.test(line)));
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
