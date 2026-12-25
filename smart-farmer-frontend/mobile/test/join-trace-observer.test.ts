import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionTrace, SESSION_TRACE_LIMIT, type SessionStage } from '../src/session-transition';

const require = createRequire(import.meta.url);
const { parseTrace, traceLines, observe, LIMIT, MAX_LINE, MAX_INPUT } = require('../acceptance/onesa/join-trace-observer.cjs');
const device = '11111111-2222-3333-4444-555555555555';
const environment = { NATIVE_SUITE: 'onesa', EXPO_PUBLIC_NATIVE_SESSION_TRACE: '1', EXPO_PUBLIC_API_URL: 'https://127.0.0.1:46502' };
const record = { at: '2026-11-30T19:00:00.000Z', sequence: 1, elapsed_ms: 12, stage: 'join_press', phase: 'received' };
const line = (value = record) => 'SF_SESSION_TRACE ' + JSON.stringify(value);

test('session trace remains bounded, fixed-category and non-throwing with Join observations', () => {
  const lines: string[] = [];
  const trace = createSessionTrace({ enabled: true, now: () => Date.parse(record.at), sink: line => lines.push(line) });
  trace('private-invitation-value' as SessionStage, 'received');
  for (let i = 0; i < SESSION_TRACE_LIMIT + 20; i++) trace('join_press', 'received');
  assert.equal(LIMIT, SESSION_TRACE_LIMIT);
  assert.equal(lines.length, SESSION_TRACE_LIMIT);
  assert.deepEqual(parseTrace(lines[0]), { ...record, elapsed_ms: 0 });
  assert.deepEqual(parseTrace(lines.at(-1)), { ...record, sequence: LIMIT, elapsed_ms: 0, stage: 'trace', phase: 'limit' });
  assert.equal(lines.join('\n').includes('private-invitation-value'), false);
  const broken = createSessionTrace({ enabled: true, sink: () => { throw new Error('private-sink-error'); } });
  assert.doesNotThrow(() => broken('join_request', 'failed'));
  createSessionTrace({ enabled: false, sink: () => assert.fail('disabled trace wrote output') })('join_action', 'blocked');
});

test('Join parser drops private fields, unknown categories, invalid bounds and raw log context', () => {
  const secret = 'private-token-callback-and-native-event';
  assert.deepEqual(parseTrace(secret + ' ' + line()), record);
  const baseline = { ...record, stage: 'tab_today', phase: 'committed' };
  assert.deepEqual(parseTrace(line(baseline)), baseline);
  const forum = { ...record, stage: 'tab_forum', phase: 'committed' };
  assert.deepEqual(parseTrace(line(forum)), forum);
  const variants: unknown[] = [
    { ...record, token: secret }, { ...record, event: { value: secret } },
    { ...record, stage: secret }, { ...record, stage: ['join_press'] },
    { ...record, phase: secret }, { ...record, phase: 'blocked' },
    { ...record, stage: 'tab_today', phase: 'received' },
    { ...record, stage: 'tab_farm', phase: 'committed' },
    { ...record, sequence: 0 }, { ...record, sequence: LIMIT + 1 },
    { ...record, elapsed_ms: -1 }, { ...record, elapsed_ms: 86_400_001 },
    { ...record, at: secret }, { ...record, at: '2026-02-31T19:00:00.000Z' }, null,
  ];
  for (const value of variants) assert.equal(parseTrace('SF_SESSION_TRACE ' + JSON.stringify(value)), undefined);
  assert.equal(parseTrace(line() + ' ' + secret), undefined);
  assert.equal(parseTrace(secret), undefined);
  const output: string[] = [], parser = traceLines((line: string) => output.push(line));
  const input = secret + '\n' + 'x'.repeat(MAX_LINE + 1) + line() + '\n' + secret + ' ' + line() + '\n';
  for (let offset = 0; offset < input.length; offset += 7) parser.push(Buffer.from(input.slice(offset, offset + 7)));
  assert.deepEqual(output, [line()]);
  assert.equal(output.join('\n').includes(secret), false);
});

test('Join streaming filter latches its record/input bounds across later chunks', () => {
  const output: string[] = [], parser = traceLines((line: string) => output.push(line));
  assert.equal(parser.push(Buffer.from((line() + '\n').repeat(LIMIT + 100))), 'record-limit');
  assert.equal(parser.push(Buffer.from(line() + '\n')), 'record-limit');
  assert.equal(output.length, LIMIT);
  const oversized = traceLines(() => assert.fail('input-limit data escaped'));
  assert.equal(oversized.push(Buffer.alloc(MAX_INPUT + 1)), 'input-limit');
  assert.equal(oversized.push(Buffer.from(line() + '\n')), 'input-limit');
});

