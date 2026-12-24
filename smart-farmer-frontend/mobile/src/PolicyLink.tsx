import React, {useState} from 'react';
import {Linking} from 'react-native';
import {OpeningLink, type OpeningTheme} from './Opening';
import {Button, Notice} from './ui';
import {textFor} from './i18n';
import type {Language} from './types';
import {privacyPolicyUrl, communityPolicyUrl} from './policies';

export function PolicyLink({language, community = false, theme}: {language: Language; community?: boolean; theme?: OpeningTheme}) {
  const t = textFor(language);
  const [failed, setFailed] = useState(false);
  const url = community ? communityPolicyUrl : privacyPolicyUrl;
  if (!url) return null;
  const title = community ? t.communityRules : t.privacyPolicy;
  const open = () => {
    setFailed(false);
    void Linking.openURL(url).catch(() => setFailed(true));
  };
  return <>{theme ? <OpeningLink theme={theme} onPress={open}>{title}</OpeningLink> : <Button secondary title={title} onPress={open}/>}
    {failed ? <Notice error text={t.network_error}/> : null}
  </>;
}
