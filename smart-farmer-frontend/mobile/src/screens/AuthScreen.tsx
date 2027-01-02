import React, { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Linking, Platform, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as ScreenCapture from 'expo-screen-capture';
import Opening, { OpeningButton } from '../Opening';
import { openingTheme } from '../palette';
import { openOnesa, redeemOnesa, registerOnesa, registrationReturn, resumeRegistration, type OnesaConfig } from '../onesa';
import { DemoLink } from '../DemoLink';
import { PolicyLink } from '../PolicyLink';
import { createApi, isLocalApiHost } from '../api';
import {readPublicOnesaConfig} from '../onesa-config';
import {traceSession} from '../session-transition';
import { errorText, textFor } from '../i18n';
import { accountLanguage, languageOptions } from '../language';
import type { Language, Session } from '../types';
import { Button, Card, Choice, FarmerBrand, Field, KeyboardDismissButton, Notice, styles } from '../ui';

export function AuthScreen({ origin, language, onLanguage, onSession }: { origin: string; language: Language; onLanguage: (language: Language) => void; onSession: (session: Session) => Promise<void> }) {
  const t = textFor(language);
  const [mode, setMode] = useState<'signIn' | 'register' | 'join' | 'recover'>('signIn');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [farmName, setFarmName] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [receipt, setReceipt] = useState<{ code: string; session?: Session } | null>(null);
  const [recoveringUsername, setRecoveringUsername] = useState('');
  const submitting = useRef(false);
  const [portal, setPortal] = useState<{origin: string; config: OnesaConfig} | null>(null);
  const onesa = portal?.origin === origin ? portal.config : null;
  const [localOrigin, setLocalOrigin] = useState<string | null>(null);
  const allowLocal = localOrigin === origin;
  const [configFailed, setConfigFailed] = useState(false);
  const [configAttempt, setConfigAttempt] = useState(0);
  const [registrationReturned, setRegistrationReturned] = useState(false);
  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;
  useEffect(() => {
    let mounted = true;
    setPortal(null); setLocalOrigin(null); setConfigFailed(false);
    void readPublicOnesaConfig(origin, () => mounted).then(config => {
      if (!mounted) return;
      const local = __DEV__ && config.local_credentials === true && isLocalApiHost(new URL(origin).hostname);
      if (local) setLocalOrigin(origin);
      if ('issuer' in config && typeof config.issuer === 'string' && config.clientId && config.callback) {
        setPortal({origin, config});
      } else if (!local) setConfigFailed(true);
    }).catch(() => { if (mounted) setConfigFailed(true); });
    return () => { mounted = false; };
  }, [origin, configAttempt]);

  useEffect(() => {
    let mounted = true, returning = false;
    const handle = async (url: string | null | undefined) => {
      if (!mounted) return;
      if (url === registrationReturn) {
        setRegistrationReturned(true);
        return;
      }
      if (!url?.startsWith('smartfarmer://onesa/callback?') || returning) return;
      traceSession('onesa_callback','fallback');
      returning = true;
      setBusy(true);
      try {const session = await redeemOnesa(url,origin); if (mounted && session) await onSessionRef.current(session);}
      catch (err) {if (mounted) setError(err);}
      finally {returning=false;if (mounted) setBusy(false);}
    };
    // The authentication session owns login callbacks. Verification can reopen
    // the registration link from outside that session.
    const subscription = Linking.addEventListener('url', ({url}) => {
      if (url === registrationReturn) void handle(url);
    });
    void Linking.getInitialURL().then(handle).catch(() => {});
    return () => { mounted = false; subscription.remove(); };
  }, [origin]);

  useEffect(() => {
    if (!registrationReturned || !onesa || busy || submitting.current) return;
    setRegistrationReturned(false);
    submitting.current = true;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        if (!await resumeRegistration(origin)) return;
        const session = await openOnesa(origin, onesa, language);
        if (session) await onSessionRef.current(session);
      } catch (err) { setError(err); }
      finally { submitting.current = false; setBusy(false); }
    })();
  }, [registrationReturned, onesa, busy, origin, language]);

  useEffect(() => {
    if (!receipt) return;
    void ScreenCapture.preventScreenCaptureAsync('recovery-code').catch(() => undefined);
    return () => { void ScreenCapture.allowScreenCaptureAsync('recovery-code').catch(() => undefined); };
  }, [receipt]);

  async function submit() {
    if (!allowLocal || submitting.current) return;
    if (!receipt && (!username.trim() || password.length < 12 || (mode === 'register' && !farmName.trim()) || ((mode === 'join' || mode === 'recover') && !code.trim()))) { setError(new Error('required')); return; }
    submitting.current = true;
    setBusy(true); setError(null);
    try {
      const api = createApi(origin);
      if (receipt?.session) { await onSession(receipt.session); return; }
      if (!receipt && (mode === 'register' || mode === 'join')) {
        const account = mode === 'register'
          ? await api.request<{ recoveryCode: string }>('/v1/register', 'POST', { username: username.trim(), password, farmName: farmName.trim(), language: accountLanguage(language) })
          : await api.request<{ recoveryCode: string }>('/v1/invitations/accept', 'POST', { token: code.trim(), username: username.trim(), password, language: accountLanguage(language) });
        // The account exists now. Show the single-use credential even if the next request fails.
        setUsername(username.trim()); setPassword(password); setMode('signIn'); setRecoveringUsername('');
        setReceipt({ code: account.recoveryCode }); setCode('');
        return;
      }
      if (mode === 'recover') {
        await api.request('/v1/recover', 'POST', { username: username.trim(), recoveryCode: code.trim(), password });
        setMode('signIn'); setRecoveringUsername(username.trim().toLowerCase()); setCode('');
      }
      const identity = await api.request<Omit<Session, 'origin'>>('/v1/sessions', 'POST', { username: username.trim(), password, deviceName: `Onesa Farmer · ${Platform.OS}` });
      const session: Session = { ...identity, origin, localFixture: true };
      if (mode === 'recover' || recoveringUsername === identity.username) {
        const renewed = await createApi(origin, session.token).request<{ recoveryCode: string }>('/v1/recovery-codes', 'POST', { password });
        setReceipt({ code: renewed.recoveryCode, session }); setRecoveringUsername(''); setPassword('');
        return;
      }
      await onSession(session);
    } catch (value) { setError(value); } finally { submitting.current = false; setBusy(false); }
  }

  async function createAccount() {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError(null);
    try {
      if (await registerOnesa(origin, 'user')) setRegistrationReturned(true);
    } catch (err) { setError(err); }
    finally { submitting.current = false; setBusy(false); }
  }

  function signIn() {
    if (!onesa || submitting.current) return;
    submitting.current=true; setBusy(true); setError(null);
    void openOnesa(origin,onesa,language).then(async session => { if (session) await onSessionRef.current(session); }).catch(setError).finally(() => {submitting.current=false;setBusy(false);});
  }

  // Customers always meet the opening screen. Only a development build pointed at a local API that
  // offers its own accounts continues to the form below.
  if (!allowLocal) return <Opening art={require('../../assets/opening.jpg')} theme={openingTheme} title={t.welcome} lead={t.intro} note={t.translations}
    lockup={<View style={{ alignSelf: 'stretch', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
      <FarmerBrand tone={{ text: openingTheme.text, product: openingTheme.accent }} />
      <Choice compact icon="language" tone={{ text: openingTheme.text, background: `${openingTheme.ink}B3` }} testID="auth-language" label={t.language} value={language} onChange={onLanguage} closeLabel={t.close} options={languageOptions} />
    </View>}
    links={<PolicyLink language={language} theme={openingTheme}/>}>
    {error ? <Notice testID="auth-error" text={errorText(language, error)} error /> : null}
    {configFailed ? <>
      <Notice error text={t.onesa_unavailable}/>
      <OpeningButton testID="auth-onesa-retry" theme={openingTheme} onPress={() => setConfigAttempt(value => value + 1)}>{t.retry}</OpeningButton>
    </> : onesa ? <OpeningButton testID="auth-onesa" theme={openingTheme} disabled={busy} busy={busy} onPress={signIn}>{t.signIn}</OpeningButton>
      : <OpeningButton theme={openingTheme} disabled busy>{t.loading}</OpeningButton>}
    <OpeningButton kind="secondary" theme={openingTheme} disabled={busy} onPress={() => { void createAccount(); }}>{t.createOnesaAccount}</OpeningButton>
    <DemoLink language={language} theme={openingTheme}/>
  </Opening>;

  return <SafeAreaView style={styles.page}><KeyboardAvoidingView style={styles.page} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}><ScrollView keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.content, { maxWidth: 580, paddingTop: 28 }]}>
    <View style={styles.between}><FarmerBrand /><Choice compact icon="language" testID="auth-language" label={t.language} value={language} onChange={onLanguage} closeLabel={t.close} options={languageOptions} /></View>
    <Text style={styles.title} accessibilityRole="header">{t.welcome}</Text><Text style={styles.muted}>{t.intro}</Text>
    {onesa && <Button testID="auth-onesa" title={t.signIn} disabled={busy} onPress={signIn}/>}
    {error ? <Notice testID="auth-error" text={errorText(language, error)} error /> : null}
    {receipt ? <Card title={t.recoveryCode}><Text style={styles.text}>{t.recoveryCreated}</Text><Text selectable style={[styles.heading, { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' }]}>{receipt.code}</Text><Button testID="auth-continue" title={t.submit} busy={busy} onPress={() => { void submit(); }} /></Card> : <Card title={t[mode]}>
      <Choice label={t.choose} value={mode} onChange={value => { setMode(value); setError(null); setCode(''); setRecoveringUsername(''); }} closeLabel={t.close} options={(['signIn', 'register', 'join', 'recover'] as const).map(value => ({ value, label: t[value] }))} />
      {/* A rapid iOS simulator input event can race React's controlled-value
          reconciliation and revert the native username to its first character.
          The iOS-only disposable local-login field is uncontrolled after
          mounting; onChangeText still captures the entered text for submit.
          Managed Auth0 registration/sign-in never renders this field. */}
      <Field testID="auth-username" label={t.username}
        {...(Platform.OS === 'ios' ? {defaultValue: username} : {value: username})}
        onChangeText={setUsername} autoCapitalize="none" autoCorrect={false}
        autoComplete="off" textContentType="none" importantForAutofill="no" maxLength={80} />
      {/* The isolated iOS __DEV__ local-credentials fixture has no customer
          Keychain enrollment. iOS 26 AutoFill occasionally opens an untouchable
          system Save Password sheet after login on the iPad simulator. Mark the
          fixture password as a code to avoid registering a password-save
          candidate. Production uses hosted Onesa/Auth0 and never enters here. */}
      <Field testID="auth-password" label={t.password} hint={t.passwordHint} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete={Platform.OS === 'ios' ? undefined : 'off'} textContentType={Platform.OS === 'ios' && allowLocal ? 'oneTimeCode' : 'none'} importantForAutofill="no" maxLength={128} />
      {mode === 'register' ? <Field label={t.farmName} value={farmName} onChangeText={setFarmName} maxLength={100} /> : null}
      {mode === 'join' || mode === 'recover' ? <Field label={mode === 'join' ? t.invitationCode : t.recoveryCode} value={code} onChangeText={setCode} autoCapitalize="none" autoCorrect={false} secureTextEntry /> : null}
      <Button testID="auth-submit" title={t.submit} busy={busy} onPress={() => { void submit(); }} />
    </Card>}<Text style={styles.caption}>{t.translations}</Text><PolicyLink language={language}/>
  </ScrollView><KeyboardDismissButton label={t.hideKeyboard} /></KeyboardAvoidingView></SafeAreaView>;
}
