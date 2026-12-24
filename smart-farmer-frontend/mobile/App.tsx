import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Platform, ScrollView, StatusBar, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import * as ScreenCapture from 'expo-screen-capture';
import { useFonts } from 'expo-font';
import { apiOrigin, createApi } from './src/api';
import { errorText, textFor } from './src/i18n';
import { accountLanguage, defaultLanguage, languageOptions } from './src/language';
import { deviceUnlock, forgetSession, openRepository, readLanguage, readSession, saveLanguage, saveSession } from './src/native-storage';
import { clearReminders, endDeviceNotifications } from './src/reminders';
import { clearLocalSession, createSessionGate, traceSession } from './src/session-transition';
import { createSessionWriter, sameAccount, type ReauthenticateSession } from './src/session-reauthentication';
import { openOnesa, type OnesaConfig } from './src/onesa';
import { LocalRepository } from './src/repository';
import type { Language, Session } from './src/types';
import { AuthScreen } from './src/screens/AuthScreen';
import { WorkspaceScreen } from './src/screens/WorkspaceScreen';
import { MotionPreference, Button, Choice, FarmerBrand, Notice, Sheet, styles, useAppearance } from './src/ui';

function observeSignOutPhase(phase: 'entry' | 'session-delete-completed' | 'notification-cleanup-completed' | 'notification-cleanup-failed' | 'local-auth-state-requested'): void {
  try { if (__DEV__) console.info('[native-signout]', phase); } catch { /* Diagnostics must not alter sign-out behavior. */ }
}

