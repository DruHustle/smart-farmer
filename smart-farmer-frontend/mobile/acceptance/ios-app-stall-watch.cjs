'use strict';

// Synthetic simulator diagnostics only. This is separate from the Metro launch
// observer: one stack sample follows an app-side XCTest responsiveness timeout.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const probe = require('./darwin-thread-preflight.cjs');
const APP_ID = 'eu.onesa.smartfarmer';
const MAX_REPORT = 4 * 1024 * 1024;
const UUID = /^[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}$/;
const reasons = new Set(['unsupported_context', 'invalid_input', 'preflight_unavailable', 'log_unavailable',
  'log_changed', 'log_backlog', 'log_format_unavailable', 'identity_unavailable', 'identity_changed',
  'app_path_unavailable', 'sample_unavailable', 'sample_format_unavailable', 'clock_changed', 'late_timeout']);

function milestone(line) {
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6})\+0000\s+localhost SmartFarmer\[([1-9][0-9]{0,9})\]: \(XCTAutomationSupport\) \[com\.apple\.dt\.xctest:Default\] XCTPerformOnMainRunLoop\[(not MT|MT)\]: (.+)$/.exec(line);
  if (!match) return undefined;
  const timeout = match[3] === 'not MT' && match[4] === 'MT did not respond in time (lost the race to the busy flag)';
  const recovery = match[3] === 'MT' && ['inside CFRunLoopPerform', 'MT responded in time (won the race to the busy flag)',
    'got onto MT too late (lost the race to the busy flag)'].includes(match[4]);
  if (!timeout && !recovery) return undefined;
  const wallMs = Date.parse(match[1].replace(' ', 'T').slice(0, 23) + 'Z');
  const pid = Number(match[2]);
  if (!Number.isFinite(wallMs) || pid <= 1 || pid > 2147483647) throw Error('log_format_unavailable');
  return { kind: timeout ? 'timeout' : 'recovery', pid, wallMs };
}

class AppLog {
  constructor(file, offset) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('invalid_input');
    this.file = probe.privateFile(file);
    this.fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    this.original = fs.fstatSync(this.fd); this.offset = offset; this.total = 0; this.partial = '';
    if (!this.original.isFile() || this.original.uid !== process.getuid() || (this.original.mode & 0o077)
      || offset > this.original.size) { this.close(); throw Error('log_changed'); }
  }
  read() {
    const current = fs.lstatSync(this.file), opened = fs.fstatSync(this.fd);
    if (!current.isFile() || current.uid !== process.getuid() || (current.mode & 0o077)
      || current.ino !== this.original.ino || current.dev !== this.original.dev
      || opened.size < this.offset) throw Error('log_changed');
    const available = opened.size - this.offset;
    if (available > 1024 * 1024 || this.total + available > 64 * 1024 * 1024) throw Error('log_backlog');
    const buffer = Buffer.alloc(available);
    const count = fs.readSync(this.fd, buffer, 0, buffer.length, this.offset);
    this.offset += count; this.total += count;
    this.partial += buffer.subarray(0, count).toString('utf8');
    const lines = this.partial.split('\n'); this.partial = lines.pop();
    if (this.partial.length > 8192 || lines.some(line => line.length > 8192)) throw Error('log_format_unavailable');
    return lines;
  }
  close() { if (this.fd !== undefined) { fs.closeSync(this.fd); this.fd = undefined; } }
}

function latestTimeout(lines, previous) {
  let event = previous;
  for (const line of lines) {
    const value = milestone(line);
    if (value?.kind === 'timeout') event = value;
    else if (value?.kind === 'recovery' && event?.pid === value.pid && value.wallMs >= event.wallMs) event = undefined;
  }
  return event;
}

