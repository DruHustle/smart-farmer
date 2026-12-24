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
import { KeyboardDismissButton, Button, Card, Choice, FarmerBrand, Field, Notice, SyncButton, colors, styles } from '../ui';
import { Icon } from '../Icon';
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
  // Labels stop growing at 1.3 so a word never breaks; everything else on screen keeps scaling.
  const tabWidth = Math.max(58 * Math.min(1.3, Math.max(1, fontScale)), (Math.min(width, 1100) - 8) / 5);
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
      <View style={{ gap: 6 }}>
        <View style={styles.between}><FarmerBrand /><Choice compact icon="language" testID="workspace-language" label={t.language} value={language} onChange={onLanguage} closeLabel={t.close} options={languageOptions} /></View>
        <View style={[styles.row, { flexWrap: 'nowrap', minHeight: 48 }]}>
          <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID="account-avatar" style={{ width: 40, height: 40, flexShrink: 0, borderRadius: 20, backgroundColor: colors.fillPressed, alignItems: 'center', justifyContent: 'center' }}><Text allowFontScaling={false} style={{ color: colors.onFill, fontSize: 15, fontWeight: '700' }}>{accountInitials(session.username)}</Text></View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            {work.farms.length > 1 ? <View style={{ alignItems: 'flex-start' }}><Choice compact label={t.farm} value={work.farmId} onChange={id => { if (!nativeBusy) void work.selectFarm(id).catch(work.setError); }} closeLabel={t.close} options={work.farms.map(farm => ({ value: farm.id, label: farm.name }))} /></View> : <Text style={[styles.label, { fontSize: 17 }]}>{work.selectedFarm?.name || (work.farmsLoaded ? t.noFarm : t.checking)}</Text>}
            <Text style={styles.caption}>{session.username}{work.selectedFarm ? ` · ${label(language, work.selectedFarm.role)}` : ''}</Text>
          </View>
        </View>
        <View style={styles.between}><View style={[styles.pill, !work.online && styles.warning]}><Text style={[styles.pillText, !work.online && { color: colors.orange }]}>{work.online ? t.online : t.offline}{pending ? ` · ${pending} ${t.pending}` : ''}</Text></View><SyncButton title={t.sync} disabled={nativeBusy} busy={work.busy} onPress={() => { void work.sync(); }} /></View>
      </View>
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
      style={{ flexGrow: 0, flexShrink: 0, borderTopWidth: 1, borderTopColor: colors.line, backgroundColor: colors.paper }}
      contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', paddingVertical: 6, paddingHorizontal: 4 }}>
      {/* These observers never claim a responder or retain the native event payload. */}
      {(['today', 'farm', 'record', 'forum', 'more'] as const).map(value => <Pressable key={value} testID={`tab-${value}`} disabled={nativeBusy} accessibilityRole="tab" accessibilityState={{ selected: tab === value, disabled: nativeBusy }} accessibilityLabel={t[value]}
        onTouchStart={value === 'farm' ? () => traceSession('farm_touch', 'start') : undefined}
        onTouchEnd={value === 'farm' ? () => traceSession('farm_touch', 'complete') : undefined}
        onTouchCancel={value === 'farm' ? () => traceSession('farm_touch', 'cancelled') : undefined}
        onPressIn={value === 'farm' ? () => traceSession('farm_press', 'start') : undefined}
        onPressOut={value === 'farm' ? () => traceSession('farm_press', 'complete') : undefined}
        onPress={() => { if (value === 'farm') traceSession('farm_press', 'received'); setTab(value); work.setNotice(''); work.setError(null); }}
        style={{ width: tabWidth, minHeight: 58, justifyContent: 'center', alignItems: 'center', gap: 3, paddingHorizontal: 2, paddingVertical: 6, borderRadius: 14, backgroundColor: value === 'record' ? (tab === value ? colors.fillPressed : colors.fill) : tab === value ? colors.pale : 'transparent' }}>
        <Icon name={value} color={value === 'record' ? colors.onFill : tab === value ? colors.greenDark : colors.muted} />
        <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={{ fontSize: 13, lineHeight: 18, textAlign: 'center', fontWeight: tab === value || value === 'record' ? '700' : '600', color: value === 'record' ? colors.onFill : tab === value ? colors.greenDark : colors.muted }}>{t[value]}</Text>
        {value === 'record' && tab === value ? <View style={{ position: 'absolute', bottom: 4, width: 20, height: 3, borderRadius: 2, backgroundColor: colors.onFill }} /> : null}</Pressable>)}
    </ScrollView>}
  </KeyboardAvoidingView>;
}
