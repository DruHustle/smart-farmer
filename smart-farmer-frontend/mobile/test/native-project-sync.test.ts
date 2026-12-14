import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {fileURLToPath} from 'node:url';

// The store release preparation builds the tracked ios/ and android/ projects
// as reviewed source and never runs `expo prebuild`, so app.json changes must
// be synced into them by hand (`npx expo prebuild --no-install`) and committed.
// Run 49186643913 was blocked when CocoaPods had to add RCTNewArchEnabled to a
// stamped Info.plist, and the first store builds would have shipped without the
// display font that only prebuild had been embedding.
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url).href), 'utf8');
const exists = (path: string) => existsSync(fileURLToPath(new URL(path, import.meta.url).href));
const app = JSON.parse(read('../app.json')).expo;
const infoPlist = read('../ios/SmartFarmer/Info.plist');
const pbxproj = read('../ios/SmartFarmer.xcodeproj/project.pbxproj');
const fontPlugin = app.plugins.find((p: unknown) => Array.isArray(p) && p[0] === 'expo-font') as [string, {fonts: string[]}] | undefined;

test('configured fonts are embedded in both tracked native projects', () => {
  assert.ok(fontPlugin, 'expo-font plugin configured');
  const fonts: string[] = fontPlugin[1].fonts;
  assert.ok(fonts.length > 0);
  const uiAppFonts = infoPlist.match(/<key>UIAppFonts<\/key>\s*<array>([\s\S]*?)<\/array>/);
  assert.ok(uiAppFonts, 'Info.plist declares UIAppFonts');
  const declared = uiAppFonts[1] ?? '';
  for (const font of fonts) {
    const name = basename(font);
    assert.ok(exists('../' + font.replace(/^\.\//, '')), `${name} source exists`);
    assert.ok(declared.includes(`<string>${name}</string>`), `${name} listed in UIAppFonts`);
    assert.ok(pbxproj.includes(`/* ${name} in Resources */`), `${name} is an Xcode resource`);
    assert.ok(exists('../android/app/src/main/assets/fonts/' + name), `${name} is an Android asset`);
  }
});

test('tracked Info.plist already declares the New Architecture CocoaPods would add', () => {
  // react_native_post_install adds RCTNewArchEnabled when it is missing, which
  // would change the stamped plist after the release build counter checkpoint.
  assert.match(infoPlist, /<key>RCTNewArchEnabled<\/key>\s*<true\/>/);
  assert.match(read('../android/gradle.properties'), /^newArchEnabled=true$/m);
});

test('store identity in the native projects matches app.json', () => {
  assert.equal(app.ios.infoPlist.CFBundleDisplayName, 'Onesa Farmer');
  assert.match(infoPlist, /<key>CFBundleDisplayName<\/key>\s*<string>Onesa Farmer<\/string>/);
  assert.match(read('../android/app/src/main/res/values/strings.xml'), /<string name="app_name">Onesa Farmer<\/string>/);
  assert.match(read('../android/app/src/main/res/values/colors.xml'),
    new RegExp(`<color name="iconBackground">${app.android.adaptiveIcon.backgroundColor}</color>`));
  assert.match(pbxproj, new RegExp(`PRODUCT_BUNDLE_IDENTIFIER = "${app.ios.bundleIdentifier.replace(/\./g, '\\.')}";`));
  assert.match(read('../android/app/build.gradle'), new RegExp(`applicationId ['"]${app.android.package.replace(/\./g, '\\.')}['"]`));
});
