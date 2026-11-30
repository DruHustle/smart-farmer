import {useEffect, useRef, useState} from 'react';
import {useFarm} from '../context';
import {errorLabel, label} from '../locales';
import type {Asset} from '../types';
import {apiOrigin, jsonBody} from '../lib/api';
import {beginOnesa, type OnesaConfig} from '../lib/onesa';
import {allowCommissioningReview, buildCommissioningDraft, clearCommissioningDraft, commissioningChecks, commissioningDraft, commissioningMethod, commissioningReview, definiteCommissioningRejection, saveCommissioningDraft, type CommissioningMethod} from '../lib/commissioning';
import {Field, Form, Icon, Submit, formValue} from '../components/ui';

export function AssetCommissioning({asset}: {asset: Asset}) {
  const {farm, data, snapshot, vault, t, online, busy, call, run, refresh, notify} = useFarm();
  const [initial] = useState(() => commissioningDraft(data, asset.id));
  const [open, setOpen] = useState(!!initial);
  const [attempt, setAttempt] = useState(0);
  const [auth, setAuth] = useState<{token: string; method?: CommissioningMethod; pending?: boolean; failed?: boolean}>();
  const [failure, setFailure] = useState('');
  const [conflict, setConflict] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [defaults, setDefaults] = useState(initial);
  const [lockedReview, setLockedReview] = useState(commissioningReview(data, asset.id)?.submitted ?? false);
  const requestId = useRef(initial?.id ?? crypto.randomUUID());
  const reviewVersion = useRef(initial?.version);
  const mounted = useRef(true);
  const verifying = useRef(false);
  const token = snapshot.identity.token;
  const method = auth?.token === token ? auth.method : undefined;
  const ready = !!method && online && !auth?.pending && !auth?.failed;
  const currentVersion = Number((asset as Asset & {version?: number}).version);
  useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  useEffect(() => {
    if (!open || !online) return;
    let active = true;
    // Keep this account's review mounted while its authority is refreshed.
    // Submission remains disabled until the current read succeeds.
    setAuth(previous => ({token, method: previous?.token === token ? previous.method : undefined, pending: true}));
    void call<{id: string; commissioningReauthentication: unknown}>('/v1/me').then(me => {
      if (me.id !== snapshot.identity.userId) throw new Error('unauthorized');
      const value = commissioningMethod(me.commissioningReauthentication);
      if (active) setAuth({token, method: value});
    }).catch(() => {if (active) setAuth(previous => ({token, method: previous?.token === token ? previous.method : undefined, failed: true}));});
    return () => {active = false;};
  }, [open, online, token, snapshot.identity.userId, call, attempt]);

  const stillCurrent = () => mounted.current && navigator.onLine &&
    !vault.snapshot().requiresAuth && vault.snapshot().identity.token === token && vault.snapshot().currentFarmId === farm.id &&
    vault.snapshot().farms.find(item => item.id === farm.id)?.role === 'owner';
  const review = (form: FormData) => {
    const saved = commissioningReview(vault.snapshot().data[farm.id], asset.id);
    return saved?.submitted ? saved.payload : buildCommissioningDraft(form, requestId.current, Number(reviewVersion.current));
  };
  const latestVersion = () => Number((vault.snapshot().data[farm.id]?.assets.find(item => item.id === asset.id) as (Asset & {version?: number}) | undefined)?.version);
  async function verify(form: HTMLFormElement) {
    if (verifying.current) return;
    verifying.current = true;
    setFailure('');
    try {await run(async () => {
      if (!stillCurrent()) throw new Error('unauthorized');
      if (!ready || method !== 'managed_mfa') throw new Error('onesa_unavailable');
      const config = await call<OnesaConfig>('/v1/onesa/config');
      if (!stillCurrent()) throw new Error('unauthorized');
      const draft = review(new FormData(form));
      await saveCommissioningDraft(vault, farm, asset.id, draft);
      reviewVersion.current = draft.version;
      await beginOnesa(config, snapshot.identity.language, false,
        {userId: snapshot.identity.userId, origin: apiOrigin}, stillCurrent);
    });} finally {verifying.current = false;}
  }
  async function submit(form: FormData, element: HTMLFormElement) {
    setFailure(''); setConflict(false);
    const earlierUncertain = commissioningReview(vault.snapshot().data[farm.id], asset.id)?.submitted ?? false;
    const ok = await run(async () => {
      if (!online) throw new Error('online_required');
      if (!stillCurrent() || !ready || !method) throw new Error('unauthorized');
      const draft = review(form);
      // Retain the original review and id through verification or a lost response.
      await saveCommissioningDraft(vault, farm, asset.id, draft, true);
      setLockedReview(true);
      reviewVersion.current = draft.version;
      if (!stillCurrent()) throw new Error('unauthorized');
      try {
        const receipt = await call<{id: string}>(`/v1/farms/${farm.id}/assets/${asset.id}/commissioning`,
          jsonBody({...draft, confirmed: true, ...(method === 'password' ? {password: formValue(form, 'password')} : {})}));
        if (receipt?.id !== draft.id) throw new Error('invalid_response');
      } catch (error) {
        const definite = definiteCommissioningRejection(error, earlierUncertain, draft);
        if (definite) await allowCommissioningReview(vault, farm.id, asset.id, draft.id);
        if (mounted.current) {
          if (definite) setLockedReview(false);
          setFailure(errorLabel(t, error)); setConflict(definite && error instanceof Error && (error.message === 'version_conflict' || earlierUncertain));
        }
        throw error;
      }
      await clearCommissioningDraft(vault, farm.id, asset.id, draft.id);
      try {await refresh();} catch {notify(t.limitedSync);}
      requestId.current = crypto.randomUUID(); reviewVersion.current = latestVersion();
    }, t.saved);
    if (ok && mounted.current) {element.reset(); setDefaults(undefined); setLockedReview(false); setFormKey(value => value + 1);}
  }
  async function startReview() {
    await run(async () => {
      if (!stillCurrent() || !ready || !conflict) throw new Error('unauthorized');
      await refresh();
      if (!stillCurrent()) throw new Error('unauthorized');
      const version = latestVersion();
      if (!Number.isSafeInteger(version) || version < 1) throw new Error('invalid_input');
      await clearCommissioningDraft(vault, farm.id, asset.id, requestId.current);
      requestId.current = crypto.randomUUID(); reviewVersion.current = version;
      setDefaults(undefined); setLockedReview(false); setConflict(false); setFailure(''); setFormKey(value => value + 1);
    });
  }
  return <details className="form-disclosure" open={open} onToggle={event => {
    if (event.currentTarget.open && reviewVersion.current === undefined) reviewVersion.current = currentVersion;
    setOpen(event.currentTarget.open);
  }}>
    <summary><Icon name="plus"/><span>{t.commissioning}</span></summary>
    <div className="form-body">
      {!ready && <><p role="status">{!online ? t.online_required : auth?.token === token && auth.failed ? t.onesa_unavailable : t.loading}</p>
        {online && auth?.token === token && auth.failed && <button type="button" className="secondary" disabled={busy} onClick={() => setAttempt(value => value + 1)}>{t.retry}</button>}</>}
      {method &&
        <Form key={formKey} onSubmit={submit}>
          {method === 'managed_mfa' && <><p className="muted">{t.commissioningOnesaHint}</p>
            <button type="button" className="secondary" disabled={busy || !ready} onClick={event => {const form = event.currentTarget.form; if (form) void verify(form);}}>{t.verifyWithOnesa}</button></>}
          {lockedReview && <p role="status">{t.commissioning_pending_review}</p>}
          <fieldset className="form-grid" disabled={lockedReview}>
          <Field label={t.mode}><select name="mode" defaultValue={defaults?.mode ?? 'read_only'}>
            {['read_only', 'control'].map(value => <option key={value} value={value}>{label(t, value)}</option>)}
          </select></Field>
          {commissioningChecks.map(key => <label className="check-label" key={key}><input name={key} type="checkbox" defaultChecked={defaults?.checks[key] ?? false}/>{label(t, key)}</label>)}
          <Field label={t.testEvidence}><textarea name="evidence" required minLength={20} maxLength={5000} defaultValue={defaults?.evidence ?? ''}/></Field>
          </fieldset>
          {method === 'password' && <Field label={t.password}><input name="password" type="password" required autoComplete="current-password"/></Field>}
          <label className="check-label"><input name="confirmed" type="checkbox" required/>{t.confirm}</label>
          {failure && <p className="notice error" role="alert">{failure}</p>}
          {conflict && <button className="secondary" type="button" disabled={busy || !ready} onClick={() => void startReview()}>{t.newCommissioningReview}</button>}
          <Submit disabled={!ready || conflict}/>
          {!online && <small>{t.online_required}</small>}
        </Form>}
    </div>
  </details>;
}
