import React, { useEffect, useRef, useState } from 'react';
import { accountInitials } from '../account-initials';
import { KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { errorText, label, textFor } from '../i18n';
import { languageOptions } from '../language';
import { LocalRepository } from '../repository';
import { traceSession } from '../session-transition';
import type { ReauthenticateSession } from '../session-reauthentication';
import { formatFarmTime } from '../time';
import type { Language, Session } from '../types';
import { KeyboardDismissButton, Button, Card, Choice, FarmerBrand, Field, Notice, colors, styles } from '../ui';
import { useWorkspace } from '../use-workspace';
import { useWorkspaceTab } from '../use-workspace-tab';
import { CreateFirstFarm } from './CreateFirstFarm';
import { FarmScreen } from './FarmScreen';
import { AccountDeletion } from './AccountDeletion';
import { MoreScreen } from './MoreScreen';
import { RecordScreen } from './RecordScreen';
import { TodayScreen } from './TodayScreen';
import { ForumScreen } from './ForumScreen';
import { ViewerOverview } from './ViewerOverview';

export function WorkspaceScreen({ session, repository, language, onLanguage, onExpired, onLogout, onLock, nativeBusy, onNativePrompt, onReauthenticate }: { session: Session; repository: LocalRepository; language: Language; onLanguage: (value: Language) => void; onExpired: () => void; onLogout: () => void; onLock: () => void; nativeBusy: boolean; onNativePrompt: (value: boolean) => void; onReauthenticate: ReauthenticateSession }) {
  const { width, fontScale } = useWindowDimensions();
  const tabWidth = Math.max(56 * Math.max(1, fontScale), (width - 16) / 5);
  const [pulling, setPulling] = useState(false);
  const content = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const [invitation, setInvitation] = useState('');
  const insets = useSafeAreaInsets();
  const work = useWorkspace(session, repository, language, onExpired);
  const [tab, setTab] = useWorkspaceTab(repository, work.setError);
  const t = textFor(language);
  const pending = work.mutations.filter(item => item.state !== 'resolved').length;
  const stale = !work.online || !work.snapshot?.syncedAt || Date.now() - Date.parse(work.snapshot.syncedAt) > 15 * 60_000;
  useEffect(() => { content.current?.scrollTo({ y: 0, animated: false }); }, [tab, work.farmId]);
  useEffect(() => { traceSession(`tab_${tab}`, 'committed'); }, [tab]);

  async function joinFarm() {
    let requestStarted = false;
    traceSession('join_action', 'start');
    const joined = await work.onlineAction(async () => {
      requestStarted = true;
      traceSession('join_request', 'start');
      try {
        await work.api.request('/v1/invitations/accept', 'POST', {token: invitation.trim()});
        traceSession('join_request', 'complete');
      } catch (error) { traceSession('join_request', 'failed'); throw error; }
    });
    traceSession('join_action', joined ? 'complete' : requestStarted ? 'failed' : 'blocked');
    if (joined) { setInvitation(''); await work.refresh(); }
  }
  const invitationCard = <Card title={t.join}><Text style={styles.muted}>{t.invitationHint}</Text>
    <Field testID="first-farm-invitation" label={t.invitationCode} value={invitation} onChangeText={setInvitation} secureTextEntry autoCapitalize="none" autoCorrect={false}/>
    <Button testID="first-farm-join" title={t.join} disabled={!invitation.trim() || !work.online || nativeBusy} busy={work.busy}
      onTouchStart={() => traceSession('join_touch', 'start')}
      onTouchEnd={() => traceSession('join_touch', 'complete')}
      onTouchCancel={() => traceSession('join_touch', 'cancelled')}
      onPressIn={() => traceSession('join_press', 'start')}
      onPressOut={() => traceSession('join_press', 'complete')}
      onPress={() => { traceSession('join_press', 'received'); void joinFarm(); }}/>
  </Card>;

  return <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === 'ios' ? 'padding' : 'height'} keyboardVerticalOffset={insets.top}>
    <ScrollView ref={content} keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={pulling} onRefresh={() => {
      if (pulling || nativeBusy) return;
      setPulling(true); void work.refresh().finally(() => setPulling(false));
    }} tintColor={colors.green} />}>
      <View style={styles.between}><View style={{ flexShrink: 1, minWidth: 0 }}><FarmerBrand /><View style={styles.row}><View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID="account-avatar" style={{ width: 32, height: 32, flexShrink: 0, borderRadius: 16, backgroundColor: colors.greenDark, alignItems: 'center', justifyContent: 'center' }}><Text allowFontScaling={false} style={{ color: colors.white, fontSize: 13, fontWeight: '700' }}>{accountInitials(session.username)}</Text></View><Text style={[styles.caption, { flexShrink: 1 }]}>{session.username} · {label(language, work.selectedFarm?.role || '')}</Text></View></View><Choice testID="workspace-language" label={t.language} value={language} onChange={onLanguage} closeLabel={t.close} options={languageOptions} /></View>
      {work.farms.length > 1 ? <Choice label={t.farm} value={work.farmId} onChange={id => { if (!nativeBusy) void work.selectFarm(id).catch(work.setError); }} closeLabel={t.close} options={work.farms.map(farm => ({ value: farm.id, label: farm.name }))} /> : <Text style={styles.label}>{work.selectedFarm?.name || (work.farmsLoaded ? t.noFarm : t.checking)}</Text>}
      <View style={styles.between}><View style={[styles.pill, !work.online && styles.warning]}><Text style={styles.caption}>{work.online ? t.online : t.offline}{pending ? ` · ${pending} ${t.pending}` : ''}</Text></View><Button testID="workspace-sync" secondary title={t.sync} disabled={nativeBusy} busy={work.busy} onPress={() => { void work.sync(); }} /></View>
      {stale && work.snapshot ? <Text style={styles.caption}>{t.stale} · {t.lastSync}: {formatFarmTime(work.snapshot.syncedAt, work.snapshot.farm.timezone, language)}</Text> : null}
      {work.error ? <Notice testID="workspace-error" error text={errorText(language, work.error)} /> : null}
      {work.notice ? <Notice text={label(language, work.notice)} /> : null}
      {!work.farms.length ? <>
        {work.farmsLoaded ? invitationCard : <Text style={styles.muted}>{work.busy ? t.loading : t.neverSynced}</Text>}
        {work.farmsLoaded && <CreateFirstFarm work={work} language={language}/>}
        <AccountDeletion work={work} language={language}/>
        <Button secondary title={t.logout} onPress={onLogout}/>
      </> : work.selectedFarm?.role === 'viewer' ? <ViewerOverview key={work.farmId} work={work} language={language} logout={onLogout} lock={onLock}>{invitationCard}</ViewerOverview> : <React.Fragment key={`${work.farmId}:${work.selectedFarm?.role}`}>
      {tab === 'today' ? <TodayScreen work={work} language={language} onRecord={() => setTab('record')} /> : null}
      {tab === 'farm' ? <FarmScreen work={work} language={language} onNativePrompt={onNativePrompt} /> : null}
      {tab === 'record' ? <RecordScreen onOpenFarm={() => setTab('farm')} work={work} language={language} nativeBusy={nativeBusy} onNativePrompt={onNativePrompt} /> : null}
      {tab === 'forum' ? <ForumScreen work={work} language={language} nativeBusy={nativeBusy} /> : null}
      {tab === 'more' ? <MoreScreen work={work} language={language} onLogout={onLogout} onLock={onLock} onNativePrompt={onNativePrompt} onReauthenticate={onReauthenticate} /> : null}
      </React.Fragment>}
    </ScrollView>
    <KeyboardDismissButton label={t.hideKeyboard} />
    {work.farms.length > 0 && work.selectedFarm?.role !== 'viewer' && <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator
      style={{ flexGrow: 0, flexShrink: 0, borderTopWidth: 1, borderTopColor: colors.line, backgroundColor: colors.white }}
      contentContainerStyle={{ flexGrow: 1, paddingVertical: 6, paddingHorizontal: 8 }}>
      {/* These observers never claim a responder or retain the native event payload. */}
      {(['today', 'farm', 'record', 'forum', 'more'] as const).map(value => <Pressable key={value} testID={`tab-${value}`} disabled={nativeBusy} accessibilityRole="tab" accessibilityState={{ selected: tab === value, disabled: nativeBusy }} accessibilityLabel={t[value]}
        onTouchStart={value === 'farm' ? () => traceSession('farm_touch', 'start') : undefined}
        onTouchEnd={value === 'farm' ? () => traceSession('farm_touch', 'complete') : undefined}
        onTouchCancel={value === 'farm' ? () => traceSession('farm_touch', 'cancelled') : undefined}
        onPressIn={value === 'farm' ? () => traceSession('farm_press', 'start') : undefined}
        onPressOut={value === 'farm' ? () => traceSession('farm_press', 'complete') : undefined}
        onPress={() => { if (value === 'farm') traceSession('farm_press', 'received'); setTab(value); work.setNotice(''); work.setError(null); }}
        style={{ width: tabWidth, minHeight: 52, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 6, borderRadius: 12, borderTopWidth: 3, borderTopColor: tab === value ? (value === 'record' ? colors.ink : colors.green) : 'transparent', backgroundColor: value === 'record' ? colors.green : tab === value ? colors.pale : colors.white }}><Text style={[styles.label, { textAlign: 'center' }, value === 'record' ? { color: colors.white, fontWeight: '700' } : tab === value && { color: colors.greenDark, fontWeight: '700' }]}>{t[value]}</Text></Pressable>)}
    </ScrollView>}
  </KeyboardAvoidingView>;
}
