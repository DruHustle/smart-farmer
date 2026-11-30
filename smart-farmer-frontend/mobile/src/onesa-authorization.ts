import type { AccountBinding } from './session-reauthentication';

export type OnesaConfig = { audience?: string; nativeClientId?: string; issuer: string; clientId: string; callback: string };
export const ONESA_MFA_ACR = 'http://schemas.openid.net/pape/policies/2007/06/multi-factor';

/** The same code/PKCE request serves sign-in and an explicit managed MFA request. */
export function nativeAuthorizationUrl(origin: string, config: OnesaConfig,
  proof: { state: string; challenge: string; nonce: string }, development: boolean,
  reauthentication?: AccountBinding): string {
  const target = new URL(config.audience ? new URL('authorize', config.issuer).href : config.issuer + '/auth');
  const callback = new URL(config.callback);
  const secure = (url: URL) => !url.username && !url.password && !url.search && !url.hash && (url.protocol === 'https:' ||
    (development && url.protocol === 'http:' && ['localhost', '127.0.0.1', '10.0.2.2'].includes(url.hostname)));
  if (!secure(target) || !secure(callback) || (config.audience ? target.pathname !== '/authorize' || target.origin !== new URL(config.issuer).origin : target.pathname !== '/api/v1/identity/auth') || callback.pathname !== '/auth/onesa/callback') throw new Error('invalid_response');
  if (config.audience && !config.nativeClientId) throw new Error('invalid_response');
  if (reauthentication && (!config.audience || reauthentication.origin !== origin || !reauthentication.userId)) throw new Error('invalid_response');
  target.search = new URLSearchParams({
    response_type: 'code', scope: config.audience ? 'openid profile email' : 'openid email profile onesa',
    ...(config.audience && { audience: config.audience }), client_id: config.nativeClientId ?? config.clientId,
    redirect_uri: config.callback, code_challenge_method: 'S256', code_challenge: proof.challenge, state: proof.state, nonce: proof.nonce,
    ...(reauthentication && { acr_values: ONESA_MFA_ACR, prompt: 'login', max_age: '0' }),
  }).toString();
  return target.href;
}
