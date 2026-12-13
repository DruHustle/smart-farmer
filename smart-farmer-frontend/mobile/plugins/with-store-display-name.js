// The store, launcher and sign-in consent prompt show "Onesa Farmer". The Expo
// `name` stays "Smart Farmer" because prebuild derives the native project name
// from it (ios/SmartFarmer.xcworkspace, the SmartFarmer scheme and product, the
// Gradle root project), and every build, release and acceptance script relies
// on that name. iOS takes the display name from `ios.infoPlist`, which Expo
// honours over `name`; Android has no such setting, so this plugin writes the
// launcher label after Expo's own `withName` has run.
const { withStringsXml, AndroidConfig } = require('expo/config-plugins');

const STORE_DISPLAY_NAME = 'Onesa Farmer';

module.exports = function withStoreDisplayName(config) {
  return withStringsXml(config, result => {
    result.modResults = AndroidConfig.Strings.setStringItem(
      [AndroidConfig.Resources.buildResourceItem({ name: 'app_name', value: STORE_DISPLAY_NAME })],
      result.modResults,
    );
    return result;
  });
};

module.exports.STORE_DISPLAY_NAME = STORE_DISPLAY_NAME;
