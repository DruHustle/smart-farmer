import * as Crypto from 'expo-crypto';
import { Linking, Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import {openAuthSessionAsync} from 'expo-web-browser';
import {ApiError, createApi} from './api';
import {traceSession} from './session-transition';
import {
  awaitNativeCallbackAfterDismissal, PendingOnesaTransactions, SingleNativeRedemption,
  isOwnedNativeCallback, ownsRegistration, requireOwnedOnesaSession, type PendingOnesa,
} from './onesa-callback';
import type {Language,Session} from './types';
import {accountManagementUrl} from './account-origin';
import {accountLanguage} from './language';
import {nativeAuthorizationUrl, type OnesaConfig} from './onesa-authorization';
import {requireSameAccount, type AccountBinding} from './session-reauthentication';

export type {OnesaConfig} from './onesa-authorization';
const pendingKey = 'smart-farmer.onesa-pending.v1';
const options = {keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY};
const transactions = new PendingOnesaTransactions({
  read: () => SecureStore.getItemAsync(pendingKey, options),
  write: value => SecureStore.setItemAsync(pendingKey, value, options),
  remove: () => SecureStore.deleteItemAsync(pendingKey, options),
});
const random = () => Array.from(Crypto.getRandomBytes(32), byte => byte.toString(16).padStart(2,'0')).join('');

export async function openOnesa(origin:string, config:OnesaConfig, language:Language, reauthentication?:AccountBinding) {
  const state='native_'+random(), verifier=random(), nonce=random();
  const digest=await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256,verifier,{encoding:Crypto.CryptoEncoding.BASE64});
  const challenge=digest.replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  const target = nativeAuthorizationUrl(origin, config, {state, challenge, nonce}, __DEV__, reauthentication);
  const pending:PendingOnesa={state,verifier,nonce:config.audience ? nonce : undefined,issuer:config.issuer,origin,language:accountLanguage(language),expires:Date.now()+300_000,...(reauthentication && {reauthentication})};
  await transactions.save(pending);
  // iOS can deliver the real OS callback event before the WebBrowser promise
  // resolves after MFA. Accept only this attempt's exact state and route; both
  // delivery paths share one PKCE redemption, never a synthetic token/session.
  const redemption = new SingleNativeRedemption<Session|null>();
  let resolveOS: (session:Session|null)=>void = () => {};
  let rejectOS: (error:unknown)=>void = () => {};
  const returnedByOS = new Promise<Session|null>((resolve,reject) => {
    resolveOS=resolve; rejectOS=reject;
  });
  const callbackSubscription = Linking.addEventListener('url', ({url}) => {
    if (!isOwnedNativeCallback(url,state)) return;
    traceSession('onesa_callback','received');
    void redemption.once(() => redeemOnesa(url,origin,reauthentication)).then(resolveOS,rejectOS);
  });
  try {
    traceSession('onesa_browser','start');
    const browser = openAuthSessionAsync(target, 'smartfarmer://onesa/callback')
      .then(response => {
        traceSession('onesa_browser', response.type === 'success' ? 'complete'
          : response.type === 'cancel' || response.type === 'dismiss' ? 'cancelled' : 'failed');
        if (response.type === 'cancel' || response.type === 'dismiss') {
          const accepted = redemption.current();
          if (accepted) return accepted;
          // iOS can report a closed auth sheet before React Native dispatches
          // its link event. Expo may report either cancellation or dismissal.
          if (Platform.OS === 'ios')
            return awaitNativeCallbackAfterDismissal(redemption, returnedByOS);
          throw new Error('onesa_cancelled');
        }
        if (response.type !== 'success') throw new Error('onesa_unavailable');
        if (!isOwnedNativeCallback(response.url,state)) throw new Error('unauthorized');
        return redemption.once(() => redeemOnesa(response.url,origin,reauthentication));
      });
    return requireOwnedOnesaSession(await Promise.race([browser,returnedByOS]));
  } finally {
    callbackSubscription.remove();
    // Cold starts redeem from secure storage. Clear only the attempt owned by this sheet.
    await transactions.clear(state);
  }
}

export async function redeemOnesa(incoming:string,origin:string,reauthentication?:AccountBinding):Promise<Session | null> {
  const claim = await transactions.claim(incoming, origin, reauthentication);
  // Fixed acceptance categories only: never the callback, code, state or error.
  traceSession('onesa_claim', claim ? 'complete' : 'blocked');
  if (!claim) return null;
  const {pending, code} = claim;
  traceSession('onesa_exchange','start');
  let reply:Omit<Session,'origin'>;
  try {
    reply=await createApi(origin).request<Omit<Session,'origin'>>('/v1/onesa/sessions','POST',
      {code,verifier:pending.verifier,nonce:pending.nonce,native:pending.nonce ? true : undefined,language:pending.language});
    traceSession('onesa_exchange','complete');
  } catch (error) {
    traceSession('onesa_exchange','failed');
    // Provider unavailability stays retryable by a new sign-in; record only that class.
    if (!(error instanceof ApiError) || [0, 502, 503, 504].includes(error.status)) traceSession('onesa_exchange_retryable','failed');
    throw error;
  }
  // Native storage supplies its own account-bound database key.
  const session = {origin,portalAccountUrl:accountManagementUrl(pending.issuer, Boolean(pending.nonce)),token:reply.token,userId:reply.userId,username:reply.username,language:reply.language,expiresAt:reply.expiresAt};
  if (reauthentication) {
    try { requireSameAccount(reauthentication, session); }
    catch (error) {
      // Retire only this unused returned local session, never the current one.
      void createApi(origin, session.token).request('/v1/sessions/current', 'DELETE').catch(() => {});
      throw error;
    }
  } else await SecureStore.deleteItemAsync(registrationKey, options).catch(() => {});
  return session;
}

const registrationKey = 'smart-farmer.onesa-registration.v1';
export const registrationReturn = 'smartfarmer://onesa/registered';

export async function registerOnesa(origin: string,audience:"user"|"admin") {
  const platform = Platform.OS;
  if (platform !== 'ios' && platform !== 'android') throw new Error('onesa_unavailable');
  await SecureStore.setItemAsync(registrationKey, JSON.stringify({origin, expires: Date.now() + 24 * 60 * 60_000}), options);
  const url = 'https://account.onesa.eu/register?audience='+audience+'&product=farmer&platform=' + platform;
  const result = await openAuthSessionAsync(url,registrationReturn);
  if (result.type === 'success' && result.url === registrationReturn) return true;
  // The verification email can return to Farmer after the browser sheet closes.
  if (result.type === 'cancel' || result.type === 'dismiss') return false;
  await SecureStore.deleteItemAsync(registrationKey, options);
  throw new Error('invalid_response');
}

export async function resumeRegistration(origin: string) {
  const stored = await SecureStore.getItemAsync(registrationKey, options);
  if (!stored || !ownsRegistration(stored, origin)) return false;
  await SecureStore.deleteItemAsync(registrationKey, options);
  return true;
}
