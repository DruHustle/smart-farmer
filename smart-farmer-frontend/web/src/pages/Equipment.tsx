import {useEffect, useRef, useState} from 'react';
import {AssetOperations} from './AssetOperations';
import {EquipmentObservations} from '../EquipmentObservations';
import {NodeRedPackages} from '../NodeRedPackages';
import {useFarm} from '../context';
import {ApiError, jsonBody} from '../lib/api';
import {allPages} from '../lib/pages';
import {label} from '../locales';
import {displayTime, farmTimeToUtc, localDateTime} from '../lib/time';
import type {Asset} from '../types';
import {Badge, Empty, ExpandForm, Field, Form, Icon, PageHead, Section, Submit, formValue} from '../components/ui';
type Command = {id: string; command: string; status: string; expires_at: string; created_at: string; feedback: Record<string, unknown> | null};
type CameraEvent = {id: string; name: string; kind: string; source: string; observed_at: string; received_at: string; delayed: boolean; acknowledged_at: string | null};
function AssetCard({asset}: {asset: Asset}) {
  const {t, farm, lang, manager, online, call, run, refresh} = useFarm(); const [commands, setCommands] = useState<Command[]>([]); const simulated = asset.integration_state === 'simulated';
  async function loadCommands() {if (!manager || !online) return; setCommands(await allPages<Command>(call, `/v1/farms/${farm.id}/assets/${asset.id}/commands`));}
  const pending = useRef(new Map<string, {id: string; expiresAt: string}>());
  const submitting = useRef(false);
  function send(command: string) {
    if (submitting.current || !online || !window.confirm(`${asset.name}: ${label(t, command)}. ${t.commandConfirm}`)) return;
    submitting.current = true;
    void run(async () => {
      const intent = pending.current.get(command) ?? {id: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000).toISOString()};
      pending.current.set(command, intent);
      try {
        const receipt = await call<Command>(`/v1/farms/${farm.id}/assets/${asset.id}/commands`, jsonBody({...intent, command, confirmed: true}));
        if (receipt?.id !== intent.id || typeof receipt.status !== 'string') throw new Error('invalid_response');
        setCommands(previous => [receipt, ...previous.filter(row => row.id !== receipt.id)]);
        pending.current.delete(command);
      } catch (error) {
        // An interrupted response can follow a committed command. An explicit retry
        // must send the original identity and deadline, even if the deadline has passed.
        if (error instanceof ApiError && ['command_expired', 'invalid_command_expiry', 'control_not_commissioned', 'telemetry_stale', 'command_in_progress', 'interlock_open'].includes(error.message)) pending.current.delete(command);
        throw error;
      }
    }, t.commandSent).finally(() => { submitting.current = false; });
  }
  const observedAt = Date.parse(asset.last_observed_at ?? '');
  const expiresAt = observedAt + Number(asset.stale_after_seconds) * 1000;
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    setClock(Date.now());
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.min(expiresAt - Date.now() + 1, 2147483647));
    return () => window.clearTimeout(timer);
  }, [expiresAt, online]);
  const fresh = online && asset.fresh && Number.isFinite(expiresAt) && expiresAt > Math.max(clock, Date.now());
  return <article className="asset-card"><div className="asset-top"><span className="project-icon"><Icon name={asset.category === 'camera' ? 'camera' : 'equipment'} size={23}/></span><div><h3>{asset.name}</h3><small>{label(t, asset.category)} · {asset.model || t.unknown}</small></div><Badge value={label(t, asset.integration_state)} tone={simulated ? 'warning' : ''}/></div><div className="asset-telemetry"><span className={`status-dot ${fresh ? 'on' : ''}`}/><span>{asset.last_observed_at ? fresh ? t.fresh : t.stale : t.telemetryUnavailable}</span>{asset.last_observed_at && <small>{displayTime(asset.last_observed_at, lang, farm.timezone)}</small>}</div>
    {asset.latest_telemetry && Object.keys(asset.latest_telemetry).length > 0 && <dl className="telemetry-grid">{Object.entries(asset.latest_telemetry).map(([key, value]) => <div key={key}><dt>{label(t, key)}</dt><dd>{typeof value === 'boolean' ? value ? t.yes : t.no : String(value)}</dd></div>)}</dl>}
    {manager && simulated && <ExpandForm title={t.simulation}><Form onSubmit={async f => {await run(async () => {if (!online) throw new Error('online_required'); await call(`/v1/farms/${farm.id}/assets/${asset.id}/simulate`, jsonBody({running: f.has('running'), interlockOk: f.has('interlockOk')})); await refresh();}, t.saved);}}><label className="check-label"><input type="checkbox" name="running"/>{t.running}</label><label className="check-label"><input type="checkbox" name="interlockOk"/>{t.interlockOk}</label><Submit>{t.simulate}</Submit></Form></ExpandForm>}
    {manager && asset.capabilities.commands.length > 0 && <><div className="button-row">{asset.capabilities.commands.map(command => <button key={command} className="secondary" disabled={!fresh || !['simulated','verified-control-enabled'].includes(asset.integration_state)} onClick={() => send(command)}>{label(t, command)}</button>)}</div><details className="command-history" onToggle={e => {if (e.currentTarget.open) void run(loadCommands);}}><summary>{t.commands}</summary>{commands.length ? commands.map(command => <div className="command-row" key={command.id}><div className="split"><strong>{label(t, command.command)}</strong><Badge value={label(t, command.status)} tone={command.status === 'confirmed' ? 'success' : 'warning'}/></div><small>{t.expires}: {displayTime(command.expires_at, lang, farm.timezone)}</small>{simulated && ['authorized', 'dispatched', 'acknowledged'].includes(command.status) && <div className="button-row"><button className="text-button" disabled={!online} onClick={() => void run(async () => {await call(`/v1/farms/${farm.id}/assets/${asset.id}/commands/${command.id}/simulate`, jsonBody({status: 'acknowledged'})); await loadCommands();})}>{t.acknowledge}</button><button className="text-button" disabled={!online} onClick={() => void run(async () => {await call(`/v1/farms/${farm.id}/assets/${asset.id}/commands/${command.id}/simulate`, jsonBody({status: 'confirmed', feedback: {running: command.command === 'start', interlock_ok: true}})); await loadCommands(); await refresh();})}>{t.simulatedFeedback}</button></div>}</div>) : <p className="muted small">{t.noData}</p>}</details></>}
    <AssetOperations asset={asset}/>
  </article>;
}
export function Equipment({camerasOnly = false}: {camerasOnly?: boolean}) {
  const {data, t, farm, lang, snapshot, manager, online, call, run, refresh} = useFarm(); const [events, setEvents] = useState<CameraEvent[]>([]); const createId = useRef(crypto.randomUUID());
  async function loadEvents() {if (!manager || !online) return; const result = await call<{items: CameraEvent[]}>(`/v1/farms/${farm.id}/camera-events`); setEvents(result.items);}
  useEffect(() => {if (camerasOnly && manager) void run(loadEvents);}, [camerasOnly, farm.id, online]);
  const assets = data.assets.filter(a => !camerasOnly || a.category === 'camera');
  return <><PageHead title={camerasOnly ? t.security : t.equipment} subtitle={camerasOnly ? t.securityHint : t.hardwareIntro}/>{manager && <Section title={t.newAsset}><ExpandForm title={t.newAsset}><Form onSubmit={async (f, form) => {const ok = await run(async () => {if (!online) throw new Error('online_required'); await call(`/v1/farms/${farm.id}/assets`, jsonBody({id: createId.current, name: formValue(f, 'name'), category: camerasOnly ? 'camera' : formValue(f, 'category'), model: formValue(f, 'model') || null, protocol: formValue(f, 'protocol'), parentAssetId: formValue(f, 'parentAssetId') || null})); createId.current=crypto.randomUUID(); await refresh();}, t.saved); if (ok) form.reset();}}><Field label={t.assetName}><input name="name" required maxLength={100}/></Field>{!camerasOnly && <Field label={t.category}><select name="category">{['borehole', 'pump', 'pivot', 'valve', 'tank', 'sensor', 'power', 'camera', 'other'].map(kind => <option value={kind} key={kind}>{label(t, kind)}</option>)}</select></Field>}<Field label={t.model} hint={t.optional}><input name="model" maxLength={150}/></Field><Field label={t.protocol}><select name="protocol">{['unconfigured', 'simulator', 'mqtt', 'http', 'modbus'].map(protocol => <option key={protocol} value={protocol}>{protocol === 'unconfigured' || protocol === 'simulator' ? label(t, protocol) : protocol.toUpperCase()}</option>)}</select></Field><Field label={t.parentAsset}><select name="parentAssetId"><option value="">{t.none}</option>{data.assets.map(a => <option value={a.id} key={a.id}>{a.name}</option>)}</select></Field><Submit/></Form></ExpandForm></Section>}
    <div className="asset-grid">{assets.map(asset => <AssetCard asset={asset} key={asset.id}/>)}</div>{!assets.length && <Section title={camerasOnly ? t.camera : t.equipment}><Empty icon={camerasOnly ? 'camera' : 'equipment'} title={t.noEquipment}/></Section>}
    {!camerasOnly && online && <EquipmentObservations farmId={farm.id} session={snapshot.identity.token} lang={lang}/>}
    {!camerasOnly && online && farm.role === 'owner' && <NodeRedPackages key={`${farm.id}:${snapshot.identity.userId}`}/>}
    {camerasOnly && manager && <><Section title={t.simulation}><ExpandForm title={t.cameraEvent}><Form onSubmit={async f => {await run(async () => {if (!online) throw new Error('online_required'); await call(`/v1/farms/${farm.id}/camera-events`, jsonBody({id: crypto.randomUUID(), assetId: formValue(f, 'assetId'), kind: formValue(f, 'kind'), observedAt: farmTimeToUtc(formValue(f, 'observedAt'), farm.timezone), retentionDays: 7})); await loadEvents();}, t.saved);}}><Field label={t.camera}><select name="assetId" required><option value="">{t.none}</option>{assets.filter(a => a.integration_state === 'simulated').map(a => <option value={a.id} key={a.id}>{a.name}</option>)}</select></Field><Field label={t.kind}><select name="kind"><option value="motion">{t.motion}</option><option value="person">{t.person}</option></select></Field><Field label={t.when}><input name="observedAt" type="datetime-local" required defaultValue={localDateTime(new Date(), farm.timezone)}/></Field><Submit>{t.simulate}</Submit></Form></ExpandForm></Section><Section title={t.cameraEvent} action={<button className="text-button" disabled={!online} onClick={() => void run(loadEvents)}>{t.refresh}</button>}>{events.length ? events.map(event => <article className="incident-row" key={event.id}><div className="split"><strong>{event.name} · {label(t, event.kind)}</strong><Badge value={t.simulated} tone="warning"/></div><p>{displayTime(event.observed_at, lang, farm.timezone)}{event.delayed && ` · ${t.delayed}`}</p>{event.acknowledged_at ? <Badge value={t.acknowledged} tone="success"/> : <button className="secondary" disabled={!online} onClick={() => void run(async () => {await call(`/v1/farms/${farm.id}/camera-events/${event.id}/acknowledge`, jsonBody({})); await loadEvents();}, t.saved)}>{t.acknowledge}</button>}</article>) : <Empty title={t.noData} icon="camera"/>}</Section></>}
  </>;
}
