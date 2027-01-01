import type {AccountLanguage, SessionIdentity, Snapshot} from '../types';
import {apiOrigin, jsonBody, request} from './api.ts';
import {Vault} from './vault.ts';
import {destination} from './destination.ts';
import {assertReauthenticatedAccount, consumeOnesaTransaction, emailUnconfirmed, managedReauthenticationParameters, onesaTransactionKey, type OnesaReauthentication} from './browser-transaction.ts';

export type OnesaConfig = {audience?: string; issuer: string; clientId: string; callback: string; signup?: boolean};
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');

export async function beginOnesa(config: OnesaConfig, language: AccountLanguage, signup = false, reauthentication?: OnesaReauthentication, stillCurrent = () => true) {
  if (config.callback !== location.origin + '/auth/onesa/callback') throw new Error('onesa_unavailable');
  if (signup && (!config.audience || config.signup !== true)) throw new Error('onesa_unavailable');
  if (reauthentication && (!config.audience || signup)) throw new Error('onesa_unavailable');
  const verification = reauthentication ? managedReauthenticationParameters(reauthentication, apiOrigin) : {};
  const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
  const state = random(), verifier = random(), nonce = random();
  const challenge = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const target = new URL(config.audience ? new URL('authorize',config.issuer).href : config.issuer+'/auth');
  target.search = new URLSearchParams({
    response_type:'code', scope:config.audience ? 'openid profile email' : 'openid email profile onesa', ...(config.audience && {audience:config.audience}), client_id:config.clientId,
    redirect_uri:config.callback, state, nonce, code_challenge:challenge, code_challenge_method:'S256',
    ...(signup ? {screen_hint:'signup'} : {}),
    ...verification,
  }).toString();
  if (!stillCurrent()) throw new Error('unauthorized');
  sessionStorage.setItem(onesaTransactionKey, JSON.stringify({state,verifier,nonce:config.audience ? nonce : undefined,issuer:config.issuer,language,returnTo:destination(location).path,expires:Date.now()+300_000,reauthentication}));
  location.assign(target.href);
}

export async function finishOnesa(url: URL): Promise<Vault> {
  const saved = consumeOnesaTransaction(sessionStorage,url,location.origin);
  // Check before transmitting the authorization code or PKCE verifier. A changed
  // API configuration must not receive a transaction intended for another API.
  if (saved.reauthentication) assertReauthenticatedAccount(saved.reauthentication, saved.reauthentication.userId, apiOrigin);
  const singleton = (name: string) => url.searchParams.getAll(name).length === 1 ? url.searchParams.get(name) : null;
  const code = singleton('code');
  if (typeof saved.returnTo === 'string') {
    const target = new URL(saved.returnTo, location.origin);
    if (target.origin === location.origin) history.replaceState(null, '', destination(target).path);
  }
  const providerError = singleton('error');
  if (providerError === 'access_denied') throw new Error(emailUnconfirmed(url) ? 'signInEmailUnconfirmed' : 'signInAccessDenied');
  if (providerError === 'temporarily_unavailable' || providerError === 'server_error') throw new Error('onesa_unavailable');
  if (!code || url.searchParams.has('error')) throw new Error('unauthorized');
  const {vaultKey, ...identity} = await request<SessionIdentity & {vaultKey:string}>('/v1/onesa/sessions','',
    jsonBody({code,verifier:saved.verifier,nonce:saved.nonce,language:saved.language}));
  try {assertReauthenticatedAccount(saved.reauthentication, identity.userId, apiOrigin);}
  catch (error) {
    // Retire only the unused new local session; do not sign the owner out centrally.
    await request('/v1/sessions/current', identity.token, {method:'DELETE'}).catch(() => undefined);
    throw error;
  }
  const initial: Snapshot = {version:1,identity,farms:[],currentFarmId:'',data:{},outbox:[],language:identity.language};
  return Vault.unlock(apiOrigin, identity.username, vaultKey, initial);
}
