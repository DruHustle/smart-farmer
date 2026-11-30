import React, { useEffect, useRef, useState } from 'react';
import * as Crypto from 'expo-crypto';
import { ApiError } from '../api';
import { commissioningReauthentication, type CommissioningReauthentication } from '../commissioning-auth';
import { commissioningChecks, commissioningValues, createCommissioningReview, newCommissioningIntent, readPendingCommissioning, submitCommissioning, type CommissioningIntent, type PendingCommissioning } from '../commissioning-intent';
import { c, farmPath, Form, options, selectField, textField } from '../completion-ui';
import { textFor } from '../i18n';
import type { FormField, Row } from '../product';
import { sameAccount, type ReauthenticateSession } from '../session-reauthentication';
import type { Language } from '../types';
import { Button, Notice } from '../ui';
import type { Workspace } from '../use-workspace';

export function CommissioningForm({ work, language, asset, onReauthenticate, onSaved }: {
  work: Workspace; language: Language; asset: Row; onReauthenticate: ReauthenticateSession; onSaved: () => Promise<void>;
}) {
  const [policy, setPolicy] = useState<{ token: string; mode: CommissioningReauthentication } | null>(null);
  const [checking, setChecking] = useState(true); const [attempt, setAttempt] = useState(0);
  const [verifying, setVerifying] = useState(false); const verificationActive = useRef(false);
  const [returnedToken, setReturnedToken] = useState<string | null>(null);
  const [intent, setIntent] = useState<CommissioningIntent | null>(null);
  const retained = useRef<CommissioningIntent | null>(null);
  const [intentReady, setIntentReady] = useState(false);
  const [intentLoading, setIntentLoading] = useState(true);
  const [reviewReset, setReviewReset] = useState({ revision: 0, values: {} as Row });
  const reviewedAsset = useRef(createCommissioningReview(asset.version)).current;
  const intentKey = `farm:${work.farmId}:commissioning:${asset.id}`;
  const mounted = useRef(true);
  const latest = useRef({ work, asset }); latest.current = { work, asset };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const mode = policy?.token === work.session.token ? policy.mode : null;

  useEffect(() => {
    let active = true; const revision = work.repository.farmRevision(work.farmId);
    setIntentReady(false); setIntentLoading(true);
    void work.repository.preference<unknown>(intentKey).then(value => {
      if (!active || revision !== work.repository.farmRevision(work.farmId)) return;
      const saved = readPendingCommissioning(value)?.intent ?? null;
      retained.current = saved; setIntent(saved); setIntentReady(true);
    }).catch(error => { if (active) work.setError(error); }).finally(() => { if (active) setIntentLoading(false); });
    return () => { active = false; };
  }, [work.repository, work.farmId, intentKey, attempt]);

  useEffect(() => {
    let active = true;
    setChecking(true); setPolicy(null);
    if (!work.online) { setChecking(false); return; }
    void work.api.request<unknown>('/v1/me').then(value => {
      if (!active) return;
      const next = commissioningReauthentication(value, work.session.userId);
      if (!next) throw new Error('commissioning_auth_unavailable');
      setPolicy({ token: work.session.token, mode: next });
    }).catch(error => { if (active) work.setError(error); }).finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [work.session.origin, work.session.userId, work.session.token, work.online, attempt]);

  async function verify() {
    if (!work.online || mode !== 'managed_mfa' || verificationActive.current) return;
    verificationActive.current = true; setVerifying(true); setReturnedToken(null); work.setError(null);
    const expected = work.session; const farmId = work.farmId; const assetId = asset.id; const version = asset.version;
    const active = () => mounted.current && sameAccount(expected, latest.current.work.session)
      && latest.current.work.farmId === farmId && latest.current.work.selectedFarm?.role === 'owner'
      && latest.current.asset.id === assetId && latest.current.asset.version === version;
    try {
      const session = await onReauthenticate(expected, active);
      if (active()) setReturnedToken(session.token);
    } catch (error) { if (mounted.current) work.setError(error); }
    finally { verificationActive.current = false; if (mounted.current) setVerifying(false); }
  }

  const ready = mode === 'password' || mode === 'managed_mfa' && returnedToken === work.session.token;
  const fields: FormField[] = [
    selectField('mode', options(language, ['read_only', 'control']), true),
    ...commissioningChecks.map(key => ({ key, type: 'boolean' as const })),
    textField('evidence', true, { multiline: true, maxLength: 5000 }),
    ...(mode === 'password' ? [{ key: 'password', type: 'password' as const, required: true }] : []),
  ];
  return <>
    {!intentReady && !intentLoading ? <><Notice error text={c(language, 'commissioning_auth_unavailable')} /><Button secondary title={textFor(language).retry} onPress={() => setAttempt(value => value + 1)} /></> : null}
    {intent ? <Notice text={c(language, 'commissioningPendingIntent')} /> : null}
    {mode === 'managed_mfa' ? <>
      <Notice text={c(language, returnedToken === work.session.token ? 'commissioningOnesaReturned' : 'commissioningOnesaHint')} />
      <Button testID="commissioning-verify-onesa" title={c(language, 'verifyWithOnesa')} busy={verifying} disabled={!work.online} onPress={() => { void verify(); }} />
    </> : !mode ? <>
      <Notice text={checking ? textFor(language).loading : c(language, 'commissioning_auth_unavailable')} />
      <Button secondary title={textFor(language).retry} disabled={checking || !work.online} onPress={() => setAttempt(value => value + 1)} />
    </> : null}
    {/* Keep this Form mounted: verification never resets its values or request UUID. */}
    <Form work={work} language={language} hint={textFor(language).equipmentHint} fields={fields} disabled={!ready || !intentReady || checking || verifying}
      reviewReset={reviewReset}
      onReview={() => reviewedAsset.review(latest.current.asset.version)}
      retainedAttempt={intent ? { id: intent.id, values: commissioningValues(intent) } : undefined}
      submit={async body => {
        if (!ready || !intentReady || checking || verifying || work.selectedFarm?.role !== 'owner') throw new Error('commissioning_auth_unavailable');
        const revision = work.repository.farmRevision(work.farmId);
        const attemptId = Crypto.randomUUID(); let pendingRecord: PendingCommissioning | null = null;
        const current = () => mounted.current && latest.current.work.farmId === work.farmId && latest.current.work.selectedFarm?.role === 'owner'
          && revision === work.repository.farmRevision(work.farmId);
        const clear = async (newReview: boolean) => {
          if (!pendingRecord) return;
          await work.repository.removePreferenceIf(intentKey, pendingRecord);
          if (current()) { retained.current = null; setIntent(null); if (newReview) { const values = commissioningValues(pendingRecord.intent); reviewedAsset.settle(); setReviewReset(previous => ({ revision: previous.revision + 1, values })); } }
        };
        try {
          return await submitCommissioning({
            retained: retained.current, proposed: () => newCommissioningIntent(body, reviewedAsset.version),
            persist: async value => {
              if (!current()) throw new Error('onesa_reauthentication_cancelled');
              pendingRecord = { attemptId, intent: value };
              await work.repository.setPreference(intentKey, pendingRecord);
              if (!current()) throw new Error('onesa_reauthentication_cancelled');
              retained.current = value; setIntent(value);
            },
            send: value => work.api.request(`${farmPath(work, `/assets/${asset.id}`)}/commissioning`, 'POST', {
              ...value, ...(mode === 'password' && { password: body.password }), confirmed: true,
            }),
            clear, cleanupError: error => { if (current()) work.setError(error); },
          });
        } catch (error) {
          if (mounted.current && error instanceof ApiError && error.code === 'fresh_mfa_required') setReturnedToken(null);
          throw error;
        }
      }} onSaved={async () => { reviewedAsset.settle(); await onSaved(); }} />
  </>;
}
