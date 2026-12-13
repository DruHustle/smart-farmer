import React, { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { AccessibilityInfo, ActivityIndicator, Image, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View, type PressableProps, type TextInputProps } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

// Shared with the web theme (web/src/theme.css): deep green actions, leaf-green headings, a calm
// blue for small accents, sage-white pages and 3:1 field borders.
export const colors = { ink: '#14263A', green: '#00703C', greenDark: '#005A30', pale: '#E3F1E7', paper: '#F3F6EF', white: '#FFFFFF', muted: '#4A5866', line: '#D3DBCF', fieldBorder: '#7D8B80', leaf: '#3F6512', orange: '#8C4B0D', red: '#9B302A', blue: '#2F6DA8' };
// League Spartan Bold is embedded by the expo-font config plugin (app.json); the file name matches
// its PostScript name, so Android and iOS resolve the same family.
export const displayFont = 'LeagueSpartan-Bold';
export const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.paper },
  content: { width: '100%', maxWidth: 1100, alignSelf: 'center', padding: 16, gap: 14, paddingBottom: 28 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  between: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 14 },
  card: { padding: 16, backgroundColor: colors.white, borderColor: colors.line, borderWidth: 1, borderRadius: 12, gap: 12 },
  title: { fontFamily: displayFont, fontSize: 30, lineHeight: 34, fontWeight: '400', letterSpacing: -0.2, color: colors.leaf },
  heading: { fontFamily: displayFont, fontSize: 20, fontWeight: '700', color: colors.ink, lineHeight: 28 },
  text: { color: colors.ink, fontSize: 16, lineHeight: 23 },
  muted: { color: colors.muted, fontSize: 14, lineHeight: 21 },
  label: { color: colors.ink, fontSize: 14, fontWeight: '600', lineHeight: 21 },
  caption: { color: colors.muted, fontSize: 12, lineHeight: 18 },
  input: { minHeight: 48, borderColor: colors.fieldBorder, borderWidth: 1, backgroundColor: colors.white, borderRadius: 12, paddingHorizontal: 13, paddingVertical: 11, fontSize: 16, color: colors.ink },
  button: { minHeight: 48, paddingHorizontal: 16, paddingVertical: 12, backgroundColor: colors.green, borderRadius: 10, justifyContent: 'center', alignItems: 'center' },
  secondary: { backgroundColor: colors.white, borderWidth: 1, borderColor: colors.green },
  danger: { backgroundColor: '#FCEAE7' },
  disabled: { opacity: 0.45 },
  buttonText: { color: colors.white, fontSize: 15, fontWeight: '700', lineHeight: 22, textAlign: 'center' },
  secondaryText: { color: colors.green },
  dangerText: { color: colors.ink },
  item: { paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line, gap: 5 },
  pill: { borderRadius: 999, backgroundColor: colors.pale, paddingHorizontal: 10, paddingVertical: 5, alignSelf: 'flex-start' },
  warning: { backgroundColor: '#FFF0DC' },
  error: { borderWidth: 1, borderColor: '#E7B3A7', backgroundColor: '#FCEAE7', borderRadius: 12, padding: 12 },
  modalBackdrop: { flex: 1, backgroundColor: '#0B271B99', justifyContent: 'center', padding: 12 },
  modal: { width: '100%', maxWidth: 740, maxHeight: '94%', alignSelf: 'center', backgroundColor: colors.paper, borderRadius: 20, overflow: 'hidden' },
  modalHeader: { padding: 16, borderBottomWidth: 1, borderColor: colors.line, gap: 12 },
  brand: { fontFamily: displayFont, color: colors.greenDark, fontWeight: '400', fontSize: 22, letterSpacing: -0.2 },
});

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
export const brandColors = { product: '#2F7D4F' };
export function FarmerBrand() {
  return <View accessible accessibilityRole="text" accessibilityLabel="Onesa Farmer" testID="onesa-lockup"
    style={{ flexDirection: 'row', alignItems: 'center', gap: 8, maxWidth: '100%', flexShrink: 1 }}>
    <Image source={require('../assets/icon.png')} accessible={false} importantForAccessibility="no"
      style={{ width: 26, height: 26, borderRadius: 7 }} />
    <View importantForAccessibility="no-hide-descendants" style={{ flexDirection: 'row', alignItems: 'baseline', gap: 7, flexShrink: 1 }}>
      <Text maxFontSizeMultiplier={1.6} style={{ fontFamily: displayFont, fontSize: 24, letterSpacing: -0.7, color: colors.ink }}>onesa</Text>
      <Text numberOfLines={1} maxFontSizeMultiplier={1.6} style={{ fontSize: 10.5, fontWeight: '400', color: brandColors.product, flexShrink: 1 }}>farmer</Text>
    </View>
  </View>;
}

export function Button({ title, onPress, secondary = false, danger = false, disabled = false, busy = false, testID,
  onTouchStart, onTouchEnd, onTouchCancel, onPressIn, onPressOut }: { title: string; onPress: () => void; secondary?: boolean; danger?: boolean; disabled?: boolean; busy?: boolean; testID?: string } & ButtonObservers) {
  return <Pressable onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel} onPressIn={onPressIn} onPressOut={onPressOut}
    testID={testID} accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ disabled: disabled || busy, busy }} disabled={disabled || busy} onPress={onPress} style={({ pressed }) => [styles.button, secondary && styles.secondary, danger && styles.danger, (disabled || busy) && styles.disabled, pressed && (secondary || danger ? { opacity: 0.75 } : { backgroundColor: colors.greenDark })]}>
    <Text style={[styles.buttonText, secondary && styles.secondaryText, danger && styles.dangerText, busy && { opacity: 0 }]}>{title}</Text>
    {busy ? <ActivityIndicator style={StyleSheet.absoluteFill} color={secondary ? colors.green : colors.white} /> : null}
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
  return <View style={styles.between}><View style={{ flex: 1, minWidth: 160 }}><Text style={styles.label}>{label}</Text>{hint ? <Text style={styles.caption}>{hint}</Text> : null}</View><Switch testID={testID} disabled={disabled} accessibilityLabel={label} value={value} onValueChange={onChange} trackColor={{ false: '#A4B5A7', true: colors.green }} /></View>;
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

export function Choice<T extends string>({ label, value, options, onChange, closeLabel, testID, disabled }: { label: string; value: T; options: { value: T; label: string; disabled?: boolean }[]; onChange: (value: T) => void; closeLabel: string; testID?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const selected = options.find(option => option.value === value);
  return <View style={{ gap: 6 }}><Text style={styles.label}>{label}</Text>
    <Button testID={testID} secondary disabled={disabled} title={selected?.label || label} onPress={() => setOpen(true)} />
    <Sheet title={label} visible={open} onClose={() => setOpen(false)} closeLabel={closeLabel}>
      {options.map(option => <Pressable key={option.value} testID={testID ? `${testID}-option-${option.value}` : undefined} accessibilityRole="radio" disabled={disabled || option.disabled} accessibilityState={{ selected: option.value === value, disabled: Boolean(disabled || option.disabled) }} accessibilityLabel={option.label} onPress={() => { onChange(option.value); setOpen(false); }} style={[styles.item, (disabled || option.disabled) && styles.disabled, { minHeight: 48, justifyContent: 'center' }]}><Text style={styles.text}>{option.value === value ? '✓ ' : ''}{option.label}</Text></Pressable>)}
    </Sheet>
  </View>;
}
