import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {gzipSync} from 'node:zlib';
import {ApiError} from '../src/context.js';
import {metResponse} from '../src/monitoring/weather.js';

const initial = new URL('https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=-17.8765&lon=31.4123');
const modified = 'Sat, 28 Nov 2026 10:00:00 GMT';
const expires = 'Sat, 28 Nov 2026 14:00:00 GMT';
function identify(t: TestContext) {
  const old = process.env.MET_WEATHER_USER_AGENT;
  process.env.MET_WEATHER_USER_AGENT = 'SmartFarmerTest https://example.invalid/private-contact-sentinel';
  t.after(() => { if (old === undefined) delete process.env.MET_WEATHER_USER_AGENT; else process.env.MET_WEATHER_USER_AGENT = old; });
}
function unavailable(error: unknown) {
  return error instanceof ApiError && error.code === 'provider_unavailable' && error.status === 503;
}
function redirect(status: number, location: string | null, cancelled: () => void) {
  return new Response(new ReadableStream({cancel: cancelled}), {status, headers: location === null ? {} : {location}});
}

test('MET follows each standard redirect only after validation and retains conditional headers and one deadline', async t => {
  identify(t);
  for (const status of [301, 302, 303, 307, 308]) {
    await t.test(String(status), async s => {
      let requests = 0, cancelled = 0;
      const signals: Array<AbortSignal | null | undefined> = [];
      s.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
        requests++; signals.push(init.signal);
        assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'manual'); assert.equal(init.credentials, 'omit');
        assert.deepEqual(init.headers, {'User-Agent': process.env.MET_WEATHER_USER_AGENT, Accept: 'application/json', 'Accept-Encoding': 'gzip', 'If-Modified-Since': modified});
        if (requests === 1) {
          assert.equal(String(input), initial.href);
          return redirect(status, '/weatherapi/locationforecast/2.0/complete?lat=-17.8765&lon=31.4123', () => { cancelled++; });
        }
        assert.equal(String(input), 'https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=-17.8765&lon=31.4123');
        return new Response(null, {status: 304, headers: {expires}});
      });
      assert.deepEqual(await metResponse(initial, modified), {data: null, expires, lastModified: modified});
      assert.equal(requests, 2); assert.equal(cancelled, 1);
      assert.ok(signals[0] instanceof AbortSignal); assert.equal(signals[0], signals[1]);
    });
  }
});

test('MET rejects unsafe or malformed redirect destinations before sending any follow-up request', async t => {
  identify(t);
  const destinations = [
    ['downgrade', 'http://api.met.no/weatherapi/locationforecast/2.0/compact'],
    ['loopback', 'https://127.0.0.1/private'],
    ['local hostname', 'https://localhost/private'],
    ['metadata service', 'http://169.254.169.254/latest/meta-data/'],
    ['untrusted host', 'https://example.invalid/private'],
    ['host suffix', 'https://api.met.no.example.invalid/private'],
    ['username', 'https://private-user@api.met.no/weatherapi/locationforecast/2.0/compact'],
    ['password', 'https://user:private-password@api.met.no/weatherapi/locationforecast/2.0/compact'],
    ['alternate port', 'https://api.met.no:8443/weatherapi/locationforecast/2.0/compact'],
    ['fragment', 'https://api.met.no/weatherapi/locationforecast/2.0/compact#private-fragment'],
    ['unsupported protocol', 'file:///private-path'],
    ['malformed URL', 'https://[invalid'],
    ['missing destination', null],
  ];
  for (const [name, location] of destinations) {
    await t.test(name!, async s => {
      let requests = 0, cancelled = 0;
      s.mock.method(globalThis, 'fetch', async () => { requests++; return redirect(302, location, () => { cancelled++; }); });
      await assert.rejects(() => metResponse(initial, modified), unavailable);
      assert.equal(requests, 1, 'no identifying or conditional headers may reach an unapproved destination');
      assert.equal(cancelled, 1);
    });
  }
});

