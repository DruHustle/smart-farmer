import React, { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Linking, Platform, ScrollView, Text, View } from 'react-native';
import * as ScreenCapture from 'expo-screen-capture';
import { openOnesa, redeemOnesa, registerOnesa, registrationReturn, resumeRegistration, type OnesaConfig } from '../onesa';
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

  return <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === 'ios' ? 'padding' : undefined}><ScrollView keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.content, { maxWidth: 580, paddingTop: 28 }]}>
    <View style={styles.between}><FarmerBrand /><Choice testID="auth-language" label={t.language} value={language} onChange={onLanguage} closeLabel={t.close} options={languageOptions} /></View>
    <Text style={styles.title} accessibilityRole="header">{t.welcome}</Text><Text style={styles.muted}>{t.intro}</Text>
    {!configFailed && !onesa && !allowLocal && <Text style={styles.muted} accessibilityRole="text">{t.loading}</Text>}
    {configFailed && <Card>
      <Notice error text={t.onesa_unavailable}/>
      <Button testID="auth-onesa-retry" secondary title={t.retry} onPress={() => setConfigAttempt(value => value + 1)}/>
    </Card>}
    {onesa && <Button testID="auth-onesa" title={t.signIn} disabled={busy} onPress={() => {
      if (submitting.current) return;
      submitting.current=true; setBusy(true); setError(null);
      void openOnesa(origin,onesa,language).then(async session => { if (session) await onSessionRef.current(session); }).catch(setError).finally(() => {submitting.current=false;setBusy(false);});
    }}/>}
    {!allowLocal && <Button secondary title={t.createOnesaAccount} disabled={busy} onPress={async () => {
      if (submitting.current) return;
      submitting.current = true; setBusy(true); setError(null);
      try {
        if (await registerOnesa(origin, 'user')) setRegistrationReturned(true);
      } catch (err) { setError(err); }
      finally { submitting.current = false; setBusy(false); }
    }}/>}
    {error ? <Notice testID="auth-error" text={errorText(language, error)} error /> : null}
    {allowLocal && (receipt ? <Card title={t.recoveryCode}><Text style={styles.text}>{t.recoveryCreated}</Text><Text selectable style={[styles.heading, { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' }]}>{receipt.code}</Text><Button testID="auth-continue" title={t.submit} busy={busy} onPress={() => { void submit(); }} /></Card> : <Card title={t[mode]}>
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
    </Card>)}<Text style={styles.caption}>{t.translations}</Text><PolicyLink language={language}/>
  </ScrollView>{allowLocal && <KeyboardDismissButton label={t.hideKeyboard} />}</KeyboardAvoidingView>;
}
