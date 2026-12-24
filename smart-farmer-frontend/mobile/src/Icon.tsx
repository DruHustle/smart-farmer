import React from 'react';
import { Image } from 'react-native';

// The same line icons as the web app, drawn once in black and tinted here.
const sources = {
  today: require('../assets/icons/today.png'), farm: require('../assets/icons/farm.png'), record: require('../assets/icons/record.png'),
  forum: require('../assets/icons/forum.png'), more: require('../assets/icons/more.png'), sync: require('../assets/icons/sync.png'),
  equipment: require('../assets/icons/equipment.png'), security: require('../assets/icons/security.png'), incidents: require('../assets/icons/incidents.png'),
  weather: require('../assets/icons/weather.png'), market: require('../assets/icons/market.png'), services: require('../assets/icons/services.png'),
  finance: require('../assets/icons/finance.png'), settings: require('../assets/icons/settings.png'), media: require('../assets/icons/media.png'),
  notifications: require('../assets/icons/notifications.png'), team: require('../assets/icons/team.png'), sessions: require('../assets/icons/sessions.png'),
  recovery: require('../assets/icons/recovery.png'), farmTools: require('../assets/icons/farmTools.png'), sensorDashboard: require('../assets/icons/sensorDashboard.png'),
  chevron: require('../assets/icons/chevron.png'), language: require('../assets/icons/language.png'),
};
export type IconName = keyof typeof sources;

/** Decorative: the control around it always carries the words. */
export function Icon({ name, size = 24, color, down = false }: { name: IconName; size?: number; color: string; down?: boolean }) {
  return <Image source={sources[name]} accessible={false} importantForAccessibility="no" resizeMode="contain" fadeDuration={0}
    style={[{ width: size, height: size, tintColor: color }, down && { transform: [{ rotate: '90deg' }] }]} />;
}
