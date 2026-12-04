import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTransportEvidence, transportErrorCategory } from '../../../scripts/device-fixture/transport-evidence.mjs';

let directory: string, credentials: { key: Buffer; cert: Buffer };
before(() => {
  directory = mkdtempSync(join(tmpdir(), 'farmer-transport-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  credentials = { key: readFileSync(join(directory, 'key.pem')), cert: readFileSync(join(directory, 'cert.pem')) };
});
after(() => rmSync(directory, { recursive: true, force: true }));

async function listen(server: http.Server | https.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function close(server: http.Server | https.Server) {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

type Handler = (request: IncomingMessage, response: ServerResponse) => void;
async function fixture(t: TestContext, observed: boolean, handler: Handler, refused = false, emit?: (line: string) => void) {
  const lines: string[] = [], closure: boolean[] = [];
  let firstClosed!: () => void;
  const closed = new Promise<void>(resolve => { firstClosed = resolve; });
  const upstreamServer = http.createServer(handler), upstreamPort = await listen(upstreamServer);
  if (refused) await close(upstreamServer);
  const upstreamAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const evidence = createTransportEvidence(emit ?? ((line: string) => lines.push(line)));
  const server = https.createServer(credentials, (request, response) => {
    response.once('close', () => { closure.push(response.writableFinished); firstClosed(); });
    const receipt = observed && request.method === 'GET' && request.url?.split('?')[0] === '/api/v1/identity/auth'
      ? evidence.observeAuthorize(request, response) : undefined;
    const upstream = http.request({ hostname: '127.0.0.1', port: upstreamPort,
      path: request.url, method: request.method, headers: request.headers, agent: upstreamAgent }, reply => {
      receipt?.upstreamResponse(reply);
      response.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(response);
    });
    // This is the fixture's preexisting 502 handler, not a new observer handler.
    upstream.on('error', error => {
      receipt?.upstreamError(error);
      response.writeHead(502);
      response.end();
    });
    receipt?.upstreamRequest(upstream);
    request.pipe(upstream);
  });
  const clientErrorListeners = server.listenerCount('clientError');
  if (observed) evidence.observeServer(server, 'ipv4');
  assert.equal(server.listenerCount('clientError'), clientErrorListeners);
  const port = await listen(server);
  t.after(async () => {
    upstreamAgent.destroy();
    await close(server);
    await close(upstreamServer);
  });
  return { server, port, lines, closure, closed };
}

async function get(port: number, secret = '', agent: https.Agent | false = false) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const request = https.request({ hostname: '127.0.0.1', port, ca: credentials.cert, agent,
      path: '/api/v1/identity/auth?state=' + secret, method: 'GET',
      headers: { authorization: 'Bearer ' + secret, cookie: 'session=' + secret, 'content-length': Buffer.byteLength(secret) } }, response => {
      let body = '';
      response.setEncoding('utf8').on('data', chunk => { body += chunk; });
      response.once('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }));
      response.once('error', reject);
    });
    request.once('error', reject);
    request.end(secret);
  });
}

function retained(lines: string[], from = 0) {
  return execFileSync('awk', ['-v', 'from=' + from, '-f', 'acceptance/onesa/retain-transport-evidence.awk'],
    { input: lines.join('\n') + '\n', encoding: 'utf8' });
}
function stages(lines: string[], id = 1) {
  return lines.filter(line => line.startsWith(`ONESA_DEVICE_TRANSPORT authorize ${id} `)).map(line => line.split(' ').slice(4, 6).join(' '));
}

test('real trusted TLS and reused upstream preserve redirect, headers and body without retaining private data', async t => {
  const secret = 'synthetic-private-state-cookie-and-body';
  const clientAgent = new https.Agent({ keepAlive: true });
  t.after(() => clientAgent.destroy());
  const received: { url: string | undefined; body: string; cookie: string | undefined }[] = [];
  const proxy = await fixture(t, true, (request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', chunk => { body += chunk; });
    request.once('end', () => {
      received.push({ url: request.url, body, cookie: request.headers.cookie });
      response.writeHead(303, { location: '/account?code=' + secret, 'set-cookie': 'private=' + secret });
      response.end(secret);
    });
  });
  for (let n = 0; n < 2; n++) {
    const reply = await get(proxy.port, secret, clientAgent);
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, '/account?code=' + secret);
    assert.deepEqual(reply.headers['set-cookie'], ['private=' + secret]);
    assert.equal(reply.body, secret);
    await nextTurn();
  }
  assert.deepEqual(received, Array(2).fill({ url: '/api/v1/identity/auth?state=' + secret, body: secret, cookie: 'session=' + secret }));
  assert.ok(stages(proxy.lines).includes('upstream-socket connecting'));
  assert.ok(stages(proxy.lines).includes('upstream-connect -'));
  assert.ok(stages(proxy.lines, 2).includes('upstream-socket reused'));
  assert.equal(stages(proxy.lines, 2).includes('upstream-connect -'), false);
  for (const id of [1, 2]) {
    const events = stages(proxy.lines, id);
    for (const stage of ['request -', 'upstream-headers 303', 'upstream-end -', 'downstream-finish 303', 'downstream-close finished'])
      assert.ok(events.includes(stage), stage);
    assert.ok(events.indexOf('request -') < events.indexOf('upstream-headers 303'));
    assert.ok(events.indexOf('upstream-headers 303') < events.indexOf('downstream-finish 303'));
    const requestLine = proxy.lines.find(line => line.startsWith(`ONESA_DEVICE_TRANSPORT authorize ${id} `))!;
    const connection = requestLine.split(' ')[3];
    assert.notEqual(connection, '0', 'TLS wrapper must correlate with its accepted socket');
    assert.ok(proxy.lines.some(line => line.startsWith(`ONESA_DEVICE_TRANSPORT connection ${connection} ipv4 secure - `)));
  }
  assert.equal(proxy.lines.join('\n').includes(secret), false);
  assert.equal(retained(proxy.lines), proxy.lines.join('\n') + '\n');
});

test('connection refusal keeps the existing 502 outcome and identifies the upstream boundary', async t => {
  for (const observed of [false, true]) {
    const proxy = await fixture(t, observed, () => assert.fail('closed upstream received a request'), true);
    const result = await get(proxy.port);
    assert.equal(result.status, 502);
    assert.equal(result.body, '');
    if (observed) {
      assert.ok(stages(proxy.lines).includes('upstream-error connection-refused'));
      assert.ok(stages(proxy.lines).includes('downstream-finish 502'));
      assert.equal(stages(proxy.lines).some(value => value.startsWith('upstream-headers')), false);
    } else assert.deepEqual(proxy.lines, []);
  }
});

test('client abort preserves early downstream closure and does not cancel the existing upstream stream', { timeout: 5000 }, async t => {
  for (const observed of [false, true]) {
    let upstreamReply: ServerResponse | undefined;
    const proxy = await fixture(t, observed, (_request, response) => {
      upstreamReply = response;
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('first part');
    });
    await new Promise<void>((resolve, reject) => {
      const request = https.get({ hostname: '127.0.0.1', port: proxy.port, ca: credentials.cert,
        agent: false, path: '/api/v1/identity/auth' }, response => {
        response.once('data', () => response.destroy());
        response.once('close', resolve);
      });
      request.once('error', reject);
    });
    await proxy.closed;
    assert.deepEqual(proxy.closure, [false]);
    assert.ok(upstreamReply);
    assert.equal(upstreamReply.destroyed, false);
    assert.equal(upstreamReply.writableEnded, false);
    if (observed) {
      assert.ok(stages(proxy.lines).includes('upstream-headers 200'));
      assert.ok(stages(proxy.lines).includes('downstream-close unfinished'));
      assert.equal(stages(proxy.lines).some(value => value.startsWith('downstream-finish')), false);
    }
    upstreamReply.end('last part');
  }
});

async function rawClient(port: number, secure: boolean) {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = secure ? tls.connect({ host: '127.0.0.1', port, ca: credentials.cert, servername: 'localhost' })
      : net.connect({ host: '127.0.0.1', port });
    const deadline = setTimeout(() => { socket.destroy(); reject(new Error('test client did not close')); }, 5000);
    socket.once(secure ? 'secureConnect' : 'connect', () => socket.write(
      (secure ? 'INVALID METHOD' : 'GET /synthetic-private-state HTTP/1.1') + '\r\nHost: localhost\r\n\r\n'));
    socket.on('data', chunk => chunks.push(Buffer.from(chunk)));
    socket.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error);
    });
    socket.once('close', () => { clearTimeout(deadline); resolve(Buffer.concat(chunks)); });
  });
}