test('MET stops redirect loops and permits no more than three redirect hops', async t => {
  identify(t);
  await t.test('loop', async s => {
    let requests = 0, cancelled = 0;
    s.mock.method(globalThis, 'fetch', async () => {
      requests++;
      return redirect(307, requests === 1 ? '/weatherapi/locationforecast/2.0/complete' : initial.href, () => { cancelled++; });
    });
    await assert.rejects(() => metResponse(initial, null), unavailable);
    assert.equal(requests, 2); assert.equal(cancelled, 2);
  });
  await t.test('bounded chain', async s => {
    let requests = 0, cancelled = 0;
    s.mock.method(globalThis, 'fetch', async () => {
      requests++;
      return redirect(308, 'https://api.met.no/weatherapi/locationforecast/2.0/compact?hop=' + requests, () => { cancelled++; });
    });
    await assert.rejects(() => metResponse(initial, null), unavailable);
    assert.equal(requests, 4); assert.equal(cancelled, 4);
  });
});

test('MET accepts a three-hop response without restarting its ten-second deadline', async t => {
  identify(t);
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => { assert.equal(ms, 10_000); return deadline.signal; });
  let requests = 0, cancelled = 0;
  t.mock.method(globalThis, 'fetch', async (_input: URL, init: RequestInit) => {
    requests++; assert.equal(init.signal, deadline.signal);
    if (requests <= 3) return redirect(302, '/weatherapi/locationforecast/2.0/compact?hop=' + requests, () => { cancelled++; });
    return new Response(JSON.stringify({fixture: true}), {headers: {expires, 'last-modified': modified}});
  });
  assert.deepEqual(await metResponse(initial, null), {data: {fixture: true}, expires, lastModified: modified});
  assert.equal(requests, 4); assert.equal(cancelled, 3); assert.equal(timeout.mock.callCount(), 1);
});

test('MET logs only a fixed deprecation warning for 203 while retaining forecast and cache metadata', async t => {
  identify(t);
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  const payload = {fixture: 'private-forecast-sentinel'};
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(payload), {status: 203, statusText: 'private-status-sentinel', headers: {
    expires, 'last-modified': modified, warning: '299 private-header-sentinel', location: 'https://example.invalid/private-location-sentinel',
  }}));
  const result = await metResponse(initial, modified);
  assert.deepEqual(result, {data: payload, expires, lastModified: modified});
  assert.deepEqual(warnings, [[JSON.stringify({
    event: 'weather_provider_deprecated', provider: 'met-no', status: 203,
    message: 'MET Norway marked this forecast API version as deprecated; review the Locationforecast endpoint.',
  })]]);
  assert.doesNotMatch(JSON.stringify(warnings), /private-|lat=|lon=|-17\.8765|31\.4123/);
});

test('MET preserves sanitized failures, rate-limit errors and decompressed response-size limits', async t => {
  identify(t);
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  await t.test('rate limit', async s => {
    let cancelled = 0;
    s.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({cancel: () => { cancelled++; }}), {status: 429}));
    await assert.rejects(() => metResponse(initial, null), (error: unknown) => error instanceof ApiError && error.code === 'provider_rate_limited' && error.status === 503);
    assert.equal(cancelled, 1);
  });
  await t.test('network error', async s => {
    s.mock.method(globalThis, 'fetch', async () => { throw new Error('private-network-sentinel'); });
    await assert.rejects(() => metResponse(initial, null), unavailable);
  });
  await t.test('body read error', async s => {
    s.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({pull(controller) { controller.error(new Error('private-body-sentinel')); }})));
    await assert.rejects(() => metResponse(initial, null), unavailable);
  });
  await t.test('oversized body', async s => {
    s.mock.method(globalThis, 'fetch', async () => new Response('x'.repeat(2_000_001)));
    await assert.rejects(() => metResponse(initial, null), (error: unknown) => error instanceof ApiError && error.code === 'invalid_provider_response' && error.status === 502);
  });
  assert.deepEqual(warnings, []);
});

test('MET requests gzip and Node decodes a local compressed provider response', async t => {
  identify(t);
  let requests = 0;
  const server = createServer((req, res) => {
    requests++; assert.equal(req.headers['accept-encoding'], 'gzip');
    res.writeHead(200, {'content-type': 'application/json', 'content-encoding': 'gzip', expires, 'last-modified': modified});
    res.end(gzipSync(JSON.stringify({fixture: 'compressed'})));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const result = await metResponse(new URL('http://127.0.0.1:' + address.port + '/fixture'), null);
    assert.deepEqual(result, {data: {fixture: 'compressed'}, expires, lastModified: modified});
    assert.equal(requests, 1);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
