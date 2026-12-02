import type {FastifyReply, FastifyRequest} from 'fastify';
import type pg from 'pg';
import {randomUUID} from 'node:crypto';
import {currentFarmerAccount, identityConfig, openGrant} from './onesa-identity.js';
import {sha256} from './security.js';

export class ApiError extends Error {
  constructor(public readonly code: string, public readonly status = 400, public readonly details?: unknown) {
    super(code);
  }
}
export const writeRoles = ['owner','manager','worker'];
export const manageRoles = ['owner','manager'];
type AuthenticatedSession = {
  userId: string;
  commissioningReauthentication: 'managed_mfa' | 'password';
};
export function createContext(db: pg.Pool, central: ReturnType<typeof identityConfig>, localCredentials: boolean) {
  async function authenticatedSession(req: FastifyRequest, reply: FastifyReply, requireFreshMfa = false): Promise<AuthenticatedSession | null> {
    const value = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (!value) { reply.code(401).send({error:'unauthorized'}); return null; }
    const result = await db.query('SELECT s.user_id,s.onesa_grant,s.onesa_token_issuer,u.onesa_subject,u.onesa_issuer FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()', [sha256(value)]);
    if (!result.rowCount) { reply.code(401).send({error:'unauthorized'}); return null; }
    const account = result.rows[0];
    if (!account.onesa_subject && !localCredentials) {
      reply.code(401).send({error:'onesa_sign_in_required'}); return null;
    }
    if (account.onesa_subject) {
      try {
        if (central && central.issuer !== (account.onesa_token_issuer ?? account.onesa_issuer)) {
          // A session minted by the other authority cannot cross a cutover or rollback.
          reply.code(401).send({error:'onesa_sign_in_required'}); return null;
        }
        // Without local credentials there is no other authority to roll back to,
        // so a missing identity configuration is an operator gap, not a
        // rejection. Keep the session retryable so restoring the configuration
        // restores access. A rollback to local credentials still retires it.
        if (!central && !localCredentials) throw new ApiError('onesa_unavailable',503);
        if (!central || central.accountIssuer !== account.onesa_issuer || !account.onesa_grant) throw new ApiError('unauthorized',401);
        const claims = await currentFarmerAccount(central, openGrant(account.onesa_grant, value), account.onesa_subject);
        if (requireFreshMfa && central.managed) {
          const proof = 'mfaTime' in claims ? claims.mfaTime : undefined;
          const now = Math.floor(Date.now()/1000);
          if (typeof proof !== 'number' || !Number.isSafeInteger(proof) || proof > now || now-proof >= 300) {
            reply.code(403).send({error:'fresh_mfa_required'}); return null;
          }
        }
        const live = await db.query('SELECT 1 FROM sessions WHERE token_hash=$1 AND expires_at>now()', [sha256(value)]);
        if (!live.rowCount) throw new ApiError('unauthorized',401);
      } catch (error) {
        // Restored central access requires a fresh sign-in after an explicit
        // rejection. Delete only this session and its encrypted grant; a
        // temporary issuer outage remains retryable on the same bearer.
        if (error instanceof ApiError && [401,403].includes(error.status)) {
          await db.query('DELETE FROM sessions WHERE token_hash=$1', [sha256(value)]);
        }
        throw error;
      }
    }
    return {
      userId: account.user_id as string,
      // Only a verified session under the current managed authority can use
      // central MFA. Local and legacy Portal sessions retain their password check.
      commissioningReauthentication: account.onesa_subject && central?.managed ? 'managed_mfa' : 'password',
    };
  }
  async function user(req: FastifyRequest, reply: FastifyReply, requireFreshMfa = false) {
    return (await authenticatedSession(req, reply, requireFreshMfa))?.userId ?? null;
  }
  async function member(farmId: string, userId: string, roles?: string[]) {
    const result = await db.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2', [farmId,userId]);
    const role = result.rows[0]?.role;
    // Routes that request an ordinary farm membership grant operational access.
    // The viewer has only the dedicated overview and must be opted into explicitly.
    return role !== undefined && (roles ? roles.includes(role) : role !== 'viewer');
  }
  async function transaction<T>(action: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await db.connect();
    try { await client.query('BEGIN'); const result=await action(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  return {db,user,authenticatedSession,member,transaction};
}
export type Context = ReturnType<typeof createContext>;
export async function audit(client: pg.PoolClient, farmId: string|null, actorId: string, entityType: string, entityId: string, action: string, reason: string, previous: unknown=null, current: unknown=null) {
  await client.query('INSERT INTO audit_events(id,farm_id,actor_id,entity_type,entity_id,action,reason,previous,current) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [randomUUID(),farmId,actorId,entityType,entityId,action,reason,previous===null?null:JSON.stringify(previous),current===null?null:JSON.stringify(current)]);
}
export function checkReplay(previous: {payload_hash:string,actor_id?:string,created_by?:string}, hash:string, actorId:string) {
  if(previous.payload_hash!==hash || (previous.actor_id??previous.created_by)!==actorId) throw new ApiError('idempotency_conflict',409);
}
