import React, { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { AccessibilityInfo, ActivityIndicator, Image, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, useColorScheme, View, type PressableProps, type TextInputProps } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Icon, type IconName } from './Icon';
import { palettes, type Palette, type Scheme } from './palette';

// League Spartan Bold is embedded by the expo-font config plugin (app.json); the file name matches
// its PostScript name, so Android and iOS resolve the same family.
export const displayFont = 'LeagueSpartan-Bold';
const makeStyles = (colors: Palette) => StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.paper },
  content: { width: '100%', maxWidth: 1100, alignSelf: 'center', padding: 16, gap: 16, paddingBottom: 32 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  between: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 14 },
  card: { padding: 16, backgroundColor: colors.surface, borderColor: colors.line, borderWidth: 1, borderRadius: 16, gap: 12 },
  title: { fontFamily: displayFont, fontSize: 32, lineHeight: 38, fontWeight: '400', letterSpacing: -0.3, color: colors.leaf },
  heading: { fontFamily: displayFont, fontSize: 21, fontWeight: '700', color: colors.ink, lineHeight: 28 },
  text: { color: colors.ink, fontSize: 16, lineHeight: 24 },
  muted: { color: colors.muted, fontSize: 15, lineHeight: 22 },
  label: { color: colors.ink, fontSize: 15, fontWeight: '600', lineHeight: 22 },
  caption: { color: colors.muted, fontSize: 13, lineHeight: 19 },
  input: { minHeight: 50, borderColor: colors.fieldBorder, borderWidth: 1, backgroundColor: colors.surface, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, color: colors.ink },
  select: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 50, borderColor: colors.fieldBorder, borderWidth: 1, backgroundColor: colors.surface, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12 },
  compactSelect: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, maxWidth: '100%', borderRadius: 22, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: colors.pale },
  compactSelectText: { color: colors.greenDark, fontSize: 15, fontWeight: '600', lineHeight: 22, flexShrink: 1 },
  button: { minHeight: 50, paddingHorizontal: 18, paddingVertical: 13, backgroundColor: colors.fill, borderRadius: 12, justifyContent: 'center', alignItems: 'center' },
  secondary: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.green },
  danger: { backgroundColor: colors.errorSurface, borderWidth: 1, borderColor: colors.errorBorder },
  disabled: { opacity: 0.45 },
  buttonText: { color: colors.onFill, fontSize: 16, fontWeight: '700', lineHeight: 22, textAlign: 'center' },
  secondaryText: { color: colors.green },
  dangerText: { color: colors.red },
  segments: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, padding: 4, borderRadius: 14, backgroundColor: colors.pale },
  segment: { flexGrow: 1, flexBasis: 88, minHeight: 44, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 10, alignItems: 'center', justifyContent: 'center' },
  segmentSelected: { backgroundColor: colors.fill },
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingVertical: 8 },
  menuIcon: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.pale },
  item: { paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line, gap: 5 },
  pill: { borderRadius: 999, backgroundColor: colors.pale, paddingHorizontal: 12, paddingVertical: 6, alignSelf: 'flex-start' },
  pillText: { color: colors.greenDark, fontSize: 13, fontWeight: '600', lineHeight: 19 },
  warning: { backgroundColor: colors.warningSurface, borderColor: colors.warningBorder },
  error: { borderWidth: 1, borderColor: colors.errorBorder, backgroundColor: colors.errorSurface, borderRadius: 16, padding: 16 },
  modalBackdrop: { flex: 1, backgroundColor: colors.backdrop, justifyContent: 'center', padding: 12 },
  modal: { width: '100%', maxWidth: 740, maxHeight: '94%', alignSelf: 'center', backgroundColor: colors.paper, borderRadius: 20, overflow: 'hidden' },
  modalHeader: { padding: 16, borderBottomWidth: 1, borderColor: colors.line, gap: 12 },
});
const sheets = { light: makeStyles(palettes.light), dark: makeStyles(palettes.dark) };
// Every screen reads these two at render time. App selects them once, before the screens below it render.
export let colors: Palette = palettes.light;
export let styles = sheets.light;
export function useAppearance(): Scheme {
  const scheme: Scheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  colors = palettes[scheme];
  styles = sheets[scheme];
  return scheme;
}