test('observer stops only its owned log-reader process and retains no raw stdout/stderr', async () => {
  const input = new PassThrough(), output: string[] = [];
  const secret = 'private-native-log-and-error';
  let child: ReturnType<typeof spawn> | undefined;
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await observe(device, { input, environment, platform: 'darwin', durationMs: 3000, stopGraceMs: 30,
      emit: (value: string) => { output.push(value); if (value.startsWith('SF_SESSION_TRACE ')) input.end('stop'); },
      launch: (command: string, args: string[], options: object) => {
        assert.equal(command, '/usr/bin/xcrun');
        assert.deepEqual(args.slice(0, 5), ['simctl', 'spawn', device, 'log', 'stream']);
        assert.ok(args.includes('process == "SmartFarmer" AND eventMessage CONTAINS "SF_SESSION_TRACE "'));
        child = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => {}); process.stdout.write(${JSON.stringify(secret + '\n' + line() + '\n')}); process.stderr.write(${JSON.stringify(secret)}); setInterval(() => {}, 1000);`], options);
        return child;
      },
    });
    assert.equal(child?.signalCode, 'SIGKILL', 'a non-responsive owned reader is bounded and reaped');
    assert.equal(unrelated.kill(0), true, 'an unrelated process is untouched');
    assert.deepEqual(output, ['ONESA_JOIN_OBSERVER started', line(), 'ONESA_JOIN_OBSERVER stopped', 'ONESA_JOIN_OBSERVER records-retained']);
    assert.equal(output.join('\n').includes(secret), false);
  } finally { unrelated.kill(); child?.kill('SIGKILL'); input.destroy(); }
});

test('observer refuses other contexts and handles a missing native utility without private errors', async () => {
  const lines: string[] = [];
  await observe(device, { environment: { ...environment, NATIVE_SUITE: 'farm' }, platform: 'darwin',
    emit: (line: string) => lines.push(line), launch: () => assert.fail('wrong suite launched a reader') });
  assert.deepEqual(lines, ['ONESA_JOIN_OBSERVER unavailable']);
  lines.length = 0;
  const input = new PassThrough();
  await observe(device, { input, environment, platform: 'darwin', emit: (line: string) => lines.push(line),
    launch: () => spawn('/no-such-private-observer-utility', [], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }) });
  input.destroy();
  assert.ok(lines.includes('ONESA_JOIN_OBSERVER unavailable'));
  assert.equal(lines.join('\n').includes('private-observer'), false);
});

test('observer lifetime is bounded without a stop message or any app console records', { timeout: 3000 }, async () => {
  const input = new PassThrough(), output: string[] = [];
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await observe(device, { input, environment, platform: 'darwin', durationMs: 40, stopGraceMs: 30,
      emit: (line: string) => output.push(line),
      launch: (_command: string, _args: string[], options: object) => {
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
        return child;
      },
    });
    assert.ok(child?.signalCode === 'SIGTERM' || child?.signalCode === 'SIGKILL');
    assert.deepEqual(output, ['ONESA_JOIN_OBSERVER started', 'ONESA_JOIN_OBSERVER time-limit', 'ONESA_JOIN_OBSERVER no-records']);
  } finally { child?.kill('SIGKILL'); input.destroy(); }
});

test('actual shell handoff preserves native success/failure after its observer exits unsuccessfully', () => {
  const source = readFileSync('acceptance/onesa/device.sh', 'utf8');
  const flow = source.slice(source.indexOf('run_identity_flow() {'), source.indexOf('\nstatus=0\n'));
  const directory = mkdtempSync(join(tmpdir(), 'farmer-join-observer-'));
  try {
    mkdirSync(join(directory, 'ios-xctest'));
    writeFileSync(join(directory, 'ios-xctest/browser.sh'), 'sleep 0.1\nexit "$FLOW_STATUS"\n');
    writeFileSync(join(directory, 'join-trace-observer.cjs'), 'process.exit(99);\n');
    for (const expected of [0, 37]) {
      const result = spawnSync('bash', ['-c', `set -euo pipefail\n${flow}\ndir="$OBSERVER_FIXTURE"\nevidence="$OBSERVER_FIXTURE"\nplatform=ios\ndevice=${device}\nif run_identity_flow cold member "$OBSERVER_FIXTURE"; then exit 0; else exit $?; fi`], {
        encoding: 'utf8', timeout: 5000,
        env: { ...process.env, ...environment, OBSERVER_FIXTURE: directory, FLOW_STATUS: String(expected) },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, expected);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Onesa callback handoff stages pass the observer with fixed phases only', () => {
  const accepted: [string, string][] = [
    ['onesa_browser', 'start'], ['onesa_browser', 'complete'], ['onesa_browser', 'cancelled'], ['onesa_browser', 'failed'],
    ['onesa_callback', 'received'], ['onesa_callback', 'fallback'], ['onesa_claim', 'complete'], ['onesa_claim', 'blocked'],
    ['onesa_exchange', 'start'], ['onesa_exchange', 'complete'], ['onesa_exchange', 'failed'], ['onesa_exchange_retryable', 'failed'],
  ];
  const lines: string[] = [];
  const trace = createSessionTrace({ enabled: true, now: () => Date.parse(record.at), sink: line => lines.push(line) });
  for (const [stage, phase] of accepted) trace(stage as SessionStage, phase as never);
  assert.equal(lines.length, accepted.length);
  assert.deepEqual(lines.map(value => { const parsed = parseTrace(value); return [parsed?.stage, parsed?.phase]; }), accepted);
  for (const [stage, phase] of <[string, string][]>[['onesa_claim', 'received'], ['onesa_exchange_retryable', 'complete'], ['onesa_callback', 'start'], ['onesa_code', 'received']])
    assert.equal(parseTrace(line({ ...record, stage, phase })), undefined);
});
