import type { Session } from './types';

export type AccountBinding = Pick<Session, 'origin' | 'userId'>;
export type ReauthenticateSession = (expected: Session, active: () => boolean) => Promise<Session>;

export function sameAccount(expected: AccountBinding, actual: AccountBinding | null): boolean {
  return Boolean(actual && expected.origin === actual.origin && expected.userId === actual.userId);
}

export function requireSameAccount(expected: AccountBinding, actual: AccountBinding): void {
  if (!sameAccount(expected, actual)) throw new Error('onesa_account_mismatch');
}

/** Serialize SecureStore writes so a late MFA return cannot overtake sign-out. */
export function createSessionWriter(storage: { save: (session: Session) => Promise<void>; forget: () => Promise<void> }) {
  let idle: Promise<void> = Promise.resolve();
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = idle.then(operation);
    idle = result.then(() => {}, () => {});
    return result;
  }
  return {
    save: (session: Session) => serialize(() => storage.save(session)),
    forget: () => serialize(storage.forget),
    saveCurrent: (current: () => Session | null) => serialize(async () => {
      const session = current();
      if (session) await storage.save(session);
    }),
    replace: (expected: Session, next: Session, current: () => Session | null, active: () => boolean, commit: (session: Session) => void) => serialize(async () => {
      requireSameAccount(expected, next);
      if (!next.token || !Number.isFinite(Date.parse(next.expiresAt)) || Date.parse(next.expiresAt) <= Date.now()) throw new Error('invalid_response');
      const owned = () => active() && sameAccount(expected, current()) && current()?.token === expected.token;
      if (!owned()) throw new Error('onesa_reauthentication_cancelled');
      await storage.save(next);
      if (!owned()) {
        // A lock, unmount, account change or sign-out can happen during the
        // native write. Restore the current record before later queued writes.
        const retained = current();
        if (retained) await storage.save(retained);
        else await storage.forget();
        throw new Error('onesa_reauthentication_cancelled');
      }
      commit(next);
      return next;
    }),
  };
}
