// Test-fixture diagnostics only. These observers never change streams, socket
// lifetimes, TLS settings, timeouts or errors. No request data is formatted.
import { performance } from 'node:perf_hooks';

const MAX_CONNECTIONS = 128;
const MAX_REQUESTS = 32;
const MAX_RECORDS = 509; // Plus at most three fixed limit markers.
const MAX_ELAPSED_MS = 86_400_000;
const errorCategories = new Map([
  ['ECONNRESET', 'connection-reset'],
  ['ECONNREFUSED', 'connection-refused'],
  ['ETIMEDOUT', 'connection-timeout'],
  ['ERR_TLS_HANDSHAKE_TIMEOUT', 'handshake-timeout'],
  ['ERR_SSL_HTTP_REQUEST', 'tls-protocol'],
  ['ERR_SSL_WRONG_VERSION_NUMBER', 'tls-protocol'],
  ['ERR_SSL_UNSUPPORTED_PROTOCOL', 'tls-protocol'],
  ['ERR_SSL_TLSV1_ALERT_UNKNOWN_CA', 'tls-peer-alert'],
  ['ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE', 'tls-peer-alert'],
]);

export function transportErrorCategory(error) {
  // Do not read messages, stacks, causes, TLS certificates or raw packets.
  try { return errorCategories.get(error?.code) ?? 'other'; }
  catch { return 'other'; }
}

export function createTransportEvidence(emit = console.log) {
  const sockets = new WeakMap();
  const limits = new Set();
  let connections = 0, requests = 0, records = 0, disabled = false;
  const output = text => {
    if (disabled) return;
    try { emit(text); }
    catch { disabled = true; } // A broken observer cannot replace the journey.
  };
  const limit = kind => {
    if (limits.has(kind)) return;
    limits.add(kind);
    output(`ONESA_DEVICE_TRANSPORT limit ${kind}`);
  };
  const record = (fields, started) => {
    if (disabled) return;
    if (records >= MAX_RECORDS) { limit('lines'); return; }
    const wall = Date.now(), elapsed = Math.floor(performance.now() - started);
    // A clock outside the retained numeric contract is unavailable evidence.
    if (!Number.isSafeInteger(wall) || wall < 1e12 || wall >= 1e13 ||
        !Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed > MAX_ELAPSED_MS) return;
    records++;
    output(`ONESA_DEVICE_TRANSPORT ${fields} ${wall} ${elapsed}`);
  };

  function observeServer(server, family) {
    if (family !== 'ipv4' && family !== 'ipv6') return;
    // Public peer ports correlate the raw accepted socket with its TLS wrapper
    // only within this listener. They are never emitted, and are removed on
    // close. No private Node socket properties or addresses are inspected.
    const accepted = new Map();
    server.on('connection', socket => {
      if (connections >= MAX_CONNECTIONS) { limit('connections'); return; }
      const state = { id: ++connections, started: performance.now() };
      const port = socket.remotePort;
      if (Number.isInteger(port)) accepted.set(port, state);
      record(`connection ${state.id} ${family} accepted -`, state.started);
      socket.once('close', hadError => {
        if (accepted.get(port) === state) accepted.delete(port);
        record(`connection ${state.id} ${family} closed ${hadError ? 'error' : 'normal'}`, state.started);
      });
    });
    server.on('secureConnection', socket => {
      const state = accepted.get(socket.remotePort);
      if (!state) return;
      sockets.set(socket, state);
      record(`connection ${state.id} ${family} secure -`, state.started);
    });
    // HTTPS already owns its tlsClientError -> clientError/default-close path.
    // Observe beside it; NEVER install clientError or socket error listeners.
    server.on('tlsClientError', (error, socket) => {
      const state = accepted.get(socket.remotePort);
      if (!state && limits.has('connections')) return;
      record(`connection ${state?.id ?? 0} ${family} tls-error ${transportErrorCategory(error)}`,
        state?.started ?? performance.now());
    });
  }

  function observeAuthorize(request, response) {
    if (requests >= MAX_REQUESTS) { limit('requests'); return; }
    const id = ++requests, connection = sockets.get(request.socket)?.id ?? 0;
    const started = performance.now(), seen = new Set();
    const event = (name, detail = '-') => {
      if (seen.has(name)) return;
      seen.add(name);
      record(`authorize ${id} ${connection} ${name} ${detail}`, started);
    };
    const status = value => Number.isInteger(value) && value >= 100 && value <= 599;
    event('request');
    request.once('aborted', () => event('request-aborted'));
    response.once('finish', () => {
      if (status(response.statusCode)) event('downstream-finish', response.statusCode);
    });
    response.once('close', () => event('downstream-close', response.writableFinished ? 'finished' : 'unfinished'));
    return {
      upstreamRequest(upstream) {
        upstream.once('socket', socket => {
          const kind = upstream.reusedSocket ? 'reused' : socket.connecting ? 'connecting' : 'ready';
          event('upstream-socket', kind);
          if (socket.connecting) {
            const connected = () => event('upstream-connect');
            socket.once('connect', connected);
            upstream.once('close', () => socket.removeListener('connect', connected));
          }
        });
      },
      upstreamResponse(reply) {
        if (status(reply.statusCode)) event('upstream-headers', reply.statusCode);
        reply.once('end', () => event('upstream-end'));
        reply.once('aborted', () => event('upstream-aborted'));
        reply.once('close', () => event('upstream-close', reply.complete ? 'complete' : 'incomplete'));
      },
      // Invoke only inside the fixture's EXISTING upstream error handler, so
      // observing an error cannot suppress default unhandled-error behavior.
      upstreamError(error) { event('upstream-error', transportErrorCategory(error)); },
    };
  }

  return { observeServer, observeAuthorize };
}