type ButtonObservers = Pick<PressableProps, 'onTouchStart' | 'onTouchEnd' | 'onTouchCancel' | 'onPressIn' | 'onPressOut'>;
const ReducedMotion = createContext(true);

export function MotionPreference({ children }: { children: ReactNode }) {
  const [reduced, setReduced] = useState(true);
  useEffect(() => {
    let current = true;
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      current = false;
      setReduced(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(value => { if (current) setReduced(value); }).catch(() => {});
    return () => { current = false; subscription.remove(); };
  }, []);
  return <ReducedMotion.Provider value={reduced}>{children}</ReducedMotion.Provider>;
}

/** Onesa product lockup: the Onesa Farmer mark, "onesa" and a small product name on one baseline, read as one name. */
export function FarmerBrand({ tone }: { tone?: { text: string; product: string } }) {
  return <View accessible accessibilityRole="text" accessibilityLabel="Onesa Farmer" testID="onesa-lockup"
    style={{ flexDirection: 'row', alignItems: 'center', gap: 8, maxWidth: '100%', flexShrink: 1 }}>
    <Image source={require('../assets/icon.png')} accessible={false} importantForAccessibility="no"
      style={{ width: 28, height: 28, borderRadius: 8 }} />
    <View importantForAccessibility="no-hide-descendants" style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6, flexShrink: 1 }}>
      <Text maxFontSizeMultiplier={1.25} style={{ fontFamily: displayFont, fontSize: 25, letterSpacing: -0.7, color: tone?.text ?? colors.ink }}>onesa</Text>
      <Text numberOfLines={1} maxFontSizeMultiplier={1.25} style={{ fontSize: 11.5, fontWeight: '400', color: tone?.product ?? colors.brand, flexShrink: 1 }}>farmer</Text>
    </View>
  </View>;
}

/** `accessibilityLabel` starts with the title; use it where several buttons on a screen show the same word. */
export function Button({ title, accessibilityLabel = title, onPress, secondary = false, danger = false, disabled = false, busy = false, testID,
  onTouchStart, onTouchEnd, onTouchCancel, onPressIn, onPressOut }: { title: string; accessibilityLabel?: string; onPress: () => void; secondary?: boolean; danger?: boolean; disabled?: boolean; busy?: boolean; testID?: string } & ButtonObservers) {
  return <Pressable onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel} onPressIn={onPressIn} onPressOut={onPressOut}
    testID={testID} accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled: disabled || busy, busy }} disabled={disabled || busy} onPress={onPress} style={({ pressed }) => [styles.button, secondary && styles.secondary, danger && styles.danger, (disabled || busy) && styles.disabled, pressed && (secondary || danger ? { opacity: 0.75 } : { backgroundColor: colors.fillPressed })]}>
    <Text style={[styles.buttonText, secondary && styles.secondaryText, danger && styles.dangerText, busy && { opacity: 0 }]}>{title}</Text>
    {busy ? <ActivityIndicator style={StyleSheet.absoluteFill} color={secondary ? colors.green : danger ? colors.red : colors.onFill} /> : null}
  </Pressable>;
}

// Keep this outside the scrollable form so multiline inputs and numeric keyboards
// always have an accessible dismissal action, even on a short viewport.
export function KeyboardDismissButton({ label }: { label: string }) {
  const [visible, setVisible] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', () => setVisible(true));
    const hidden = Keyboard.addListener('keyboardDidHide', () => setVisible(false));
    setVisible(Keyboard.isVisible());
    return () => { shown.remove(); hidden.remove(); };
  }, []);
  if (!visible) return null;
  return <View style={{ paddingHorizontal: 16, paddingVertical: 6, backgroundColor: colors.paper }}>
    <Button testID="keyboard-dismiss" title={label} secondary onPress={() => Keyboard.dismiss()} />
  </View>;
}

