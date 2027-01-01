import type { Lang } from '../types';

export const onesaTransactionKey = 'smart-farmer:onesa:login';
export type OnesaReauthentication = {userId: string; origin: string};
const userIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export function validOnesaReauthentication(value: unknown): value is OnesaReauthentication {
  if (!value || typeof value !== 'object') return false;
  const binding = value as OnesaReauthentication;
  if (typeof binding.userId !== 'string' || !userIdPattern.test(binding.userId) || typeof binding.origin !== 'string') return false;
  try {const origin = new URL(binding.origin); return origin.origin === binding.origin && ['https:', 'http:'].includes(origin.protocol);}
  catch {return false;}
}
export function managedReauthenticationParameters(binding: OnesaReauthentication, origin: string) {
  if (!validOnesaReauthentication(binding) || binding.origin !== origin) throw new Error('unauthorized');
  return {acr_values: 'http://schemas.openid.net/pape/policies/2007/06/multi-factor', prompt: 'login', max_age: '0'};
}
/** A verification callback may refresh only the same Farmer account and API. */
export function assertReauthenticatedAccount(binding: OnesaReauthentication | undefined, userId: string, origin: string) {
  if (binding && (!validOnesaReauthentication(binding) || binding.userId !== userId || binding.origin !== origin)) throw new Error('onesa_account_mismatch');
}
/** True only for Onesa's exact refusal of an unconfirmed email address. The provider's text itself is never shown or passed on. */
export function emailUnconfirmed(callback: URL) {
  const errors = callback.searchParams.getAll('error'), descriptions = callback.searchParams.getAll('error_description');
  return errors.length === 1 && errors[0] === 'access_denied'
    && descriptions.length === 1 && descriptions[0] === 'Onesa email verification is required.';
}
export type BrowserOnesaTransaction = {
  state: string;
  verifier: string;
  nonce?: string;
  issuer: string;
  language: Lang;
  returnTo: string;
  expires: number;
  reauthentication?: OnesaReauthentication;
};

export function consumeOnesaTransaction(
  storage: Storage,
  url: URL,
  origin: string,
  now = Date.now(),
): BrowserOnesaTransaction {
  const raw = storage.getItem(onesaTransactionKey);
  if (!raw) throw new Error('unauthorized');
  let saved: BrowserOnesaTransaction;
  try {
    saved = JSON.parse(raw);
  } catch {
    storage.removeItem(onesaTransactionKey);
    throw new Error('unauthorized');
  }
  if (!saved || typeof saved.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(saved.state) ||
      typeof saved.verifier !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(saved.verifier) ||
      typeof saved.issuer !== 'string' || !['sn','nd'].includes(saved.language) ||
      (saved.reauthentication !== undefined && !validOnesaReauthentication(saved.reauthentication)) ||
      !Number.isSafeInteger(saved.expires) || saved.expires <= now) {
    storage.removeItem(onesaTransactionKey);
    throw new Error('unauthorized');
  }
  const states = url.searchParams.getAll('state');
  const issuers = url.searchParams.getAll('iss');
  if (url.origin !== origin || url.pathname !== '/auth/onesa/callback' ||
      states.length !== 1 || states[0] !== saved.state ||
      (issuers.length && (issuers.length !== 1 || issuers[0] !== saved.issuer))) {
    throw new Error('unauthorized');
  }
  storage.removeItem(onesaTransactionKey);
  return saved;
}