function Root() {
  // Runtime loading also updates existing development builds without waiting for
  // another native prebuild. Release builds additionally embed the same file.
  useFonts({ 'LeagueSpartan-Bold': require('./assets/fonts/LeagueSpartan-Bold.ttf') });
  const [language, setLanguage] = useState<Language>(defaultLanguage);
  const languageRef = useRef(language);
  languageRef.current = language;
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef(session); sessionRef.current = session;
  const mounted = useRef(true); const accessRevision = useRef(0);
  const [sessionWriter] = useState(() => createSessionWriter({ save: saveSession, forget: forgetSession }));
  const [repository, setRepository] = useState<LocalRepository | null>(null);
  const [locked, setLocked] = useState(true);
  const [expired, setExpired] = useState(false);
  const accessInvalidated = useRef(false);
  const [starting, setStarting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [sessionGate] = useState(() => createSessionGate(setBusy, traceSession));
  const [error, setError] = useState<unknown>(null);
  const [nativePrompt, setNativePrompt] = useState(false);
  const nativePromptRef = useRef(false);
  const repositories = useRef(new Map<string, LocalRepository>());
  const t = textFor(language);
  let origin = '';
  let configurationError: unknown = null;
  try { origin = apiOrigin(process.env.EXPO_PUBLIC_API_URL, __DEV__); } catch (value) { configurationError = value; }

  const expire = useCallback((token?: string) => {
    if (token && sessionRef.current?.token !== token) return;
    accessRevision.current++;
    accessInvalidated.current = true;
    setExpired(true);
    setLocked(true);
  }, []);

  async function getRepository(value: Session) {
    const key = `${value.origin}\n${value.userId}`;
    let local = repositories.current.get(key);
    if (!local) { local = await openRepository(value); repositories.current.set(key, local); }
    return local;
  }

  useEffect(() => {
    mounted.current = true;
    void (async () => {
      setLanguage(await readLanguage());
      if (origin) {
        const previous = await readSession(origin);
        if (previous) { sessionRef.current = previous; setSession(previous); setExpired(Date.parse(previous.expiresAt) <= Date.now()); }
      }
    })().catch(setError).finally(() => setStarting(false));
    if (Platform.OS === 'ios') void ScreenCapture.enableAppSwitcherProtectionAsync(1).catch(() => undefined);
    // The camera/voice-note flow never writes private files to the public photo library.
    return () => { mounted.current = false; accessRevision.current++; };
  }, []);

  useEffect(() => {
    if (!session) sessionGate.authScreenCommitted();
  }, [session, sessionGate]);

  useEffect(() => {
    if (session) void ScreenCapture.preventScreenCaptureAsync('private-farm').catch(() => undefined);
    else void ScreenCapture.allowScreenCaptureAsync('private-farm').catch(() => undefined);
  }, [Boolean(session)]);

  useEffect(() => {
    let backgroundAt: number | null = null;
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background' && !nativePromptRef.current) backgroundAt = Date.now();
      if (state === 'active') {
        if (session && backgroundAt && Date.now() - backgroundAt >= 30_000) lock();
        backgroundAt = null;
        if (session && Date.parse(session.expiresAt) <= Date.now()) expire(session.token);
      }
    });
    const timer = setInterval(() => { if (session && Date.parse(session.expiresAt) <= Date.now()) expire(session.token); }, 30_000);
    return () => { subscription.remove(); clearInterval(timer); };
  }, [session?.token, expire]);

  function changeLanguage(value: Language) {
    languageRef.current = value;
    setLanguage(value);
    void saveLanguage(value).catch(setError);
    const current = sessionRef.current;
    if (current) { const next = { ...current, language: accountLanguage(value, current.language) }; sessionRef.current = next; setSession(next); void sessionWriter.saveCurrent(() => sessionRef.current).catch(setError); }
  }

  async function authenticated(value: Session) {
    const local = await getRepository(value);
    const next = { ...value, language: accountLanguage(languageRef.current, value.language) };
    // Only the language selector writes the UI preference. A slow sign-in must
    // not overwrite a choice made while the encrypted repository was opening.
    await sessionWriter.save(next);
    accessInvalidated.current = false;
    sessionRef.current = next;
    setSession(next); setRepository(local); setExpired(false); setLocked(false); setError(null);
  }

  const reauthenticate: ReauthenticateSession = async (expected, formActive) => {
    const revision = accessRevision.current;
    const current = () => mounted.current && formActive() && revision === accessRevision.current && !accessInvalidated.current
      && sameAccount(expected, sessionRef.current) && sessionRef.current?.token === expected.token && Date.parse(expected.expiresAt) > Date.now();
    if (nativePromptRef.current || locked || expired || !current()) throw new Error('onesa_reauthentication_cancelled');
    nativeBusy(true);
    let returned: Session | null = null;
    try {
      const config = await createApi(expected.origin).request<OnesaConfig>('/v1/onesa/config');
      if (!config.audience || !config.nativeClientId || !config.issuer || !config.callback) throw new Error('onesa_unavailable');
      if (!current()) throw new Error('onesa_reauthentication_cancelled');
      returned = await openOnesa(expected.origin, config, languageRef.current, { origin: expected.origin, userId: expected.userId });
      const next = { ...returned, language: accountLanguage(languageRef.current, returned.language) };
      // Retain this account's open encrypted repository and mounted forms.
      return await sessionWriter.replace(expected, next, () => sessionRef.current, current, value => {
        const updated = { ...value, language: accountLanguage(languageRef.current, value.language) };
        sessionRef.current = updated; setSession(updated);
      });
    } catch (error) {
      if (returned && returned.token !== sessionRef.current?.token)
        void createApi(returned.origin, returned.token).request('/v1/sessions/current', 'DELETE').catch(() => {});
      throw error;
    } finally { nativeBusy(false); }
  };

  function lock() { accessRevision.current++; setLocked(true); }

  async function unlock() {
    if (!session || expired) return;
    try {
      await sessionGate.run('unlock', async () => {
        setError(null);
        if (!await deviceUnlock(t.unlock, t.cancel)) return;
        const canUnlock = () => !accessInvalidated.current && Date.parse(session.expiresAt) > Date.now();
        if (!canUnlock()) { expire(); return; }
        const local = await getRepository(session);
        if (!canUnlock()) { expire(); return; }
        setRepository(local);
        setLocked(false);
      });
    } catch (value) { setError(value); }
  }

  async function signOut() {
    await sessionGate.run('sign_out', async () => {
      observeSignOutPhase('entry');
      const previous = sessionRef.current;
      lock();
      await clearLocalSession({
        async forgetSession() {
          await sessionWriter.forget();
          observeSignOutPhase('session-delete-completed');
        },
        async clearNotifications() {
          try {
            if (previous) await endDeviceNotifications(previous);
            else await clearReminders();
            observeSignOutPhase('notification-cleanup-completed');
          } catch (error) {
            observeSignOutPhase('notification-cleanup-failed');
            throw error;
          }
        },
        clearState() {
          sessionRef.current = null;
          setSession(null);
          setRepository(null);
          setLocked(true);
          setExpired(false);
          setError(null);
          observeSignOutPhase('local-auth-state-requested');
        },
      }, traceSession);
      if (previous) {
        // Revoke on the server when connected after local access has ended.
        void createApi(previous.origin, previous.token).request('/v1/sessions/current', 'DELETE').catch(() => undefined);
      }
    });
  }

  function requestSignOut() {
    Alert.alert(t.logout, t.switchAccountHint, [{ text: t.cancel, style: 'cancel' }, { text: t.logout, onPress: () => { void signOut().catch(setError); } }]);
  }

  function nativeBusy(value: boolean) { nativePromptRef.current = value; if (mounted.current) setNativePrompt(value); }

  if (starting) return <SafeAreaView style={styles.page}><View style={[styles.content, { paddingTop: 32 }]}><FarmerBrand /><Text style={styles.text}>{t.loading}</Text></View></SafeAreaView>;
  if (configurationError) return <SafeAreaView style={styles.page}><ScrollView contentContainerStyle={styles.content}><FarmerBrand /><Choice label={t.language} closeLabel={t.close} value={language} onChange={changeLanguage} options={languageOptions} /><Notice text={errorText(language, configurationError)} error /></ScrollView></SafeAreaView>;
  // The signed-out screen draws its artwork behind the status bar, so it keeps its own insets.
  if (!session) return <AuthScreen origin={origin} language={language} onLanguage={changeLanguage} onSession={authenticated} />;
  return <SafeAreaView style={styles.page}>
    {repository && !locked && !expired ? <WorkspaceScreen key={`${session.origin}:${session.userId}`} session={session} repository={repository} language={language} onLanguage={changeLanguage} onExpired={() => expire(session.token)} onLogout={requestSignOut} onLock={lock} nativeBusy={nativePrompt} onNativePrompt={nativeBusy} onReauthenticate={reauthenticate} /> : <View style={styles.content}><FarmerBrand /></View>}
    <Sheet title={t.locked} visible={locked || expired} dismissible={false} onClose={() => undefined} closeLabel={t.locked}>
      <Text style={styles.heading}>{session.username}</Text><Text style={styles.text}>{expired ? t.sessionExpired : t.unlockHint}</Text>
      {error ? <Notice text={errorText(language, error)} error /> : null}
      {!expired ? <Button testID="device-unlock" title={t.unlock} busy={busy} onPress={() => { void unlock(); }} /> : null}
      <Button testID="device-reauthenticate" secondary title={t.reauthenticate} busy={busy} onPress={() => { void signOut().catch(setError); }} />
      <Text style={styles.caption}>{t.localPrivacy}</Text>
    </Sheet>
  </SafeAreaView>;
}

export default function App() {
  const scheme = useAppearance();
  return <SafeAreaProvider><MotionPreference><View style={styles.page}><StatusBar barStyle={scheme === 'dark' ? 'light-content' : 'dark-content'} /><Root /></View></MotionPreference></SafeAreaProvider>;
}
