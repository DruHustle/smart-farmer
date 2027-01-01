import React, {useState} from 'react';
import {Linking, View} from 'react-native';
import {OpeningLink, type OpeningTheme} from './Opening';
import {Notice} from './ui';
import {textFor} from './i18n';
import type {Language} from './types';

// The public demo on a sample farm. It needs no account and opens in the phone's browser.
const demo = 'farmer.onesa.eu/demo';

export function DemoLink({language, theme}: {language: Language; theme: OpeningTheme}) {
  const t = textFor(language);
  const [failed, setFailed] = useState(false);
  const open = () => {
    setFailed(false);
    void Linking.openURL(`https://${demo}`).catch(() => setFailed(true));
  };
  return <>
    <View style={{alignItems: 'center'}}><OpeningLink testID="auth-demo" theme={theme} onPress={open}>{t.lookAround}</OpeningLink></View>
    {failed ? <Notice text={`${t.lookAround}: ${demo}`}/> : null}
  </>;
}
