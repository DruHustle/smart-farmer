import { accountInitials } from './lib/account-initials';
import {lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {flushSync} from 'react-dom';
import {Auth} from './Auth';
import {centralLogoutDestination, demoPage, demoPagePath, demoPages, destination, pagePath} from './lib/destination';
import {DemoBar} from './components/DemoBar';
import {AccountDeletion} from './pages/AccountDeletion';
import {ViewerOverview} from './pages/ViewerOverview';
import {catalog, errorLabel, label, languageOptions, readLanguage, translatedNotice} from './locales';
import {ApiError, request, jsonBody, uploadRecord} from './lib/api';
import {displayTime} from './lib/time';
import {accountingDataAfterRoleChange} from './lib/accounting-intent';
import {drainOutbox, queueRecords} from './lib/sync';
import {Context, type Page} from './context';
import {emptyFarmData, type Farm, type FarmData, type Lang, type OutboxItem} from './types';
import type {FarmVault} from './lib/vault';
import {BrandLockup, Field, Icon} from './components/ui';
import {Today, Tasks, Incidents, SyncPage, More} from './pages/Work';
import {RecordActivity} from './pages/Record';
import {Equipment} from './pages/Equipment';
import {Locations, Weather, Notifications, FarmSettings} from './pages/Operations';
import {Maintenance} from './pages/AssetOperations';
import {FinancialReports} from './pages/Finance';
import {allPages} from './lib/resources';
import {Security} from './pages/Security';
import {People} from './pages/People';
import {Forum} from './pages/Forum';

const emptySubscribe = () => () => {};
const Accounting = lazy(() => import('./pages/Accounting').then(module => ({default: module.Accounting})));
const FarmTools = lazy(() => import('./pages/FarmTools'));
const Projects = lazy(() => import('./pages/Projects').then(module => ({default: module.Projects})));
const Market = lazy(() => import('./pages/Commerce').then(module => ({default: module.Market})));
const Services = lazy(() => import('./pages/Commerce').then(module => ({default: module.Services})));
const StockPage = lazy(() => import('./pages/Stock').then(module => ({default: module.StockPage})));
const noSnapshot = () => null;
/** The sample farm in memory. `main.tsx` passes it only for the demo address; the API client answers from it. */
export type Demo = {vault: FarmVault; setLanguage: (language: Lang) => void};
export function App({demo}: {demo?: Demo}) {
  const [vault, setVault] = useState<FarmVault | null>(demo?.vault ?? null);
  const [projectTarget, setProjectTarget] = useState('');
  const [accountingTarget, setAccountingTarget] = useState<{farmId: string; userId: string; invoiceId: string} | null>(null);
  const snapshot = useSyncExternalStore(vault?.subscribe ?? emptySubscribe, vault?.snapshot ?? noSnapshot);
  const [uploadProgress, setUploadProgress] = useState<Record<string, number>>({});
  const [language, setLanguage] = useState<Lang>(() => readLanguage(localStorage.getItem('smart-farmer-language')));
  const [online, setOnline] = useState(navigator.onLine || Boolean(demo)); const [page, showPage] = useState<Page>(() => demo ? demoPage(location.search) : destination(location).page); const [recordProject, setRecordProject] = useState<string | null>(null); const [notice, setNotice] = useState(''); const [busy, setBusy] = useState(false); const synchronising = useRef(false); const pendingSync = useRef({requested:false,includeMedia:false});
  function setPage(next: Page) {
    if (demo && !demoPages.includes(next)) {setNotice(t.demo_account_required); return;}
    const path = demo ? demoPagePath(next) : pagePath(next);
    if (path !== location.pathname + location.search) history.pushState(null, '', path);
    setProjectTarget('');
    showPage(next);
    window.scrollTo(0, 0);
  }
  useEffect(() => {
    const restore = () => {showPage(demo ? demoPage(location.search) : destination(location).page); setRecordProject(null); setProjectTarget('');};
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [demo]);
  const lang = language === 'en' ? 'en' : snapshot?.language ?? language, t = catalog[lang];
  const farm = snapshot?.farms.find(f => f.id === snapshot.currentFarmId) ?? snapshot?.farms[0];
  const farmId = farm?.id ?? '';
  const farmData = snapshot?.data[farmId] ?? emptyFarmData();
  const manager = farm?.role === 'owner' || farm?.role === 'manager';
  const viewer = farm?.role === 'viewer';
  useEffect(() => {document.documentElement.lang = lang; localStorage.setItem('smart-farmer-language', lang);}, [lang]);
  // The sample farm needs no connection.
  useEffect(() => {if (demo) return; const update = () => setOnline(navigator.onLine); window.addEventListener('online', update); window.addEventListener('offline', update); return () => {window.removeEventListener('online', update); window.removeEventListener('offline', update);};}, [demo]);
  const call = useCallback(async <T,>(path: string, options: RequestInit = {}): Promise<T> => {
    if (!vault) throw new ApiError('unauthorized', 401);
    try {return await request<T>(path, vault.snapshot().identity.token, options);} catch (error) {if (error instanceof ApiError && error.status === 401 && error.message === 'unauthorized') await vault.mutate(next => {next.requiresAuth = true;}); throw error;}
  }, [vault]);
  const refresh = useCallback(async () => {
    if (!vault || !navigator.onLine && !demo) return;
    const farms = await call<{items: Farm[]}>('/v1/farms');
    const previous = vault.snapshot().currentFarmId;
    const current = farms.items.find(f => f.id === previous) ?? farms.items[0];
    await vault.mutate(next => {
      const lostFinancialRole = next.farms.some(old => ['owner', 'manager'].includes(old.role) && !farms.items.some(f => f.id === old.id && ['owner', 'manager'].includes(f.role)));
      const oldRoles = new Map(next.farms.map(f => [f.id, f.role]));
      if (current) delete next.newFarmRequest;
      next.farms = farms.items; next.currentFarmId = current?.id ?? ''; next.membershipsChecked = true;
      for (const id of Object.keys(next.data)) {
        const membership = farms.items.find(f => f.id === id);
        if (!membership || membership.role === 'viewer') {delete next.data[id]; continue;}
        if (oldRoles.get(id) !== membership.role) {
          const retained = accountingDataAfterRoleChange(next.data[id], oldRoles.get(id), membership.role);
          if (retained) next.data[id] = retained; else delete next.data[id];
          continue;
        }
        if (!['owner', 'manager'].includes(membership.role)) {
          delete next.data[id].report; delete next.data[id].resources;
          next.data[id].bookings = [];
          next.data[id].activities = next.data[id].activities.filter(a => a.kind !== 'cost');
          for (const events of Object.values(next.data[id].events)) for (const event of events) {delete event.metadata.costAllocations; delete event.metadata.amount; delete event.metadata.currency;}
          next.data[id].stock = next.data[id].stock.map(({unit_cost: _cost, currency: _currency, ...stock}) => stock);
        }
      }
      // Seller financial state is refreshed separately; discard it immediately on a role change.
      if (lostFinancialRole) next.orders = undefined;
      for (const item of next.outbox) if (!farms.items.some(f => f.id === item.farmId && f.role !== 'viewer')) {item.status = 'failed'; item.error = 'forbidden';}
    });
    if (!current || current.role === 'viewer') return;
    const base = `/v1/farms/${current.id}`;
    const keys: Array<'projects' | 'activities' | 'tasks' | 'stock' | 'incidents' | 'members' | 'assets' | 'bookings'> = ['projects', 'activities', 'tasks', 'stock', 'incidents', 'members', 'assets', ...(['owner', 'manager'].includes(current.role) ? ['bookings' as const] : [])];
    const responses = await Promise.allSettled(keys.map(key => allPages<unknown>(call, `${base}/${key}`).then(items => ({items}))));
    if (responses.some(r => r.status === 'rejected' && r.reason instanceof ApiError && r.reason.status === 401)) throw new ApiError('unauthorized', 401);
    await vault.mutate(next => {
      if (next.farms.find(membership => membership.id === current.id)?.role !== current.role) return;
      const data = next.data[current.id] ?? emptyFarmData();
      data.partial = [];
      responses.forEach((result, index) => {const key = keys[index]; if (result.status === 'fulfilled') Object.assign(data, {[key]: result.value.items}); else data.partial!.push(key);});
      if (!data.partial.length) data.syncedAt = new Date().toISOString();
      next.data[current.id] = data;
    });
  }, [vault, call, demo]);
  const sync = useCallback(async (includeMedia = false) => {
    if (demo) return refresh();
    if (!vault || !navigator.onLine) return; if (synchronising.current) {pendingSync.current.requested=true; pendingSync.current.includeMedia ||= includeMedia; return;}
    if (vault.snapshot().requiresAuth) return;
    if (new Date(vault.snapshot().identity.expiresAt).getTime() <= Date.now()) {
      await vault.mutate(next => {next.requiresAuth = true;});
      return;
    }
    synchronising.current = true;
    try {
      await drainOutbox(vault, (entry, payload) => entry.mediaId ? uploadRecord(entry.path, vault.snapshot().identity.token, payload, percent => setUploadProgress(old => ({...old, [entry.id]: percent}))) : call(entry.path, jsonBody(payload, entry.method)), includeMedia);
      if (!vault.snapshot().requiresAuth) await refresh();
    } catch (error) {setNotice(errorLabel(t, error));} finally {synchronising.current = false; const pending=pendingSync.current; pendingSync.current={requested:false,includeMedia:false}; if(pending.requested&&navigator.onLine) void sync(pending.includeMedia);}
  }, [vault, call, refresh, t, demo]);
  useEffect(() => {if (vault && online) void sync(vault.snapshot().preferences?.automaticMedia ?? false);}, [vault, online, sync]);
  useEffect(() => {if (!vault || !online || demo) return; const timer = setInterval(() => void sync(vault.snapshot().preferences?.automaticMedia ?? false), 60_000); return () => clearInterval(timer);}, [vault, online, sync, demo]);
  // The demo never says "saved": a change lives in this tab until the page is loaded again.
  const outcome = (message: string) => demo && [t.saved, t.queued].includes(message) ? t.demoChanged : message;
  async function run(action: () => Promise<void>, success = ''): Promise<boolean> {setBusy(true); setNotice(''); try {await action(); if (success) setNotice(outcome(success)); return true;} catch (error) {setNotice(errorLabel(t, error)); return false;} finally {setBusy(false);}}
  async function enqueue(entry: Omit<OutboxItem, 'status' | 'attempts' | 'createdAt'> | Array<Omit<OutboxItem, 'status' | 'attempts' | 'createdAt'>>) {
    if (!vault) throw new Error('unauthorized');
    const entries = Array.isArray(entry) ? entry : [entry];
    if (demo) {
      // No queue: the sample farm answers at once, and a refusal is shown to the person who asked.
      for (const item of entries) await call(item.path, jsonBody(item.payload, item.method));
      await vault.mutate(next => {delete next.data[farmId]?.activityDrafts;});
      await refresh();
      setNotice(t.demoChanged);
      return;
    }
    await queueRecords(vault, entries);
    setNotice(t.queued);
    // Online, the record usually leaves the outbox at once; say so instead of promising a later sync.
    if (navigator.onLine) void sync(vault.snapshot().preferences?.automaticMedia ?? false).then(() => {
      const ids = new Set(entries.map(item => item.id));
      if (!vault.snapshot().outbox.some(item => ids.has(item.id))) setNotice(current => current === t.queued ? t.saved : current);
    });
  }
  async function changeLanguage(value: Lang) {
    setNotice(current => translatedNotice(current, lang, value));
    setLanguage(value);
    if (demo) {
      // Sample texts follow the chosen language; lists that were already read are read again.
      demo.setLanguage(value);
      await demo.vault.mutate(next => {if (value !== 'en') next.language = value; for (const data of Object.values(next.data)) {data.resources = {}; data.events = {};}});
      return refresh();
    }
    // English is a browser preference. Keep the account's language for existing clients and server documents.
    if (!vault || value === 'en') return;
    await vault.mutate(next => {next.language = value;});
    if (navigator.onLine) {try {await call('/v1/me', jsonBody({language: value}, 'PATCH'));} catch (error) {setNotice(errorLabel(catalog[value], error));}}
  }
  async function logout() {
    if (!vault) return;
    const result = navigator.onLine
      ? await request<{sharedLogout?:string} | undefined>('/v1/sessions/current?scope=onesa', vault.snapshot().identity.token, {method:'DELETE'}).catch(() => undefined)
      : undefined;
    await vault.mutate(next => {next.requiresAuth = true;});
    flushSync(() => {
      setVault(null); setNotice(''); setPage('today'); setRecordProject(null);
    });
    const url = centralLogoutDestination(result?.sharedLogout, location.origin);
    if (url) location.replace(url);
  }
  function lock() {setVault(null); setNotice(''); setRecordProject(null);}
  if (!vault || !snapshot) return <Auth language={language} onLanguage={setLanguage} onLogin={v => {setVault(v); setLanguage(current => current === 'en' ? current : v.snapshot().language); showPage(destination(location).page); setNotice('');}}/>;
  const joinFarmForm = <form className="form-grid" aria-label={t.join} onSubmit={async e => {
    e.preventDefault();
    if (busy || !online || snapshot.requiresAuth) return;
    const form = e.currentTarget;
    const token = String(new FormData(form).get('token') ?? '').trim();
    await run(async () => {
      await call('/v1/invitations/accept', jsonBody({token}));
      form.reset();
      await refresh();
    }, t.saved);
  }}>
    <Field label={t.invitationToken}><input name="token" required autoComplete="off" spellCheck={false}/></Field>
    <button className="primary" disabled={!online || busy || snapshot.requiresAuth}>{t.join}</button>
  </form>;
  const navigation = viewer ? [] : ['today', 'farm', 'market', 'services', 'forum', 'more'] as const;
  const navPage = ['stock', 'tasks', 'equipment', 'people', 'reports', 'accounting', 'incidents', 'sync', 'security', 'notifications', 'weather', 'maintenance', 'locations', 'settings', 'sensors', 'market-prices', 'support', 'trials', 'growing-systems', 'advisor', 'basic-phone'].includes(page) ? 'more' : page;
  return <div className={demo ? 'app-shell demo-shell' : 'app-shell'}>{demo && <DemoBar t={t} page={page} notice={notice} onDismiss={() => setNotice('')}/>}<header className="app-header"><BrandLockup/><div className="header-actions">{!demo && <span className="current-user" title={snapshot.identity.username}><span className="account-avatar" aria-hidden="true">{accountInitials(snapshot.identity.username)}</span><span className="account-display-name">{snapshot.identity.username}</span></span>}<select className="language-select" aria-label={t.language} value={lang} onChange={e => void changeLanguage(e.target.value as Lang)}>{languageOptions.map(({value, name}) => <option key={value} value={value}>{name}</option>)}</select>{!demo && <button className="icon-button" title={t.lock} aria-label={t.lock} onClick={lock}><Icon name="lock" size={18}/></button>}</div></header>
    <aside className="desktop-nav"><div className="farm-identity"><span className="eyebrow">{t.farm}</span><strong>{farm?.name ?? (snapshot.membershipsChecked ? t.join : t.loading)}</strong><small>{farm ? label(t, farm.role) : ''}</small></div><nav aria-label={t.mainNavigation}>{navigation.map(item => <button key={item} className={navPage === item ? 'selected' : ''} aria-current={navPage === item ? 'page' : undefined} onClick={() => setPage(item)}><Icon name={item}/>{t[item]}<Icon name="chevron" size={15}/></button>)}</nav>{!demo && <div className="sidebar-bottom"><Icon name="lock" size={16}/><small>{t.privacy}</small></div>}</aside>
    <main className="workspace"><div className="workspace-toolbar"><div className="farm-switch"><Icon name="farm" size={18}/><select aria-label={t.farm} value={farmId} disabled={busy || !snapshot.farms.length} onChange={e => {const id = e.target.value; void run(async () => {await vault.mutate(next => {next.currentFarmId = id;}); await refresh();});}}>{snapshot.farms.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select></div><div className="toolbar-actions">{!viewer && !!farm && page !== 'account-deletion' && farmData.projects.length > 0 && recordProject === null && page !== 'market' && page !== 'services' && page !== 'accounting' && page !== 'forum' && <button className="record-fab" onClick={() => setRecordProject('')}><Icon name="plus" size={21}/><span>{t.record}</span></button>}{!viewer && !demo && <button className={`sync-pill ${online ? '' : 'offline'}`} onClick={() => setPage('sync')}><span className={`status-dot ${online ? 'on' : ''}`}/>{online ? t.connected : t.offline}{snapshot.outbox.length > 0 && <strong>{snapshot.outbox.length}</strong>}</button>}</div></div>
      {!viewer && !demo && <div className="sync-caption"><span>{farmData.syncedAt ? `${t.synced}: ${displayTime(farmData.syncedAt, lang, farm?.timezone ?? 'Africa/Harare')}` : t.neverSynced}</span><button className="text-button" disabled={!online || busy} onClick={() => void run(refresh)}><Icon name="sync" size={14}/>{t.refresh}</button></div>}
      {!viewer && (!online || !!farmData.partial?.length) && <p className="notice subtle" role="status">{!online ? t.offlineOnlyRecords : t.limitedSync}</p>}
      {snapshot.requiresAuth && <div className="notice warning"><span>{t.sessionExpired}</span><button className="text-button" onClick={lock}>{t.signIn}</button></div>}
      {notice && !demo && <div className="notice" role="status"><span>{notice}</span><button className="icon-button" aria-label={t.close} onClick={() => setNotice('')}><Icon name="close" size={16}/></button></div>}
      {busy && !demo && <div className="working-line" role="status">{t.working}</div>}
      {page === 'account-deletion' ? <AccountDeletion key={snapshot.identity.userId} call={call} t={t} online={online} onBack={() => setPage('more')}/> : viewer ? <ViewerOverview key={`${snapshot.identity.userId}:${farm.id}`} farm={farm} lang={lang} t={t} call={call} online={online && !snapshot.requiresAuth} accountDeletion={() => setPage('account-deletion')} logout={() => void logout()}>{joinFarmForm}</ViewerOverview> : farm ? <Context.Provider key={`${farm.id}:${farm.role}${demo ? `:${lang}` : ''}`} value={{snapshot, vault, farm, data: farmData, t, lang, online, uploadProgress, busy, manager, call, run, refresh, enqueue, sync, notice, demo: Boolean(demo), opens: next => !demo || demoPages.includes(next), navigate: (nextPage, options) => {setAccountingTarget(options?.invoiceId ? {farmId: farm.id, userId: snapshot.identity.userId, invoiceId: options.invoiceId} : null); setPage(nextPage); if (options?.projectId) setProjectTarget(options.projectId);}, record: id => setRecordProject(id ?? ''), notify: message => setNotice(outcome(message))}}>
        <Suspense fallback={<p role="status">{t.loading}</p>}>
          {page === 'farm' && <Projects key={projectTarget} initial={projectTarget}/>}
          {page === 'stock' && <StockPage/>}
          {page === 'market' && <Market/>}
          {page === 'services' && <Services/>}
        </Suspense>
        {page === 'today' && <Today/>}{page === 'tasks' && <Tasks/>}{page === 'incidents' && <Incidents/>}{page === 'reports' && <FinancialReports/>}{page === 'accounting' && <Suspense fallback={<p role="status">{t.loading}</p>}><Accounting initialInvoiceId={accountingTarget?.farmId === farm.id && accountingTarget.userId === snapshot.identity.userId ? accountingTarget.invoiceId : undefined}/></Suspense>}{page === 'equipment' && <Equipment/>}{page === 'security' && <Security/>}{page === 'people' && <People/>}{page === 'locations' && <Locations/>}{page === 'weather' && <Weather/>}{page === 'notifications' && <Notifications/>}{page === 'maintenance' && <Maintenance/>}{page === 'settings' && <FarmSettings/>}{page === 'more' && <More onLogout={() => void logout()} onLock={lock}/>} {page === 'sync' && <SyncPage/>}
        {page === 'forum' && <Forum/>}
        {['sensors','market-prices','support','trials','growing-systems','advisor','basic-phone'].includes(page) && <Suspense fallback={<p role="status">{t.loading}</p>}><FarmTools page={page}/></Suspense>}
        {recordProject !== null && <RecordActivity key={farm.id + ":" + farm.role + ":" + recordProject} initialProject={recordProject} onClose={() => setRecordProject(null)}/>}
      </Context.Provider> : snapshot.membershipsChecked && !snapshot.requiresAuth ? <section className="panel">
        <h1>{t.firstFarmTitle}</h1><p>{t.firstFarmIntro}</p>
        <form className="form-grid first-farm" aria-label={t.createFirstFarm} noValidate onSubmit={e => {
          e.preventDefault();
          if (!online || busy) return;
          const name = String(new FormData(e.currentTarget).get('farmName') ?? '').trim();
          void run(async () => {
            if (!name || name.length > 100) throw new Error('invalid_input');
            await vault.mutate(next => {next.newFarmRequest ??= {id: crypto.randomUUID(), name};});
            const intent = vault.snapshot().newFarmRequest!;
            const result = await call<{id: string}>('/v1/farms', jsonBody(intent));
            if (!result?.id) throw new Error('invalid_response');
            await refresh();
          }, t.saved);
        }}>
          <h2>{t.createFirstFarm}</h2>
          <Field label={t.farmName}><input name="farmName" defaultValue={snapshot.newFarmRequest?.name} readOnly={!!snapshot.newFarmRequest} required maxLength={100}/></Field>
          <button className="primary" disabled={!online || busy}>{snapshot.newFarmRequest ? t.retry : t.createFirstFarm}</button>
        </form>
        <div className="first-farm join-farm"><h2>{t.join}</h2><p>{t.noFarmMembership}</p>{joinFarmForm}</div>
        <button className="text-button" onClick={() => setPage('account-deletion')}>{t.deletionTitle}</button>
        <button className="text-button" onClick={() => void logout()}>{t.logout}</button>
      </section> : <div className="loading-card"><Icon name="leaf" size={30}/><p>{online ? t.loading : t.no_saved_data}</p><button onClick={lock}>{t.signIn}</button></div>}
    </main>{!viewer && <nav className="mobile-nav" aria-label={t.mainNavigation}>{navigation.map(item => <button key={item} className={navPage === item ? 'selected' : ''} aria-current={navPage === item ? 'page' : undefined} onClick={() => setPage(item)}><Icon name={item}/><span>{item === 'services' ? t.navServices : t[item]}</span></button>)}</nav>}</div>;
}
