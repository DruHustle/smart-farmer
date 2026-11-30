import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import Fastify from 'fastify';
import {installJoinEvidence} from '../../scripts/device-fixture/join-evidence.mjs';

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