test('malformed TLS and malformed HTTP retain default socket closure and HTTP 400 behavior', async t => {
  for (const secure of [false, true]) {
    const replies: Buffer[] = [];
    for (const observed of [false, true]) {
      const proxy = await fixture(t, observed, () => assert.fail('malformed input reached the upstream'));
      replies.push(await rawClient(proxy.port, secure));
      await nextTurn();
      if (observed) {
        assert.equal(stages(proxy.lines).length, 0);
        assert.ok(proxy.lines.some(line => / connection 1 ipv4 closed (normal|error) /.test(line)));
        if (!secure) assert.ok(proxy.lines.some(line => / tls-error tls-protocol /.test(line)));
        assert.equal(proxy.lines.join('\n').includes('synthetic-private-state'), false);
      }
    }
    assert.deepEqual(replies[1], replies[0], 'observer must preserve the unobserved default response');
    if (secure) assert.match(replies[0]!.toString(), /^HTTP\/1\.1 400 Bad Request\r\nConnection: close\r\n\r\n$/);
    else assert.equal(replies[0]!.length, 0);
  }
});

test('a failed diagnostic writer cannot change real authorization forwarding', async t => {
  const proxy = await fixture(t, true, (_request, response) => response.writeHead(303).end('unchanged'),
    false, () => { throw new Error('synthetic-private-writer-error'); });
  assert.equal((await get(proxy.port)).body, 'unchanged');
  assert.equal((await get(proxy.port)).status, 303);
});

