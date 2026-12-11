// Isolated device-fixture observations only. Never log request inputs, URLs,
// record IDs, response bodies, native credentials, socket addresses or errors.
export function deviceNetworkStage(method, path, isPortal) {
  if (isPortal || method !== 'GET') return null;
  if (path === '/v1/onesa/config') return 'config';
  if (/^\/v1\/farms\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/forum\/discussions$/i.test(path)) return 'forum-feed';
  return null;
}

// Portal's sign-in page loads these two read-only resources before it shows
// the form. A failed load renders Portal's "temporarily unavailable" page.
export function portalAccountStage(method, path, isPortal) {
  if (!isPortal || method !== 'GET') return null;
  if (path === '/api/v1/account/config') return 'config';
  if (/^\/api\/v1\/account\/interaction\/[A-Za-z0-9_-]{1,128}$/.test(path)) return 'interaction';
  return null;
}

// Only a finite stage and an HTTP error status or fixed category leave the fixture.
export function portalAccountReceipt(stage, status) {
  if (!['config', 'interaction'].includes(stage)) return null;
  if (status === 'upstream-error') return `ONESA_DEVICE_ACCOUNT ${stage} upstream-error`;
  return Number.isInteger(status) && status >= 400 && status <= 599 ? `ONESA_DEVICE_ACCOUNT ${stage} ${status}` : null;
}

export function createDeviceNetworkEvidence(owner, write = console.log, clock = () => performance.now()) {
  if (!['farmer', 'portal'].includes(owner)) throw new Error('Invalid fixture owner');
  let emitted = 0;
  const emit = value => { if (emitted++ < 128) write(value); };
  return {
    request(stage, response) {
      if (!['config', 'forum-feed'].includes(stage)) return;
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
    tls(error) {
      const certificate = new Set(['ERR_SSL_TLSV1_ALERT_UNKNOWN_CA', 'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE',
        'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
      const category = certificate.has(error?.code) ? 'certificate' :
        error?.code === 'ECONNRESET' ? 'reset' : error?.code === 'ETIMEDOUT' ? 'timeout' : 'handshake';
      emit(`ONESA_DEVICE_TLS ${owner} ${category}`);
    },
  };
}
