import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NetworkStateType, useNetworkState } from 'expo-network';
import { createCoalescedRefresh } from './refresh-coordinator';
import { ApiError, createApi } from './api';
import { allPages } from './product';
import { filesToSend, pauseBeforeTry } from './outbox';
import { LocalRepository } from './repository';
import { Synchronizer } from './sync';
import { clearReminders, enableReminders, scheduleTaskReminders } from './reminders';
import { isAccountLanguage } from './language';
import type { Activity, Asset, Attachment, Farm, FarmSnapshot, Language, Member, Mutation, Project, Session, Stock, Task } from './types';

type Items<T> = { items: T[] };
export function useWorkspace(session: Session, repository: LocalRepository, language: Language, onExpired: () => void) {
  const api = useMemo(() => createApi(session.origin, session.token), [session.origin, session.token]);
  const synchronizer = useMemo(() => new Synchronizer(repository, api), [repository, api]);
  const network = useNetworkState();
  const online = network.isConnected === true && network.isInternetReachable !== false;
  const wifi = network.type === NetworkStateType.WIFI;
  const [farmsLoaded, setFarmsLoaded] = useState(false);
  const [farms, setFarms] = useState<Farm[]>([]);
  const [farmId, setFarmId] = useState('');
  const [snapshot, setSnapshot] = useState<FarmSnapshot | null>(null);
  const [mutations, setMutations] = useState<Mutation[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  // Refreshes, syncs and online actions can overlap. busy ends with the last of them, so none of
  // them can switch a button back on while the request behind that button still runs.
  const [running, setRunning] = useState(0);
  const busy = running > 0;
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  const [dataSaver, setDataSaverState] = useState(true);
  const [reminders, setRemindersState] = useState(false);
  const [progress, setProgress] = useState<{ id: string; percent: number } | null>(null);
  const alive = useRef(true);
  const currentFarm = useRef('');
  const currentFarms = useRef<Farm[]>([]);
  const settings = useRef({ dataSaver, reminders, language, online, busy, wifi });
  settings.current = { dataSaver, reminders, language, online, busy, wifi };
  const refreshQueue = useRef(createCoalescedRefresh());
  const ready = useRef(false);
  const sendNext = useRef<{ filesOf: string; sent: (() => void)[] } | null>(null);

  const reportError = useCallback((value: unknown) => {
    if (!alive.current) return;
    setError(value);
    if (value instanceof ApiError && value.status === 401) onExpired();
  }, [onExpired]);

  const reloadLocal = useCallback(async (id = currentFarm.current) => {
    if (!id || !alive.current) return;
    const revision = repository.farmRevision(id);
    const [queued, files] = await Promise.all([repository.mutations(id), repository.attachments(id)]);
    if (alive.current && currentFarm.current === id && revision === repository.farmRevision(id)) { setMutations(queued); setAttachments(files); }
  }, [repository]);

  async function download(farm: Farm) {
    const base = `/v1/farms/${farm.id}`;
    const revision = repository.farmRevision(farm.id);
    const current = () => alive.current && revision === repository.farmRevision(farm.id)
      && currentFarms.current.some(item => item.id === farm.id && item.role === farm.role);
    const [projects, tasks, activities, stock, members, assets] = await Promise.all([
      allPages<Project>(api, `${base}/projects`), allPages<Task>(api, `${base}/tasks`),
      allPages<Activity>(api, `${base}/activities`), allPages<Stock>(api, `${base}/stock`),
      allPages<Member>(api, `${base}/members`), allPages<Asset>(api, `${base}/assets`),
    ]);
    if (!current()) return;
    const next: FarmSnapshot = { farm, projects, tasks, activities, stock, members, assets, syncedAt: new Date().toISOString() };
    await repository.saveSnapshot(next);
    if (!current() || currentFarm.current !== farm.id) return;
    setSnapshot(next);
    if (settings.current.reminders) await scheduleTaskReminders(next.tasks.filter(task => task.assignee_id === session.userId), settings.current.language);
  }

  /** quiet: nobody asked for this try, so it speaks up only when something needs a person. */
  async function flush(id: string, { media = !settings.current.dataSaver || settings.current.wifi, quiet = false } = {}) {
    if (!id) return;
    const result = await synchronizer.flush(id, {
      media, unasked: quiet,
      onProgress: (mediaId, percent) => { if (alive.current) setProgress({ id: mediaId, percent }); },
    });
    if (!alive.current) return;
    if (result.unauthorized) { onExpired(); return; }
    if (result.accepted && currentFarm.current === id) {
      const revision = repository.farmRevision(id);
      const cached = await repository.snapshot(id);
      if (cached && alive.current && currentFarm.current === id && revision === repository.farmRevision(id)
        && currentFarms.current.some(farm => farm.id === id && farm.role === cached.farm.role)) setSnapshot(cached);
    }
    await reloadLocal(id);
    setProgress(null);
    // A lost connection asks nothing of the person: what waits here goes out by itself.
    if (result.failed && (result.review || !quiet) && currentFarm.current === id) setNotice(result.review ? 'conflictHint' : 'savedLocally');
    return result;
  }

  async function refresh() {
    if (!alive.current || !ready.current) return;
    setRunning(count => count + 1); setError(null);
    try {
      await refreshQueue.current(async () => {
        if (!alive.current || !ready.current) return;
        try {
          const result = await api.request<Items<Farm>>('/v1/farms');
          if (!alive.current) return;
          setFarmsLoaded(true);
          const revoked = currentFarms.current.filter(previous => !result.items.some(farm => farm.id === previous.id && farm.role === previous.role));
          if (revoked.some(previous => previous.id === currentFarm.current)) {
            setFarmId(''); setSnapshot(null); setMutations([]); setAttachments([]); setNotice(''); setProgress(null);
          }
          await Promise.all(revoked.map(previous => repository.revokeFarm(previous.id)));
          await repository.setPreference('farms', result.items);
          currentFarms.current = result.items; setFarms(result.items);
          const selected = result.items.find(farm => farm.id === currentFarm.current) || result.items[0];
          if (!selected) { currentFarm.current = ''; setFarmId(''); setSnapshot(null); return; }
          currentFarm.current = selected.id; setFarmId(selected.id);
          await repository.setPreference('selectedFarm', selected.id);
          const pendingLanguage = await repository.preference<unknown>('languageToSync');
          if (isAccountLanguage(pendingLanguage)) await api.request('/v1/me', 'PATCH', { language: pendingLanguage });
          if (pendingLanguage !== null) await repository.setPreference('languageToSync', null);
          if (selected.role === 'viewer') return;
          const resultSync = await flush(selected.id);
          if (resultSync?.unauthorized || !alive.current) return;
          await download(selected);
        } catch (value) { reportError(value); }
      });
    } finally {
      if (alive.current) setRunning(count => count - 1);
    }
  }

  async function selectFarm(id: string) {
    if (id === currentFarm.current) return;
    const farm = currentFarms.current.find(value => value.id === id);
    if (!farm) return;
    currentFarm.current = id; setFarmId(id); setSnapshot(null); setMutations([]); setAttachments([]); setError(null); setNotice(''); setProgress(null);
    const revision = repository.farmRevision(id);
    await repository.setPreference('selectedFarm', id);
    const cached = await repository.snapshot(id);
    if (!alive.current || currentFarm.current !== id || revision !== repository.farmRevision(id)) return;
    if (cached?.farm.role === farm.role) setSnapshot(cached);
    await reloadLocal(id);
    if (settings.current.online && currentFarm.current === id) await refresh();
  }

  async function sync(forceMedia = false) {
    if (!alive.current) return;
    // Work saved while the farm is still loading goes out as soon as that ends, and its files too if they were asked for.
    if (settings.current.busy) {
      const next = sendNext.current ??= { filesOf: '', sent: [] };
      if (!forceMedia) return;
      next.filesOf = currentFarm.current;
      // Whoever sends files reads the list of them afterwards.
      return new Promise<void>(resolve => { next.sent.push(resolve); });
    }
    if (!settings.current.online) { setError(new Error('onlineRequired')); return; }
    // A failed first membership request leaves no selected farm to flush.
    // Sync must still let this account reload its memberships and invitations.
    if (!currentFarm.current || currentFarms.current.some(farm => farm.id === currentFarm.current && farm.role === 'viewer')) { await refresh(); return; }
    setRunning(count => count + 1); setError(null);
    try {
      const id = currentFarm.current;
      const result = await flush(id, forceMedia ? { media: true } : {});
      const farm = currentFarms.current.find(item => item.id === id);
      if (farm && !result?.unauthorized) await download(farm);
    } catch (value) { reportError(value); }
    finally { if (alive.current) { setRunning(count => count - 1); setProgress(null); } }
  }

  useEffect(() => {
    const next = sendNext.current;
    if (busy || !next) return;
    sendNext.current = null;
    const files = Boolean(next.filesOf) && next.filesOf === currentFarm.current;
    void (settings.current.online || files ? sync(files) : Promise.resolve()).then(() => next.sent.forEach(resolve => resolve()));
  }, [busy]);

  // On a weak signal the phone can say that it is online while nothing gets through, and nothing tells it when that ends.
  // So waiting work is tried again while the app is open, after half a minute at first and every eight minutes in the end.
  // A server in trouble gets the longest pause at once. A try ends with the first change that does not get through: a dead
  // connection costs one request, or a file and one small request. Files wait for Wi-Fi.
  const [tries, setTries] = useState(0);
  const pause = online ? pauseBeforeTry(tries, mutations, wifi ? attachments : []) : undefined;
  useEffect(() => {
    if (pause === undefined) { setTries(0); return; }
    const timer = setTimeout(() => { void tryAgain().finally(() => setTries(count => count + 1)); }, pause);
    return () => clearTimeout(timer);
  }, [pause, tries]);

  async function tryAgain() {
    if (!alive.current || settings.current.busy) return;
    setRunning(count => count + 1);
    try {
      const id = currentFarm.current;
      const result = await flush(id, { media: settings.current.wifi, quiet: true });
      const farm = currentFarms.current.find(item => item.id === id);
      // The signal is back, so the farm is loaded again too, and an earlier message about the connection goes.
      if (farm && (result?.accepted || result?.mediaUploaded)) {
        setError(null);
        // The files of these records have not been tried yet off Wi-Fi. Without data saving they go now.
        if (!settings.current.wifi && !settings.current.dataSaver) await flush(id, { quiet: true });
        await download(farm);
      }
    } catch (value) { reportError(value); }
    finally { if (alive.current) setRunning(count => count - 1); }
  }

  /** background: a read whose own screen shows that it is loading. It does not make the workspace busy. */
  async function onlineAction(action: () => Promise<void>, { background = false }: { background?: boolean } = {}) {
    if (!settings.current.online) { setError(new Error('onlineRequired')); return false; }
    if (!background) setRunning(count => count + 1);
    setError(null); setNotice('');
    try { await action(); return true; } catch (value) { reportError(value); return false; }
    finally { if (alive.current && !background) setRunning(count => count - 1); }
  }

  async function setDataSaver(value: boolean) { await repository.setPreference('dataSaver', value); setDataSaverState(value); }
  async function setReminders(value: boolean) {
    try {
      if (value) { await enableReminders(); if (snapshot) await scheduleTaskReminders(snapshot.tasks.filter(task => task.assignee_id === session.userId), language); }
      else await clearReminders();
      await repository.setPreference('reminders', value); setRemindersState(value);
    } catch (value) { reportError(value); }
  }

  useEffect(() => {
    alive.current = true;
    void (async () => {
      const [cached, selected, saver, alerts] = await Promise.all([
        repository.preference<Farm[]>('farms'), repository.preference<string>('selectedFarm'),
        repository.preference<boolean>('dataSaver'), repository.preference<boolean>('reminders'),
      ]);
      if (!alive.current) return;
      currentFarms.current = cached || []; setFarms(currentFarms.current);
      setDataSaverState(saver !== false); setRemindersState(alerts === true);
      const chosen = currentFarms.current.find(farm => farm.id === selected) || currentFarms.current[0];
      if (chosen) {
        currentFarm.current = chosen.id; setFarmId(chosen.id);
        const saved = await repository.snapshot(chosen.id);
        if (alive.current && currentFarm.current === chosen.id && saved?.farm.role === chosen.role) setSnapshot(saved);
        await reloadLocal(chosen.id);
      }
      ready.current = true;
      await refresh();
    })().catch(reportError);
    return () => { alive.current = false; };
  }, [repository]);

  useEffect(() => { if (online && ready.current) void refresh(); }, [online]);
  useEffect(() => {
    // English affects this device's UI; it must not overwrite the account's content language.
    if (!isAccountLanguage(language)) return;
    void repository.setPreference('languageToSync', language).then(async () => {
      if (settings.current.online && alive.current) {
        await api.request('/v1/me', 'PATCH', { language });
        await repository.setPreference('languageToSync', null);
      }
    }).catch(reportError);
  }, [language, repository]);

  const selectedFarm = farms.find(farm => farm.id === farmId);
  // The note follows what is still on this phone: the record goes first, and its photos and voice notes may wait for Wi-Fi.
  const shownNotice = notice !== 'savedLocally' || mutations.some(item => item.state === 'pending') ? notice
    : !filesToSend(attachments, mutations).some(file => file.activityId) ? 'saved' : dataSaver && !wifi ? 'savedFilesWait' : notice;
  return { api, repository, session, farms, farmsLoaded, farmId, selectedFarm, snapshot, mutations, attachments, busy, online, network,
    error, setError: reportError, notice: shownNotice, setNotice, progress, dataSaver, setDataSaver, reminders, setReminders,
    selectFarm, reloadLocal, refresh, sync, onlineAction, canManage: selectedFarm?.role === 'owner' || selectedFarm?.role === 'manager' };
}
export type Workspace = ReturnType<typeof useWorkspace>;
