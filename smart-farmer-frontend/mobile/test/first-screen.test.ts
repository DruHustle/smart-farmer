import { Linking } from './native';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { AuthScreen } from '../src/screens/AuthScreen';
import type { Language } from '../src/types';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function settle() { await act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(done => setImmediate(done)); }); }
const words = (node: ReactTestInstance) => node.findAll(item => typeof item.type === 'string' && item.type as string === 'Text').map(item => [item.props.children].flat(9).join(''));

async function firstScreen(language: Language, config: () => Promise<Response>) {
  const asked: string[] = [];
  globalThis.fetch = input => { asked.push(String(input)); return config(); };
  let root!: ReactTestRenderer;
  await act(async () => { root = create(React.createElement(AuthScreen, { origin: 'https://api.farm.test', language, onLanguage: () => undefined, onSession: async () => assert.fail('nobody signs in here') })); });
  await settle();
  const demo = () => root.root.find(node => typeof node.type === 'string' && node.props.testID === 'auth-demo');
  return { asked, demo, text: () => words(root.root), async tap() { await act(async () => { demo().props.onPress(); }); await settle(); }, async close() { await act(async () => { root.unmount(); }); } };
}

test('a visitor can look around before signing in, in every language', async () => {
  const opened: string[] = [], original = Linking.openURL;
  Linking.openURL = async url => { opened.push(url); };
  try {
    for (const [language, name] of [['en', 'Look around first'], ['sn', 'Tarisa kutanga'], ['nd', 'Khangela kuqala']] as const) {
      // The sign-in settings have not arrived yet; looking around does not wait for them.
      const view = await firstScreen(language, () => new Promise(() => undefined));
      try {
        assert.deepEqual(words(view.demo()), [name]);
        assert.ok(!view.demo().props.disabled);
        await view.tap();
        assert.deepEqual(view.asked, ['https://api.farm.test/v1/onesa/config'], 'the app sends nothing about the visit');
      } finally { await view.close(); }
    }
    assert.deepEqual(opened, Array(3).fill('https://farmer.onesa.eu/demo'));
  } finally { Linking.openURL = original; }
});

test('the demo stays reachable when sign-in is unavailable, and a phone without a browser shows the address', async () => {
  const original = Linking.openURL;
  const view = await firstScreen('en', async () => Response.json({ error: 'onesa_unavailable' }, { status: 400 }));
  try {
    assert.ok(view.text().includes('Retry'));
    Linking.openURL = async () => { throw new Error('No application can open this address'); };
    await view.tap();
    assert.ok(view.text().includes('Look around first: farmer.onesa.eu/demo'));
    Linking.openURL = async () => undefined;
    await view.tap();
    assert.ok(!view.text().includes('Look around first: farmer.onesa.eu/demo'));
  } finally { Linking.openURL = original; await view.close(); }
});
