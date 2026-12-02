// Test-only receipts. Never retain a token, request body, account ID or error.
import {readFileSync, statSync} from 'node:fs';

export function installJoinEvidence(app, readyFile, emit = console.log) {
  const joining = request => request.method === 'POST' && request.routeOptions.url === '/v1/invitations/accept';
  app.addHook('onRequest', async request => {
    if (joining(request)) emit('ONESA_DEVICE_JOIN request');
  });
  app.addHook('preHandler', async request => {
    if (!joining(request)) return;
    try {
      if (statSync(readyFile).size > 65_536) throw new Error();
      const fixture = JSON.parse(readFileSync(readyFile, 'utf8'));
      if (![fixture.MEMBER_INVITE, fixture.ADMIN_INVITE].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)))
        throw new Error();
      for (const role of ['member', 'admin']) {
        const matches = request.body?.token === fixture[role.toUpperCase() + '_INVITE'];
        emit(`ONESA_DEVICE_JOIN input ${role} ${matches}`);
      }
    } catch {
      // An unavailable observer must not change the real invitation response.
      emit('ONESA_DEVICE_JOIN input-unavailable');
    }
  });
  app.addHook('onResponse', async (request, reply) => {
    if (joining(request) && Number.isInteger(reply.statusCode) && reply.statusCode >= 100 && reply.statusCode <= 599)
      emit('ONESA_DEVICE_JOIN response ' + reply.statusCode);
  });
}