test('real loopback traffic remains successful after the finite connection, request and line caps', async t => {
  const proxy = await fixture(t, true, (_request, response) => response.writeHead(303).end());
  for (let n = 0; n < 140; n++) assert.equal((await get(proxy.port)).status, 303);
  await nextTurn();
  assert.ok(proxy.lines.length <= 512);
  for (const kind of ['connections', 'requests', 'lines'])
    assert.equal(proxy.lines.filter(line => line === 'ONESA_DEVICE_TRANSPORT limit ' + kind).length, 1);
  assert.equal(proxy.lines.filter(line => / authorize \d+ \d+ request - /.test(line)).length, 32);
  assert.equal(proxy.lines.filter(line => / connection \d+ ipv4 accepted - /.test(line)).length <= 128, true);
  assert.ok(retained(proxy.lines).trim().split('\n').length <= 512);
});

test('error classification reads only exact codes and cannot expose messages, packets or injected strings', () => {
  const secret = 'synthetic-private-error-code';
  for (const code of [secret, 'ECONNRESET ' + secret, 'ECONNRESET\n' + secret, {}, undefined]) {
    const error = { code,
      get message() { return assert.fail('message read'); },
      get stack() { return assert.fail('stack read'); },
      get cause() { return assert.fail('cause read'); },
      get rawPacket() { return assert.fail('packet read'); } };
    assert.equal(transportErrorCategory(error), 'other');
  }
  assert.equal(transportErrorCategory({ get code() { throw new Error(secret); } }), 'other');
  assert.equal(transportErrorCategory({ code: 'ECONNRESET', message: secret }), 'connection-reset');
});

test('retention admits only the exact finite grammar and carries earlier caps into later phases', () => {
  const stamp = '1796088499788', secret = 'synthetic-private-retention-value';
  const valid = [
    `ONESA_DEVICE_TRANSPORT connection 1 ipv4 accepted - ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT connection 128 ipv6 secure - ${stamp} 86400000`,
    `ONESA_DEVICE_TRANSPORT connection 0 ipv4 tls-error other ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT connection 1 ipv4 closed error ${stamp} 10`,
    ...['request -', 'request-aborted -', 'upstream-socket connecting', 'upstream-socket reused', 'upstream-socket ready',
      'upstream-connect -', 'upstream-headers 303', 'upstream-error connection-refused', 'upstream-end -',
      'upstream-aborted -', 'upstream-close incomplete', 'upstream-close complete', 'downstream-finish 502',
      'downstream-close finished', 'downstream-close unfinished'].map(stage => `ONESA_DEVICE_TRANSPORT authorize 1 0 ${stage} ${stamp} 0`),
  ];
  const mutations = valid.flatMap(line => [secret + ' ' + line, line + ' ' + secret, ' ' + line, line + ' ',
    line.replace(' ', '\t'), line.replace(stamp, '0000000000000'), line.replace(stamp, stamp + '0'),
    line.slice(0, line.lastIndexOf(' ') + 1) + '-1', line.slice(0, line.lastIndexOf(' ') + 1) + '86400001',
    line.slice(0, line.lastIndexOf(' ') + 1) + '01', line.replace(' - ', ' ' + secret + ' ')]).filter(line => !valid.includes(line));
  const invalid = [
    `ONESA_DEVICE_TRANSPORT authorize 0 0 request - ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT authorize 33 0 request - ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT authorize 1 129 request - ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT authorize 1 0 upstream-headers 600 ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT authorize 1 0 downstream-finish 099 ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT authorize 1 0 upstream-error ${secret} ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT connection 0 ipv4 accepted - ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT connection 129 ipv4 secure - ${stamp} 0`,
    `ONESA_DEVICE_TRANSPORT connection 1 ${secret} tls-error other ${stamp} 0`,
    'ONESA_DEVICE_TRANSPORT limit ' + secret,
    'ONESA_DEVICE_TRANSPORT limit lines ' + secret,
  ];
  assert.equal(retained([...mutations, ...invalid]), '');
  assert.equal(retained(valid), valid.join('\n') + '\n');
  const oldLimits = ['ONESA_DEVICE_TRANSPORT limit connections', 'ONESA_DEVICE_TRANSPORT limit requests'];
  assert.equal(retained([...oldLimits, valid[0]!, valid[1]!], 3), valid[1] + '\n' + oldLimits.join('\n') + '\n');
  const capped = retained([...oldLimits, ...Array(1000).fill(valid[0])]);
  assert.equal(capped.trim().split('\n').length, 512);
  assert.ok(capped.endsWith('ONESA_DEVICE_TRANSPORT limit lines\n'));
  assert.equal(capped.includes(secret), false);
});
