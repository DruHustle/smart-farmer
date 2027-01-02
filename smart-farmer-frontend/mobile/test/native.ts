/**
 * Stand-ins for the native packages, so a test can render the app's own hooks
 * and screens in Node. Import this file before anything from src that needs one.
 * Controls become plain host elements with the props the app gave them; a test
 * that needs a further package function adds it here.
 */
import { randomUUID as nodeUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { createElement, useSyncExternalStore, type ReactNode } from 'react';

(globalThis as typeof globalThis & { __DEV__: boolean }).__DEV__ = false;
// The released app links its community rules, and its forms then ask to accept them. Pinned, so a test does not depend on the job that runs it.
process.env.EXPO_PUBLIC_COMMUNITY_RULES_URL = 'https://farmer.onesa.eu/community-guidelines';

registerHooks({
  resolve(specifier, context, nextResolve) {
    return /^(expo|react-native)(-|$)/.test(specifier) || /\.(png|jpg)$/.test(specifier)
      ? { url: import.meta.url, shortCircuit: true } : nextResolve(specifier, context);
  },
});

type Props = { children?: ReactNode; visible?: boolean; refreshControl?: ReactNode; ref?: unknown };
const remove = { remove() {} };

// react-native
export const View = 'View', Text = 'Text', TextInput = 'TextInput', Pressable = 'Pressable', Switch = 'Switch', Image = 'Image',
  ActivityIndicator = 'ActivityIndicator', StatusBar = 'StatusBar', KeyboardAvoidingView = 'KeyboardAvoidingView', RefreshControl = 'RefreshControl';
export const Modal = ({ children, ...props }: Props) => props.visible ? createElement('Modal', props, children) : null;
export const ScrollView = ({ children, refreshControl, ref: _ref, ...props }: Props) => createElement('ScrollView', props, refreshControl, children);
export const StyleSheet = { create: <T>(value: T) => value, hairlineWidth: 1, absoluteFill: {} };
export const Platform = { OS: 'ios' };
export const Keyboard = { isVisible: () => false, addListener: () => remove, dismiss() {} };
export const AccessibilityInfo = { isReduceMotionEnabled: async () => true, addEventListener: () => remove };
export const Animated = { Image: 'Image', Value: class { setValue() {} interpolate() { return 1; } } };
export const Easing = { cubic: 0, out: () => 0 };
/** The address the phone starts with is never one of the app's own links here. */
export const Linking = { openURL: async (_url: string): Promise<unknown> => undefined, getInitialURL: async () => null, addEventListener: () => remove };
export const useColorScheme = () => 'light';
export const useWindowDimensions = () => ({ width: 390, height: 844, scale: 3, fontScale: 1 });

// react-native-safe-area-context
export const SafeAreaView = 'SafeAreaView';
export const useSafeAreaInsets = () => ({ top: 0, right: 0, bottom: 0, left: 0 });

// expo-crypto
export const randomUUID = () => nodeUUID();

// expo-audio
export const RecordingPresets = { HIGH_QUALITY: {} };
export const useAudioRecorder = () => ({});
export const useAudioRecorderState = () => ({ isRecording: false });

// expo-web-browser
export const openAuthSessionAsync = async () => ({ type: 'cancel' });

// expo-network
export const NetworkStateType = { NONE: 'NONE', WIFI: 'WIFI', CELLULAR: 'CELLULAR' };
const connected = { type: NetworkStateType.CELLULAR, isConnected: true, isInternetReachable: true };
const connectedToWifi = { ...connected, type: NetworkStateType.WIFI };
const disconnected = { type: NetworkStateType.NONE, isConnected: false, isInternetReachable: false };
let network = connected;
const watchers = new Set<() => void>();
export const useNetworkState = () => useSyncExternalStore(listener => { watchers.add(listener); return () => { watchers.delete(listener); }; }, () => network);
/** Switch the phone's connection; call it inside act. */
export function setConnected(value: boolean | 'wifi') {
  network = value === 'wifi' ? connectedToWifi : value ? connected : disconnected;
  for (const listener of watchers) listener();
}