export function Field({ label, hint, ...props }: TextInputProps & { label: string; hint?: string }) {
  return <View style={{ gap: 6 }}><Text testID={props.testID ? `${props.testID}-label` : undefined} style={styles.label}>{label}</Text><TextInput accessibilityLabel={label} accessibilityHint={hint} placeholderTextColor={colors.muted} style={[styles.input, props.multiline && { minHeight: 92, textAlignVertical: 'top' }]} {...props} />{hint ? <Text style={styles.caption}>{hint}</Text> : null}</View>;
}

export function Toggle({ label, hint, value, onChange, disabled, testID }: { label: string; hint?: string; value: boolean; onChange: (value: boolean) => void; disabled?:boolean; testID?:string }) {
  return <View style={styles.between}><View style={{ flex: 1, minWidth: 160 }}><Text style={styles.label}>{label}</Text>{hint ? <Text style={styles.caption}>{hint}</Text> : null}</View><Switch testID={testID} disabled={disabled} accessibilityLabel={label} value={value} onValueChange={onChange} trackColor={{ false: colors.switchOff, true: colors.fill }} ios_backgroundColor={colors.switchOff} /></View>;
}

/** A short row of equal choices, for switching the list below it. */
export function Segments<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (value: T) => void }) {
  return <View style={styles.segments}>{options.map(option => {
    const selected = option.value === value;
    return <Pressable key={option.value} accessibilityRole="button" accessibilityLabel={option.label} accessibilityState={{ selected }} onPress={() => onChange(option.value)}
      style={({ pressed }) => [styles.segment, selected && styles.segmentSelected, pressed && { opacity: 0.75 }]}>
      <Text style={[styles.buttonText, !selected && styles.secondaryText]}>{option.label}</Text>
    </Pressable>;
  })}</View>;
}

/** The header's sync action: its words stay visible, without the weight of a full button. */
export function SyncButton({ title, onPress, disabled = false, busy = false }: { title: string; onPress: () => void; disabled?: boolean; busy?: boolean }) {
  return <Pressable testID="workspace-sync" accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ disabled: disabled || busy, busy }} disabled={disabled || busy} onPress={onPress}
    style={({ pressed }) => [styles.row, { minHeight: 44, gap: 8, flexWrap: 'nowrap', flexShrink: 1 }, disabled && styles.disabled, pressed && { opacity: 0.6 }]}>
    {busy ? <ActivityIndicator size="small" color={colors.green} /> : <Icon name="sync" size={18} color={colors.green} />}
    <Text style={[styles.label, { color: colors.green, flexShrink: 1 }]}>{title}</Text>
  </Pressable>;
}

/** One destination in a list: icon, words and a chevron. */
export function MenuRow({ title, icon, onPress, testID }: { title: string; icon: IconName; onPress: () => void; testID?: string }) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={title} onPress={onPress} style={({ pressed }) => [styles.menuRow, pressed && { opacity: 0.6 }]}>
    <View style={styles.menuIcon}><Icon name={icon} size={22} color={colors.green} /></View>
    <Text style={[styles.text, { flex: 1, fontWeight: '600' }]}>{title}</Text>
    <Icon name="chevron" size={18} color={colors.muted} />
  </Pressable>;
}

export function Card({ title, children, style }: { title?: string; children: ReactNode; style?: object }) {
  return <View style={[styles.card, style]}>{title ? <Text style={styles.heading} accessibilityRole="header">{title}</Text> : null}{children}</View>;
}

