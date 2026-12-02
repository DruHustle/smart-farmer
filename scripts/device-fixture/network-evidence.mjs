// Isolated device-fixture observations only. Never log request inputs, URLs,
// record IDs, response bodies, native credentials, socket addresses or errors.
export function deviceNetworkStage(method, path, isPortal) {
  if (isPortal || method !== 'GET') return null;
  if (path === '/v1/onesa/config') return 'config';
  if (path === '/auth/onesa/callback') return 'callback-page';
  if (path === '/farmer.js') return 'callback-script';
  if (path === '/farmer.css') return 'callback-style';
  if (/^\/v1\/farms\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/forum\/discussions$/i.test(path)) return 'forum-feed';
  return null;
}

export function createDeviceNetworkEvidence(owner, write = console.log, clock = () => performance.now(), wallClock = Date.now) {
  if (!['farmer', 'portal'].includes(owner)) throw new Error('Invalid fixture owner');
  let emitted = 0;
  const emit = value => { if (emitted++ < 128) write(value); };
  return {
    request(stage, response) {
      if (!['config', 'forum-feed', 'callback-page', 'callback-script', 'callback-style'].includes(stage)) return;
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
        // Pair asset completion with the existing callback HTML/config receipts.
        // The fixed timestamp and duration locate transfer versus render delay;
        // no request URL, callback query, body or browser state is retained.
        if (event === 'finish' && status && ['callback-script', 'callback-style'].includes(stage)) {
          const at = wallClock();
          if (Number.isSafeInteger(at) && at >= 1_000_000_000_000 && at <= 9_999_999_999_999)
            emit(`ONESA_DEVICE_HTTP ${stage} ${status} ${at}`);
        }
      };
      response.once('finish', () => end('finish'));
      response.once('close', () => end('close'));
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
