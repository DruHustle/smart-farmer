import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, truncateSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';

const require = createRequire(import.meta.url);
const directory = fileURLToPath(new URL('../../smart-farmer-frontend/mobile/acceptance/', import.meta.url));
const observer = require(join(directory, 'ios-app-stall-watch.cjs'));
const event = { kind: 'timeout', pid: 12345, wallMs: Date.parse('2026-11-30T15:33:18.877Z') };
const prefix = '2026-11-30 15:33:18.877123+0000  localhost SmartFarmer[12345]: (XCTAutomationSupport) [com.apple.dt.xctest:Default] XCTPerformOnMainRunLoop';
const failed = prefix + '[not MT]: MT did not respond in time (lost the race to the busy flag)';
const recovered = prefix + '[MT]: inside CFRunLoopPerform';
const processIdentity = { reason: 'ready', pid: '12345', uid: String(process.getuid!()), startSeconds: '1796050000', startMicros: '12' };
const report = `Process:         SmartFarmer [12345]
Path:            /private-user-and-path-sentinel/SmartFarmer.app/SmartFarmer
Call graph:
    100 Thread_23456 DispatchQueue_1: com.apple.main-thread (serial)
    + 100 start  (in dyld) + 1 [0x123456]
    +   100 main  (in SmartFarmer) + 23 [0x654321]
    +     100 -[UIView layoutSubviews]  (in UIKitCore) + 81 [0x765432]
    +       100 /private-source-path-sentinel  (in SmartFarmer) + 1 [0x654321]
    100 Thread_23457 private-thread-name-sentinel
    + 100 private-worker-symbol-sentinel  (in OtherModule) + 1 [0xabcdef]
Total number in stack: 100
Binary Images:
 0x123456 /private-image-path-sentinel
`;

test('app timeouts identify the actual PID without retaining unrelated log payloads', () => {
  assert.deepEqual(observer.milestone(failed), event);
  assert.equal(observer.milestone(failed.replace('SmartFarmer[', 'Metro[')), undefined);
  assert.equal(observer.milestone(prefix + '[not MT]: waiting with 30.00s responsiveness timeout'), undefined);
  assert.equal(observer.milestone(failed + ' private-payload-sentinel'), undefined);
  assert.equal(observer.latestTimeout([failed, recovered]), undefined);
  assert.deepEqual(observer.latestTimeout([failed, recovered.replace('[12345]', '[54321]')]), event);
  assert.equal(observer.latestTimeout([recovered], event), undefined);
});

test('only the identified main-thread call graph is retained, with paths and addresses omitted', () => {
  const value = observer.mainThread(report, event.pid);
  assert.equal(value.threadId, '23456');
  assert.deepEqual(value.frames.map(frame => frame.symbol), ['start', 'main', '-[UIView layoutSubviews]']);
  assert.equal(value.frames[2].image, 'UIKitCore');
  assert.equal(value.frames[2].samples, 100);
  assert.deepEqual(observer.mainThread(report.replace('main-thread (serial)', 'main-thread  (serial)')
    .replace('Thread_23456', 'Thread_0x5ba0'), event.pid), value);
  for (const unwanted of ['private-', '0x', 'OtherModule', '23457']) assert.equal(JSON.stringify(value).includes(unwanted), false);
  for (const wrong of [report.replace('[12345]', '[12346]'), report.replace('com.apple.main-thread', 'worker'),
    report.replace('    100 Thread_23457 private-thread-name-sentinel', '    100 Thread_23457 DispatchQueue_1: com.apple.main-thread (serial)'),
    report.replace('+ 100 start', '+ 99999999999999999 start'), report.replace('Thread_23456', 'Thread_18446744073709551616'),
    report + 'x'.repeat(4 * 1024 * 1024)]) assert.throws(() => observer.mainThread(wrong, event.pid));
});