function identity(ctx, event, executable, run = spawnSync) {
  const result = run(ctx.reader, ['app-identity', String(event.pid), executable],
    { encoding: 'utf8', timeout: 2000, maxBuffer: 4096, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error || result.status !== 0) throw Error('identity_unavailable');
  let value;
  try { value = JSON.parse(result.stdout); } catch { throw Error('identity_unavailable'); }
  const fields = ['pid', 'uid', 'startSeconds', 'startMicros'];
  if (value?.reason !== 'ready' || Object.keys(value).sort().join() !== [...fields, 'reason'].sort().join()
    || fields.some(key => typeof value[key] !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value[key])
      || !Number.isSafeInteger(Number(value[key])))
    || Number(value.pid) !== event.pid || Number(value.uid) !== process.getuid()
    || Number(value.startSeconds) <= 0 || Number(value.startMicros) >= 1000000
    || Number(value.startSeconds) * 1000 + Number(value.startMicros) / 1000 > event.wallMs) throw Error('identity_unavailable');
  return value;
}

function installedExecutable(device, run = spawnSync) {
  const result = run('/usr/bin/xcrun', ['simctl', 'get_app_container', device, APP_ID, 'app'],
    { encoding: 'utf8', timeout: 5000, maxBuffer: 4096, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error || result.status !== 0) throw Error('app_path_unavailable');
  const executable = fs.realpathSync(path.join(result.stdout.trim(), 'SmartFarmer'));
  const suffix = new RegExp(`/CoreSimulator/Devices/${device}/data/Containers/Bundle/Application/[A-Fa-f0-9-]{36}/SmartFarmer\\.app/SmartFarmer$`);
  if (!suffix.test(executable) || !fs.statSync(executable).isFile()) throw Error('app_path_unavailable');
  return executable;
}

function mainThread(report, pid) {
  if (Buffer.byteLength(report) > MAX_REPORT || !new RegExp(`^Process: +SmartFarmer \\[${pid}\\]$`, 'm').test(report)) throw Error('sample_format_unavailable');
  const lines = report.split('\n');
  let active = false, found = false, threadId; const frames = [];
  for (const line of lines) {
    const header = /^\s*\d+ Thread_([0-9]{1,20}|0x[0-9a-fA-F]{1,16})\b(.*)$/.exec(line);
    if (header) {
      active = /\bDispatchQueue_[0-9]+:\s+com\.apple\.main-thread\s+\(serial\)\s*$/.test(header[2]);
      if (active) {
        const rawId = BigInt(header[1]);
        if (found || rawId === 0n || rawId > 0xffffffffffffffffn) throw Error('sample_format_unavailable');
        found = true; threadId = rawId.toString();
      }
      continue;
    }
    if (!active) continue;
    if (/^(?:\S|\s*Binary Images:)/.test(line)) { active = false; continue; }
    const frame = /^([ +!:|]*)\b([0-9]+) (.{1,1024}?)\s+\(in ([A-Za-z0-9_.+-]{1,128})\)/.exec(line);
    if (!frame) continue;
    const symbol = frame[3].trim();
    const samples = Number(frame[2]);
    // Project symbols only. Never retain process headers, image paths, addresses,
    // source paths, arbitrary thread names or unrecognised report text.
    if (symbol.length > 512 || /[/\\\x00-\x1f\x7f]|0x[0-9a-fA-F]+/.test(symbol)) continue;
    if (frames.length === 128 || !Number.isSafeInteger(samples) || samples <= 0) throw Error('sample_format_unavailable');
    frames.push({ depth: Math.min(frame[1].length, 128), samples, symbol, image: frame[4] });
  }
  if (!found || !frames.length) throw Error('sample_format_unavailable');
  return { threadId, frames };
}

function capture(ctx, event, executable, run = spawnSync) {
  const before = identity(ctx, event, executable, run);
  const directory = fs.mkdtempSync(path.join(ctx.root, 'app-stack-'));
  fs.chmodSync(directory, 0o700);
  const output = path.join(directory, 'sample.txt');
  try {
    fs.writeFileSync(output, '', { mode: 0o600, flag: 'wx' });
    const startedWallMs = Date.now(), started = performance.now();
    // One second at 10 ms intervals, only after XCTest already reported a stall.
    // Sampling can perturb execution; its outcome never changes native acceptance.
    const result = run('/usr/bin/sample', [String(event.pid), '1', '10', '-file', output],
      { timeout: 8000, killSignal: 'SIGKILL', stdio: 'ignore' });
    const finishedWallMs = Date.now(), elapsedMs = performance.now() - started;
    if (result.error || result.status !== 0 || elapsedMs > 8500) throw Error('sample_unavailable');
    const after = identity(ctx, event, executable, run);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw Error('identity_changed');
    const info = fs.lstatSync(output);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid()
      || (info.mode & 0o077) || info.size > MAX_REPORT) throw Error('sample_unavailable');
    return { targetPid: event.pid, targetOwnerUid: Number(before.uid), targetStartSeconds: before.startSeconds,
      targetStartMicros: before.startMicros, timeoutWallMs: event.wallMs, startedWallMs, finishedWallMs, elapsedMs,
      requestedDurationMs: 1000, requestedIntervalMs: 10, mainThread: mainThread(fs.readFileSync(output, 'utf8'), event.pid) };
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

async function watch(device, offset, { run = spawnSync, qualified = probe.qualified, input = process.stdin } = {}) {
  const base = { event: 'app_stall_observation', scope: 'ios-phone-products', appId: APP_ID };
  let native, stopped = false;
  const stop = () => { stopped = true; };
  process.once('SIGTERM', stop);
  // The owning shell can stop this child even if its private marker cannot be
  // written. No cancellation signal is ever sent to the observed app process.
  input.once('data', stop); input.once('end', stop); input.once('error', stop); input.resume();
  try {
    if (!UUID.test(device) || !/^(0|[1-9][0-9]{0,14})$/.test(offset)) throw Error('invalid_input');
    const database = new URL(process.env.DATABASE_URL);
    if (process.env.EXPO_PUBLIC_API_URL !== 'http://127.0.0.1:3001'
      || process.env.NATIVE_SUITE !== 'farm' || !['postgres:', 'postgresql:'].includes(database.protocol)
      || !['127.0.0.1', 'localhost'].includes(database.hostname) || !/^\/[A-Za-z0-9_]+_test$/.test(database.pathname)) throw Error('unsupported_context');
    const ctx = qualified();
    native = new AppLog(path.join(ctx.evidence, 'ios-phone-startup.log'), Number(offset));
    const executable = installedExecutable(device, run);
    const startedWallMs = Date.now(), started = performance.now();
    while (!stopped && performance.now() - started < 30 * 60 * 1000) {
      if (fs.existsSync(path.join(ctx.root, 'stop-ios-app-products'))) break;
      const wall = Date.now();
      if (Math.abs(wall - startedWallMs - (performance.now() - started)) > 1000) throw Error('clock_changed');
      const event = latestTimeout(native.read());
      if (event) {
        const readWallMs = Date.now();
        if (event.wallMs > readWallMs || readWallMs - event.wallMs > 10000) throw Error('late_timeout');
        const sample = capture(ctx, event, executable, run);
        const stillUnrecovered = latestTimeout(native.read(), event);
        return { ...base, outcome: 'main_thread_stack_observed',
          overlap: stillUnrecovered ? 'no_recovery_observed_before_sample_end' : 'recovery_observed', sample };
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return { ...base, outcome: 'not_sampled', reason: stopped ? 'observer_stopped' : 'observation_finished' };
  } catch (error) {
    return { ...base, outcome: 'inconclusive', reason: reasons.has(error.message) ? error.message : 'unavailable' };
  } finally {
    process.off('SIGTERM', stop);
    input.off('data', stop); input.off('end', stop); input.off('error', stop); input.pause();
    try { native?.close(); } catch {}
  }
}

module.exports = { milestone, AppLog, latestTimeout, identity, installedExecutable, mainThread, capture, watch };
if (require.main === module) watch(process.argv.length === 4 ? process.argv[2] : '', process.argv[3] || '').then(result => {
  try { fs.writeSync(1, `${JSON.stringify(result)}\n`); } catch { /* Optional diagnostic only. */ }
}).catch(() => { /* Never replace the original native acceptance result. */ });
