export type CommissioningReauthentication = 'managed_mfa' | 'password';

/** Only a current authenticated /me response can select the challenge. */
export function commissioningReauthentication(value: unknown, userId: string): CommissioningReauthentication | null {
  if (!value || typeof value !== 'object') return null;
  const me = value as { id?: unknown; commissioningReauthentication?: unknown };
  if (me.id !== userId) return null;
  return me.commissioningReauthentication === 'managed_mfa' || me.commissioningReauthentication === 'password'
    ? me.commissioningReauthentication : null;
}
