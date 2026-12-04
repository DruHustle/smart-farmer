// Isolated device-fixture observations only. Never log request inputs, URLs,
// record IDs, response bodies, native credentials, socket addresses or errors.
const portalRoutes = new Map([
  ['GET /api/v1/identity/auth', 'authorize'],
  ['POST /api/v1/identity/token', 'issuer-token'],
  ['POST /api/v1/identity/session', 'issuer-session'],
]);
const portalResume = /^\/api\/v1\/identity\/auth\/[A-Za-z0-9_-]{8,128}$/;
const requestStages = new Set(['config', 'forum-feed', 'authorize', 'authorize-resume', 'issuer-token', 'issuer-session']);

export function deviceNetworkStage(method, path, isPortal) {
  if (isPortal) {
    if (method === 'GET' && portalResume.test(path)) return 'authorize-resume';
    return portalRoutes.get(method + ' ' + path) ?? null;
  }
  if (method !== 'GET') return null;
  if (path === '/v1/onesa/config') return 'config';
  if (/^\/v1\/farms\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/forum\/discussions$/i.test(path)) return 'forum-feed';
  return null;
}

export function createDeviceNetworkEvidence(owner, write = console.log, clock = () => performance.now()) {
  if (!['farmer', 'portal'].includes(owner)) throw new Error('Invalid fixture owner');
  let emitted = 0;
  const emit = value => { if (emitted++ < 128) write(value); };
  return {
    request(stage, response) {
      if (!requestStages.has(stage)) return;
      const start = clock();
      let completed = false;
      emit(`ONESA_DEVICE_NETWORK ${stage} start 0 0`);
      const end = event => {
        if (completed) return;
        completed = true;
        const duration = clock() - start;
        const elapsed = Number.isFinite(duration) ? Math.min(3_600_000, Math.max(0, Math.floor(duration))) : 0;
        const status = event === 'finish' && Number.isInteger(response.statusCode) &&
          response.statusCode >= 100 && response.statusCode <= 599 ? response.statusCode : 0;
        emit(`ONESA_DEVICE_NETWORK ${stage} ${event} ${status} ${elapsed}`);
      };
      response.once('finish', () => end('finish'));
      response.once('close', () => end('close'));
    },
    configProxy(stage, response, upstream) {
      if (stage !== 'config') return;
      let upstreamState = 'pending';
      upstream.once('response', reply => {
        upstreamState = 'headers';
        const code = Number.isInteger(reply.statusCode) && reply.statusCode >= 100 &&
          reply.statusCode <= 599 ? reply.statusCode : 0;
        emit(`ONESA_DEVICE_CONFIG_PROXY headers ${code}`);
        reply.once('aborted', () => emit('ONESA_DEVICE_CONFIG_PROXY upstream-aborted'));
      });
      upstream.once('error', error => {
        upstreamState = 'error';
        const kind = error?.code === 'ECONNRESET' ? 'reset' :
          error?.code === 'ECONNREFUSED' ? 'refused' :
          error?.code === 'ETIMEDOUT' ? 'timeout' : 'other';
        emit(`ONESA_DEVICE_CONFIG_PROXY upstream-error ${kind}`);
      });
      response.once('close', () => {
        if (!response.writableFinished) {
          emit(`ONESA_DEVICE_CONFIG_PROXY client-close ${upstreamState}`);
        }
      });
    },
    tls(error) {
      const certificate = new Set(['ERR_SSL_TLSV1_ALERT_UNKNOWN_CA', 'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE',
        'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
      const category = certificate.has(error?.code) ? 'certificate' :
        error?.code === 'ECONNRESET' ? 'reset' : error?.code === 'ETIMEDOUT' ? 'timeout' : 'handshake';
      emit(`ONESA_DEVICE_TLS ${owner} ${category}`);
    },
  };
}
