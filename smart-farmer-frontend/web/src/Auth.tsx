import {AppAvailability} from "./components/AppAvailability";
import {useEffect, useRef, useState, type FormEvent} from 'react';
import type {Lang, SessionIdentity, Snapshot} from './types';
import {catalog, errorLabel, languageOptions} from './locales';
import {apiOrigin, request, jsonBody} from './lib/api';
import {hasSavedFarmPasswordRecords, Vault} from './lib/vault';
import {nativeReturnLink} from './lib/native-return';
import {beginOnesa, finishOnesa, type OnesaConfig} from './lib/onesa';
import {emailUnconfirmed} from './lib/browser-transaction';
import {demoPath, destination, pagePath, registrationReturn, signInHash, registrationUrl, rememberRegistration, takeRegistration, type Page} from './lib/destination';
import {PublicPreview} from './components/PublicPreview';
import {GuestMarket} from './components/GuestMarket';
import {guestTabs, isGuestTab, type GuestTab} from './lib/preview';
import {hasOffers} from './lib/public-offers';
import {BrandLockup, Field, Icon} from './components/ui';
type Mode = 'signIn' | 'register' | 'join' | 'recover' | 'offlineUnlock';
// Script-driven scrolling must honour the reduced-motion preference like CSS does.
const scrollMotion = (): ScrollBehavior => matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
export function Auth({language, onLanguage, onLogin}: {language: Lang; onLanguage: (lang: Lang) => void; onLogin: (vault: Vault) => void}) {
  const [mode, setMode] = useState<Mode>('signIn'); const [busy, setBusy] = useState(false); const [message, setMessage] = useState(''); const t = catalog[language];
  const accountLanguage = language === 'en' ? 'sn' : language;
  const [createdAccount, setCreatedAccount] = useState<{username: string; password: string; recoveryCode: string} | null>(null);
  const [challenge, setChallenge] = useState<{username: string; password: string; initial: Snapshot} | null>(null);

  const [nativeLink, setNativeLink] = useState<string | null>(null);
  const [onesa, setOnesa] = useState<OnesaConfig | null>(null);
  const [localCredentials, setLocalCredentials] = useState(false);
  const [savedFarmRecords, setSavedFarmRecords] = useState(false);
  const [configFailure, setConfigFailure] = useState(false);
  const [configAttempt, setConfigAttempt] = useState(0);
  // Highlight the feature a shared link or earlier action was heading for (never the default home route).
  const [target, setTarget] = useState<Page | null>(() => {const d = destination(location); return d.path !== '/' && d.page !== 'account-deletion' ? d.page : null;});
  // Guests may browse public market and service offers; a shared listing link opens straight into it.
  const [guestTab, setGuestTab] = useState<GuestTab | null>(() => {const page = destination(location).page; return isGuestTab(page) ? page : null;});
  // Browsing is offered only for a public list that has something in it.
  const [offers, setOffers] = useState<readonly GuestTab[]>([]);
  const [sharedListing] = useState(() => new URLSearchParams(location.search).get('listing'));
  // A shared listing or a market/services link opens with the public offers in view.
  const guestSection = useRef(Boolean(new URLSearchParams(location.search).get('listing')) || isGuestTab(destination(location).page));
  const signInCard = useRef<HTMLElement>(null);
  // The demo's Sign in button arrives here with this hash; it starts sign-in once, like a click on Sign in.
  const arrivedToSignIn = useRef(location.hash === signInHash);
  const afterLogin = useRef(onLogin);
  const words = useRef(t);
  afterLogin.current = onLogin;
  words.current = t;
  useEffect(() => {
    let active = true;
    void hasSavedFarmPasswordRecords(apiOrigin).then(found => {
      if (active) setSavedFarmRecords(found);
    }).catch(() => { /* Storage may be unavailable in private browsing. */ });
    return () => {active = false;};
  }, []);
  useEffect(() => {
    let mounted = true;
    if (location.pathname === '/auth/onesa/callback') {
      const callback = new URL(location.href);
      history.replaceState(null, '', '/');
      const native = nativeReturnLink(callback);
      if (native) {
        if (emailUnconfirmed(callback)) setMessage(words.current.signInEmailUnconfirmed);
        setNativeLink(native);
        return;
      }
      setBusy(true);
      void finishOnesa(callback).then(vault => {if (mounted) afterLogin.current(vault);})
        .catch(error => {if (mounted) setMessage(errorLabel(words.current,error));})
        .finally(() => {if (mounted) setBusy(false);});
    }
    return () => { mounted = false; };
  }, []);
  useEffect(() => {
    let active = true;
    const reload = () => setConfigAttempt(attempt => attempt + 1);
    window.addEventListener('online', reload);
    void request<(OnesaConfig | {enabled:false}) & {local_credentials?:boolean}>('/v1/onesa/config').then(config => {
      if (!active) return;
      const local = config.local_credentials === true && ['localhost','127.0.0.1','[::1]'].includes(location.hostname);
      setLocalCredentials(local);
      setConfigFailure(!('issuer' in config) && !local);
      setOnesa('issuer' in config ? config : null);
    }).catch(() => {if (active) {setOnesa(null); setLocalCredentials(false); setConfigFailure(true);}});
    return () => {active = false; window.removeEventListener('online', reload);};
  }, [configAttempt]);

  useEffect(() => {
    if (!onesa || location.pathname !== registrationReturn) return;
    const path = takeRegistration(sessionStorage) ?? '/';
    history.replaceState(null, '', path);
    setBusy(true);
    void beginOnesa(onesa, accountLanguage).catch(error => {
      setBusy(false);
      setMessage(errorLabel(words.current, error));
    });
  }, [onesa, accountLanguage]);

  useEffect(() => {
    if (!arrivedToSignIn.current || !onesa && !localCredentials && !configFailure) return;
    arrivedToSignIn.current = false;
    // signInFor puts the address without the hash in the history, so Back shows this page and does not start again.
    signInFor(location.pathname + location.search);
  }, [onesa, localCredentials, configFailure]);

  useEffect(() => {
    // Signing in comes first on a slow connection, so the lists are asked once its settings are here.
    if (!onesa && !localCredentials && !configFailure) return;
    let active = true;
    for (const tab of guestTabs) void hasOffers(tab).then(found => {if (active && found) setOffers(old => [...new Set([...old, tab])]);});
    return () => {active = false;};
  }, [onesa, localCredentials, configFailure]);

  useEffect(() => {
    if (!guestTab || !guestSection.current) return;
    guestSection.current = false;
    document.getElementById('guest-market')?.scrollIntoView({block: 'start', behavior: scrollMotion()});
  }, [guestTab]);
  function browse(tab: GuestTab) {
    history.replaceState(null, '', pagePath(tab));
    guestSection.current = true;
    setGuestTab(tab);
  }

  // A preview action keeps the visitor's goal: sign-in stores this route and returns to it.
  function openFeature(page: Page) {signInFor(pagePath(page));}
  function signInFor(path: string) {
    if (busy) return;
    history.replaceState(null, '', path);
    const page = destination(location).page;
    setTarget(page);
    setMessage('');
    if (onesa && mode !== 'offlineUnlock') {
      setBusy(true);
      void beginOnesa(onesa, accountLanguage).catch(error => {setBusy(false); setMessage(errorLabel(t, error));});
      return;
    }
    signInCard.current?.scrollIntoView({block: 'center', behavior: scrollMotion()});
    signInCard.current?.querySelector<HTMLElement>('input, a, button')?.focus();
  }

  async function signIn(username: string, password: string) {
    const identity = await request<SessionIdentity>('/v1/sessions', '', jsonBody({username, password}));
    const initial: Snapshot = {version: 1, identity, farms: [], currentFarmId: '', data: {}, outbox: [], language: identity.language};
    try {
      onLogin(await Vault.unlock(apiOrigin, username, password, initial));
    } catch (error) {
      if (!(error instanceof Error && error.message === 'saved_data_locked')) throw error;
      setCreatedAccount(null);
      setChallenge({username, password, initial});
    }
  }

  async function continueAfterRegistration() {
    if (!createdAccount || busy) return;
    setBusy(true);
    setMessage('');
    try {
      await signIn(createdAccount.username, createdAccount.password);
    } catch (error) {
      setMessage(errorLabel(t, error));
    } finally {
      setBusy(false);
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const invalid = [...e.currentTarget.elements].find(element => element instanceof HTMLInputElement && !element.validity.valid) as HTMLInputElement | undefined; if (invalid) {setMessage(t.invalid_input); invalid.focus(); return;} const form = new FormData(e.currentTarget); const username = String(form.get('username') ?? '').trim().toLowerCase(), password = String(form.get('password') ?? ''); setBusy(true); setMessage('');
    try {
      if (mode === 'offlineUnlock') {
        const vault = await Vault.unlock(apiOrigin, username, password);
        if (vault.snapshot().requiresAuth) throw new Error('unauthorized');
        onLogin(vault); return;
      }
      if (!localCredentials) throw new Error('onesa_sign_in_required');
      if (mode === 'recover') {await request('/v1/recover', '', jsonBody({username, password, recoveryCode: String(form.get('recoveryCode'))})); setMessage(t.recovered); setMode('signIn'); return;}
      if (mode === 'register' || mode === 'join') {
        const created = mode === 'register'
          ? await request<{recoveryCode: string}>('/v1/register', '', jsonBody({username, password, language: accountLanguage, farmName: String(form.get('farmName'))}))
          : await request<{recoveryCode: string}>('/v1/invitations/accept', '', jsonBody({username, password, language: accountLanguage, token: String(form.get('invitationToken')).trim()}));
        setCreatedAccount({username, password, recoveryCode: created.recoveryCode});
        return;
      }
      await signIn(username, password);
    } catch (error) {setMessage(errorLabel(t, error));} finally {setBusy(false);}
  }
  const hostedSignIn = !localCredentials && mode === 'signIn', deleting = destination(location).page === 'account-deletion';
  // One Sign in button: in the opening bar, or beside the explanation for someone who came to delete an account.
  const signInButton = mode !== 'offlineUnlock' && onesa ? <button type="button" className="primary onesa-signin" disabled={busy} onClick={() => {
    setBusy(true); void beginOnesa(onesa, accountLanguage).catch(error => {setBusy(false); setMessage(errorLabel(t, error));});
  }}>{t.signIn}</button> : hostedSignIn && !configFailure ? <button type="button" className="primary onesa-signin" disabled aria-busy="true">{t.signIn}</button> : null;
  const exploreDemo = <a className="primary explore-demo" href={demoPath}>{t.exploreDemo}<Icon name="chevron" size={18}/></a>;
  const accountLinks: Mode[] = localCredentials ? ['join', 'recover'] : [];
  if (mode === 'offlineUnlock' && !localCredentials) accountLinks.push('signIn');
  if (mode !== 'offlineUnlock' && savedFarmRecords) accountLinks.push('offlineUnlock');
  if (nativeLink) return <main className="auth-screen"><section className="auth-card"><h1><BrandLockup/></h1>{message && <p className="notice error" role="alert">{message}</p>}<a className="primary" href={nativeLink}>{t.returnToApp}</a></section></main>;
  if (createdAccount) return <div className="auth-screen"><main className="recovery-screen"><BrandLockup/><section className="auth-card"><h1>{t.recoveryCode}</h1><p>{t.keepCode}</p><div className="secret-result"><code>{createdAccount.recoveryCode}</code></div><p className="muted small">{t.recoveryHint}</p>{message && <p className="notice error" role="alert">{message}</p>}<button className="primary" disabled={busy} onClick={() => void continueAfterRegistration()}>{busy ? t.working : t.savedCode}</button></section></main></div>;
  if (challenge) return <div className="auth-screen"><main className="recovery-screen"><BrandLockup/><section className="auth-card"><h1>{t.recoverDrafts}</h1><p className="muted">{t.recoveryArchiveHint}</p><form className="form-grid" onSubmit={async e => {e.preventDefault(); const previous = String(new FormData(e.currentTarget).get('previousPassword')); setBusy(true); setMessage(''); try {const v = await Vault.recover(apiOrigin, challenge.username, challenge.password, challenge.initial, previous); onLogin(v);} catch (error) {setMessage(errorLabel(t, error));} finally {setBusy(false);}}}><Field label={t.previousPassword}><input name="previousPassword" type="password" required autoComplete="current-password"/></Field><button className="primary" disabled={busy}>{t.recoverDrafts}</button><button type="button" className="secondary" disabled={busy} onClick={() => {setBusy(true); void Vault.recover(apiOrigin, challenge.username, challenge.password, challenge.initial).then(onLogin).catch(error => setMessage(errorLabel(t, error))).finally(() => setBusy(false));}}>{t.freshCache}</button>{message && <p className="notice error" role="alert">{message}</p>}</form></section></main></div>;
  return <div className="auth-screen"><div className="auth-hero"><div className="field-hero-photo" aria-hidden="true"/><header className="auth-top"><BrandLockup href="/"/><nav className="auth-section-links" aria-label={t.previewNavigation}><a href="#features">{t.previewFeatures}</a><a href="#mobile-apps">{t.previewMobileApps}</a></nav><Field label={t.language}><select aria-label={t.language} value={language} onChange={e => onLanguage(e.target.value as Lang)}>{languageOptions.map(({value, name}) => <option key={value} value={value}>{name}</option>)}</select></Field>{!deleting && signInButton}</header>
    <main className="auth-main"><section className="auth-intro"><h1>{t.welcome}</h1><p>{t.intro}</p>{!hostedSignIn && !deleting && exploreDemo}</section>
      <section className={hostedSignIn ? 'auth-card hero-signin' : 'auth-card'} ref={signInCard}>{localCredentials && <div className="auth-tabs"><button type="button" className={mode === 'signIn' ? 'selected' : ''} onClick={() => {setMode('signIn'); setMessage('');}}>{t.signIn}</button><button type="button" className={mode === 'register' ? 'selected' : ''} onClick={() => {setMode('register'); setMessage('');}}>{t.register}</button></div>}
        <h2>{t[mode]}</h2>{deleting && <div className="notice deletion-notice"><strong>{t.deletionTitle}</strong><p>{t.deletionInfo}</p></div>}
        {mode !== 'offlineUnlock' && configFailure && <p className="hero-status" role="status">{t.onesa_unavailable} <button type="button" className="text-button" onClick={() => setConfigAttempt(n => n + 1)}>{t.retry}</button></p>}{mode === 'offlineUnlock' && <p className="muted">{t.offlineUnlockHint}</p>}{mode === 'recover' && <p className="muted">{t.recoveryHint}</p>}
        {deleting ? signInButton : hostedSignIn && exploreDemo}
        {!localCredentials && mode !== 'offlineUnlock' && (onesa?.signup === true
            ? <button type="button" className="text-button" disabled={busy} onClick={() => {
                setBusy(true);
                void beginOnesa(onesa,accountLanguage,true).catch(error => {setBusy(false);setMessage(errorLabel(t,error));});
              }}>{t.createOnesaAccount}</button>
            : <a href={registrationUrl('user')} onClick={() => rememberRegistration(sessionStorage, new URL(location.href))}>{t.createOnesaAccount}</a>)}
        {!localCredentials && mode !== 'offlineUnlock' && message && <p className="notice error" role="alert">{message}</p>}
        {(localCredentials || mode === 'offlineUnlock') && <form noValidate onSubmit={submit} className="form-grid" aria-label={t[mode]}><Field label={t.username}><input name="username" required minLength={3} maxLength={80} pattern="[A-Za-z0-9._\-]+" autoComplete="username" autoCapitalize="none" spellCheck={false}/></Field>
          {mode === 'join' && <Field label={t.invitationToken}><input name="invitationToken" required autoComplete="off" spellCheck={false}/></Field>}
          {mode === 'recover' && <Field label={t.recoveryCode}><input name="recoveryCode" required autoComplete="off" spellCheck={false}/></Field>}
          <Field label={mode === 'recover' ? t.newPassword : t.password} hint={mode === 'offlineUnlock' ? undefined : t.passwordHint}><input name="password" type="password" required minLength={12} maxLength={128} autoComplete={mode === 'register' || mode === 'recover' || mode === 'join' ? 'new-password' : 'current-password'}/></Field>
          {mode === 'register' && <Field label={t.farmName}><input name="farmName" required maxLength={100} placeholder="Lawfield Farm"/></Field>}
          {message && <p className="notice error" role="alert">{message}</p>}<button className="primary" disabled={busy}>{busy ? t.working : mode === 'offlineUnlock' ? t.offlineUnlock : t.continue}<Icon name="chevron" size={18}/></button>
        </form>}{accountLinks.length > 0 && <div className="auth-links">{accountLinks.map(item => <button type="button" key={item} className="text-button" onClick={() => {setMode(item); setMessage('');}}>{t[item]}</button>)}</div>}
      </section></main></div>
    <section className="harvest-example" aria-labelledby="sample-harvest">
      <div className="guide-copy"><img src="/images/smart-farmer-avatar.webp" width="56" height="56" alt="" loading="lazy"/><div><h2 id="sample-harvest">{t.harvestExample}</h2><p>{t.harvestExampleDetail}</p></div></div>
      <dl className="sample-record"><div><dt>{t.project}</dt><dd>{t.sampleMaizeField}</dd></div><div><dt>{t.harvest}</dt><dd>120 kg</dd></div></dl>
    </section>
    <PublicPreview t={t} busy={busy} target={target} offers={offers} onOpen={openFeature} onBrowse={browse}/><AppAvailability heading={t.mobileTitle} comingSoon={t.mobileComingSoon}/>{guestTab && <GuestMarket key={guestTab} t={t} lang={language} tab={guestTab} shared={sharedListing} busy={busy} onTab={browse} onSignIn={signInFor}/>}
    <footer className="auth-footer">{t.footerLine}{language !== 'en' && <> · {t.translationNote}</>} · <a href="/privacy">Privacy policy</a> · <a href="/community-guidelines">Community guidelines</a> · <a href="/account-deletion">{t.deletionTitle}</a></footer>
  </div>;
}