test('app identity refuses another PID, owner, process start or extra private fields', () => {
  const calls = [];
  const run = (...args) => { calls.push(args); return { status: 0, stdout: JSON.stringify(processIdentity) }; };
  assert.deepEqual(observer.identity({ reader: '/owned/reader' }, event, '/simulator/SmartFarmer', run), processIdentity);
  assert.deepEqual(calls[0][1], ['app-identity', '12345', '/simulator/SmartFarmer']);
  assert.equal(calls[0][2].timeout, 2000);
  for (const value of [{ ...processIdentity, pid: '12346' }, { ...processIdentity, uid: String(process.getuid!() + 1) },
    { ...processIdentity, startSeconds: '9999999999' }, { ...processIdentity, startMicros: '1000000' },
    { ...processIdentity, startSeconds: '9007199254740993' },
    { ...processIdentity, path: 'private-path-sentinel' }, { reason: 'identity_mismatch' }]) {
    assert.throws(() => observer.identity({ reader: '/owned/reader' }, event, '/simulator/SmartFarmer',
      () => ({ status: 0, stdout: JSON.stringify(value) })), /^Error: identity_unavailable$/);
  }
});

test('one bounded sample verifies process identity again and always deletes its raw report', () => {
  const root = mkdtempSync(join(tmpdir(), 'farmer-app-stack-'));
  try {
    let calls = 0, changed = false, failure = false;
    const run = (command, args, options) => {
      calls++;
      if (command === '/owned/reader') {
        return { status: 0, stdout: JSON.stringify(changed && calls % 3 === 0
          ? { ...processIdentity, startMicros: '13' } : processIdentity) };
      }
      assert.equal(command, '/usr/bin/sample');
      assert.deepEqual(args.slice(0, 4), ['12345', '1', '10', '-file']);
      assert.equal(options.timeout, 8000);
      assert.equal(options.killSignal, 'SIGKILL');
      assert.equal(options.stdio, 'ignore');
      assert.ok(args[4].startsWith(join(root, 'app-stack-')));
      writeFileSync(args[4], report);
      return { status: failure ? 1 : 0 };
    };
    const value = observer.capture({ root, reader: '/owned/reader' }, event, '/simulator/SmartFarmer', run);
    assert.equal(value.targetPid, 12345);
    assert.equal(value.requestedDurationMs, 1000);
    assert.equal(value.mainThread.frames.length, 3);
    assert.equal(JSON.stringify(value).includes('private-'), false);
    assert.equal(calls, 3);
    assert.deepEqual(readdirSync(root), []);
    changed = true; calls = 0;
    assert.throws(() => observer.capture({ root, reader: '/owned/reader' }, event, '/simulator/SmartFarmer', run), /^Error: identity_changed$/);
    assert.deepEqual(readdirSync(root), []);
    failure = true; calls = 0;
    assert.throws(() => observer.capture({ root, reader: '/owned/reader' }, event, '/simulator/SmartFarmer', run), /^Error: sample_unavailable$/);
    assert.equal(calls, 2, 'failed sampling is never retried');
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('product log offset excludes old failures and refuses truncation, symlinks and backlog', () => {
  const root = mkdtempSync(join(tmpdir(), 'farmer-app-log-'));
  let tail;
  try {
    const log = join(root, 'app.log');
    writeFileSync(log, failed + '\n', { mode: 0o600 });
    tail = new observer.AppLog(log, Buffer.byteLength(failed + '\n'));
    assert.deepEqual(tail.read(), []);
    appendFileSync(log, failed.slice(0, 80)); assert.deepEqual(tail.read(), []);
    appendFileSync(log, failed.slice(80) + '\n'); assert.deepEqual(tail.read(), [failed]);
    truncateSync(log, 0); assert.throws(() => tail.read(), /^Error: log_changed$/);
    tail.close(); tail = undefined;
    symlinkSync(log, join(root, 'link')); assert.throws(() => new observer.AppLog(join(root, 'link'), 0));
    tail = new observer.AppLog(log, 0);
    appendFileSync(log, 'x'.repeat(1024 * 1024 + 1)); assert.throws(() => tail.read(), /^Error: log_backlog$/);
  } finally { tail?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('unsupported app-observer invocations fail privately without changing the native exit result', () => {
  const device = '11111111-2222-3333-4444-555555555555';
  for (const env of [
    { DATABASE_URL: 'postgresql://fixture@production.invalid/farm_test', EXPO_PUBLIC_API_URL: 'http://127.0.0.1:3001', NATIVE_SUITE: 'farm' },
    { DATABASE_URL: 'postgresql://fixture@127.0.0.1/farm', EXPO_PUBLIC_API_URL: 'http://127.0.0.1:3001', NATIVE_SUITE: 'farm' },
    { DATABASE_URL: 'postgresql://fixture@127.0.0.1/farm_test', EXPO_PUBLIC_API_URL: 'https://farmer.onesa.eu', NATIVE_SUITE: 'farm' },
    { DATABASE_URL: 'postgresql://fixture@127.0.0.1/farm_test', EXPO_PUBLIC_API_URL: 'http://127.0.0.1:3001', NATIVE_SUITE: 'invoice' },
  ]) {
    const result = spawnSync(process.execPath, [join(directory, 'ios-app-stall-watch.cjs'), device, '0'],
      { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 0); assert.equal(result.stderr, '');
    const value = JSON.parse(result.stdout);
    assert.equal(value.outcome, 'inconclusive'); assert.equal(value.reason, 'unsupported_context');
    assert.equal(result.stdout.includes(env.DATABASE_URL), false);
  }
  const extra = spawnSync(process.execPath, [join(directory, 'ios-app-stall-watch.cjs'), device, '0', 'unexpected'],
    { encoding: 'utf8', timeout: 3000 });
  assert.equal(extra.status, 0);
  assert.equal(JSON.parse(extra.stdout).reason, 'invalid_input');
});

async function watchFixture(action) {
  const root = mkdtempSync(join(tmpdir(), 'farmer-app-watch-'));
  const input = new PassThrough();
  const device = '11111111-2222-3333-4444-555555555555';
  const env = { DATABASE_URL: 'postgresql://fixture@127.0.0.1/farm_test',
    EXPO_PUBLIC_API_URL: 'http://127.0.0.1:3001', NATIVE_SUITE: 'farm' };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const ctx = { root, reader: '/owned/reader', evidence: join(root, 'evidence') };
  mkdirSync(ctx.evidence, { mode: 0o700 });
  const log = join(ctx.evidence, 'ios-phone-startup.log');
  writeFileSync(log, '', { mode: 0o600 });
  const app = join(root, 'CoreSimulator', 'Devices', device, 'data', 'Containers', 'Bundle', 'Application', device, 'SmartFarmer.app');
  mkdirSync(app, { recursive: true }); writeFileSync(join(app, 'SmartFarmer'), 'synthetic executable');
  let samples = 0;
  const run = (command, args) => {
    if (command === '/usr/bin/xcrun') return { status: 0, stdout: app + '\n' };
    if (command === ctx.reader) return { status: 0, stdout: JSON.stringify(processIdentity) };
    assert.equal(command, '/usr/bin/sample'); samples++;
    writeFileSync(args[4], report);
    return { status: 0 };
  };
  try {
    await action({ input, log, root, samples: () => samples,
      watch: () => observer.watch(device, '0', { qualified: () => ctx, input, run }) });
  } finally {
    input.destroy();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test('the armed watcher captures a fresh app timeout exactly once with sanitized evidence', async () => {
  await watchFixture(async ({ log, samples, watch }) => {
    const stamp = new Date().toISOString().replace('T', ' ').replace('Z', '000+0000');
    const current = failed.replace(/^\S+ \S+/, stamp);
    appendFileSync(log, current + '\n');
    const result = await watch();
    assert.equal(result.outcome, 'main_thread_stack_observed');
    assert.equal(result.sample.targetPid, 12345);
    assert.equal(result.overlap, 'no_recovery_observed_before_sample_end');
    assert.equal(samples(), 1);
    assert.equal(JSON.stringify(result).includes('private-'), false);
  });
});

test('the owned control pipe ends observation promptly without a stop marker or app sample', async () => {
  for (const finish of [input => input.write('stop\n'), input => input.end()]) {
    await watchFixture(async ({ input, samples, watch }) => {
      const pending = watch();
      finish(input);
      const result = await pending;
      assert.equal(result.outcome, 'not_sampled');
      assert.equal(result.reason, 'observer_stopped');
      assert.equal(samples(), 0);
      assert.equal(input.listenerCount('data'), 0);
      assert.equal(input.listenerCount('end'), 0);
      assert.equal(input.listenerCount('error'), 0);
    });
  }
});

test('shell arms app observation only before product flows and stops it from the original exit cleanup', () => {
  const source = readFileSync(join(directory, 'ios.sh'), 'utf8');
  const armed = source.indexOf('NATIVE_SUITE=farm exec node "$NATIVE_DIR/acceptance/ios-app-stall-watch.cjs"');
  assert.ok(armed > source.indexOf('fixture.mjs" verify > "$EVIDENCE/ios-exactly-once.txt"'));
  assert.ok(armed < source.indexOf('bash "$NATIVE_DIR/acceptance/product-smoke.sh"'));
  assert.match(source, /NATIVE_APP_LOG_OFFSET=\$\(stat -f %z .*\) \|\| NATIVE_APP_LOG_OFFSET=invalid/);
  assert.match(source, /stop_native_log\(\) \{[\s\S]*?stop-ios-app-products[\s\S]*?wait "\$NATIVE_APP_STALL_WATCH_PID"/);
  assert.match(source, /\(printf '%s\\n' stop >&9\) 2>\/dev\/null \|\| true\s+exec 9>&-/);
  assert.ok(source.includes('node "$NATIVE_DIR/acceptance/darwin-thread-watch.cjs" "$native_label"'), 'the Metro observer remains separate');
});

test('real shell cleanup survives an active or closed observer pipe and preserves the journey result', () => {
  const root = mkdtempSync(join(tmpdir(), 'farmer-app-shell-'));
  try {
    const acceptance = join(root, 'acceptance'), evidence = join(root, 'evidence');
    mkdirSync(acceptance); mkdirSync(evidence);
    writeFileSync(join(acceptance, 'ios-app-stall-watch.cjs'), `
      if (process.env.FIXTURE_MODE === 'exited') console.log(JSON.stringify({fixture:'exited'}));
      else {
        process.stdin.once('data', data => {
          console.log(JSON.stringify({fixture:data.toString() === 'stop\\n' ? 'stopped' : 'wrong_control'}));
          process.stdin.destroy();
        });
        process.stdin.resume();
        setTimeout(() => process.exit(89), 1500).unref();
      }
    `);
    const source = readFileSync(join(directory, 'ios.sh'), 'utf8');
    const cleanup = source.slice(source.indexOf("NATIVE_LOG_PID=''"), source.indexOf('finish_native_run() {'));
    const arm = source.slice(source.indexOf('NATIVE_APP_LOG_OFFSET='), source.indexOf('bash "$NATIVE_DIR/acceptance/product-smoke.sh"'));
    for (const mode of ['active', 'exited']) for (const result of [0, 37]) {
      const shell = spawnSync('bash', ['-c', `set -euo pipefail
${cleanup}
stat() { printf '%s' 0; }
${arm}
if [[ "$FIXTURE_MODE" == exited ]]; then wait "$NATIVE_APP_STALL_WATCH_PID"; fi
trap 'saved=$?; stop_native_log; exit "$saved"' EXIT
exit "$FIXTURE_RESULT"
`], { env: { ...process.env, RUNNER_TEMP: root, NATIVE_DIR: root, EVIDENCE: evidence,
        NATIVE_PHONE: '11111111-2222-3333-4444-555555555555', FIXTURE_MODE: mode, FIXTURE_RESULT: String(result) },
      encoding: 'utf8', timeout: 3000 });
      assert.equal(shell.signal, null);
      assert.equal(shell.status, result, shell.stderr);
      assert.equal(shell.stderr, '');
      assert.equal(JSON.parse(readFileSync(join(evidence, 'ios-app-stall-observation.json'), 'utf8')).fixture,
        mode === 'exited' ? 'exited' : 'stopped');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