export function Notice({ text, error = false, testID }: { text: string; error?: boolean; testID?: string }) {
  return <View testID={testID} style={error ? styles.error : [styles.card, styles.warning]} accessibilityRole={error ? 'alert' : 'text'} accessibilityLiveRegion="polite"><Text style={styles.text}>{text}</Text></View>;
}

export function Sheet({ title, visible, onClose, onDismiss, closeLabel, closeTestID = 'sheet-close', keyboardDismissLabel, children, dismissible = true }: { title: string; visible: boolean; onClose: () => void; onDismiss?: () => void; closeLabel: string; closeTestID?: string; keyboardDismissLabel?: string; children: ReactNode; dismissible?: boolean }) {
  const reducedMotion = useContext(ReducedMotion);
  return <Modal visible={visible} transparent animationType={reducedMotion ? 'none' : 'slide'} onRequestClose={onClose} onDismiss={onDismiss} presentationStyle="overFullScreen">
    <SafeAreaView style={styles.modalBackdrop}><KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.modal}>
      <View style={[styles.between, styles.modalHeader]}><Text style={[styles.heading, { flex: 1 }]} accessibilityRole="header">{title}</Text>{dismissible ? <Button testID={closeTestID} title={closeLabel} onPress={onClose} secondary /> : null}</View>
      {visible && keyboardDismissLabel ? <KeyboardDismissButton label={keyboardDismissLabel} /> : null}
      <ScrollView keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 14 }}>{children}</ScrollView>
    </KeyboardAvoidingView></SafeAreaView>
  </Modal>;
}

type ChoiceProps<T extends string> = { label: string; value: T; options: { value: T; label: string; disabled?: boolean }[]; onChange: (value: T) => void; closeLabel: string; testID?: string; disabled?: boolean };
/** `compact` drops the visible label for headers; the label is then read out as the hint. */
export function Choice<T extends string>({ label, value, options, onChange, closeLabel, testID, disabled, compact = false, icon, tone }: ChoiceProps<T> & { compact?: boolean; icon?: IconName; tone?: { text: string; background: string } }) {
  const [open, setOpen] = useState(false);
  const selected = options.find(option => option.value === value);
  const title = selected?.label || label;
  const sheet = <Sheet title={label} visible={open} onClose={() => setOpen(false)} closeLabel={closeLabel}>
    {options.map(option => <Pressable key={option.value} testID={testID ? `${testID}-option-${option.value}` : undefined} accessibilityRole="radio" disabled={disabled || option.disabled} accessibilityState={{ selected: option.value === value, disabled: Boolean(disabled || option.disabled) }} accessibilityLabel={option.label} onPress={() => { onChange(option.value); setOpen(false); }} style={[styles.item, (disabled || option.disabled) && styles.disabled, { minHeight: 52, justifyContent: 'center' }]}><Text style={[styles.text, option.value === value && { color: colors.green, fontWeight: '700' }]}>{option.value === value ? '✓ ' : ''}{option.label}</Text></Pressable>)}
  </Sheet>;
  const trigger = <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={title} accessibilityHint={label} accessibilityState={{ disabled: Boolean(disabled) }} disabled={disabled} onPress={() => setOpen(true)}
    style={({ pressed }) => [compact ? styles.compactSelect : styles.select, compact && tone && { backgroundColor: tone.background }, disabled && styles.disabled, pressed && { opacity: 0.75 }]}>
    {icon ? <Icon name={icon} size={18} color={tone?.text ?? colors.greenDark} /> : null}
    <Text style={compact ? [styles.compactSelectText, tone && { color: tone.text }] : [styles.text, { flex: 1 }]}>{title}</Text>
    {compact && icon ? null : <Icon name="chevron" down size={compact ? 14 : 18} color={compact ? colors.greenDark : colors.muted} />}
  </Pressable>;
  if (compact) return <View style={{ flexShrink: 1 }}>{trigger}{sheet}</View>;
  return <View style={{ gap: 6 }}><Text style={styles.label}>{label}</Text>{trigger}{sheet}</View>;
}
