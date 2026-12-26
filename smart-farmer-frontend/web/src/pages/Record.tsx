import {useEffect, useRef, useState, type FormEvent} from 'react';
import {draftFieldNames, updateActivityDraft} from '../lib/activity-draft';
import {useFarm} from '../context';
import {label} from '../locales';
import {farmTimeToUtc, localDateTime} from '../lib/time';
import {DemoLimit, FormProblem} from '../components/DemoBar';
import {Field, Form, Modal, StockSelect, Submit, VoiceRecorder, formNumber, formValue, Icon} from '../components/ui';

const mimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'audio/mp4', 'audio/mpeg', 'audio/webm', 'audio/wav']);
export async function prepareFile(file: File, compact = true, allowDocuments = false): Promise<{mimeType: string; dataBase64: string; filename: string}> {
  let blob: Blob = file;
  if (compact && file.type.startsWith('image/') && ['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    const image = await createImageBitmap(file); const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas'); canvas.width = Math.round(image.width * scale); canvas.height = Math.round(image.height * scale);
    const context = canvas.getContext('2d'); if (!context) throw new Error('attachment_type'); context.drawImage(image, 0, 0, canvas.width, canvas.height); image.close();
    blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('attachment_type')), 'image/jpeg', 0.8));
  }
  const type = blob.type.split(';')[0];
  if (!mimeTypes.has(type) && !(allowDocuments && type === 'application/pdf')) throw new Error('attachment_type');
  if (blob.size > 5 * 1024 * 1024) throw new Error('attachment_too_large');
  const bytes = new Uint8Array(await blob.arrayBuffer()); let binary = '';
  for (let i = 0; i < bytes.length; i += 16_384) binary += String.fromCharCode(...bytes.subarray(i, i + 16_384));
  return {mimeType: type, dataBase64: btoa(binary), filename: file.name};
}
export function RecordActivity({initialProject, onClose}: {initialProject: string; onClose: () => void}) {
  const {data, t, farm, run, enqueue, vault, manager, snapshot, demo, notice} = useFarm(); const [refused, setRefused] = useState(false);
  const slot = initialProject || 'farm';
  const [initial] = useState(() => data.activityDrafts?.[slot]);
  const firstProject = initialProject || data.projects.find(project => project.status !== 'closed')?.id || '';
  const [projectId, setProjectId] = useState(initial?.fields.projectId || firstProject);
  const selectedProject = data.projects.find(project => project.id === projectId);
  const firstKind = farm.role === 'adviser' ? 'observation' : 'work';
  const [kind, setKind] = useState(initial?.fields.kind || firstKind);
  const [stockId, setStockId] = useState(initial?.fields.stockItemId || '');
  const [files, setFiles] = useState<File[]>([]);
  const [observedAt] = useState(() => initial?.fields.observedAt || localDateTime(new Date(), farm.timezone));
  const [draftStatus, setDraftStatus] = useState<'saved' | 'saving' | 'failed' | ''>(initial ? 'saved' : '');
  const [draftId] = useState(() => initial?.id || crypto.randomUUID());
  const fields = useRef({...initial?.fields, projectId, kind, observedAt} as Record<string, string>);
  const revision = useRef(0), saved = useRef(0), saving = useRef(false), mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const writing = useRef(Promise.resolve(true));
  function flush() {
    if (timer.current) clearTimeout(timer.current);
    const changed = revision.current;
    if (changed === saved.current) return writing.current;
    const draft = {id: draftId, fields: {...fields.current}};
    writing.current = vault.mutate(next => updateActivityDraft(next, farm, slot, draft)).then(() => {
      saved.current = changed;
      if (mounted.current && changed === revision.current) setDraftStatus('saved');
      return true;
    }).catch(() => { if (mounted.current) setDraftStatus('failed'); return false; });
    return writing.current;
  }
  useEffect(() => {
    mounted.current = true;
    const hidden = () => {if (document.visibilityState === 'hidden' && !saving.current) void flush();};
    document.addEventListener('visibilitychange', hidden);
    return () => {mounted.current = false; document.removeEventListener('visibilitychange', hidden); if (!saving.current && timer.current) void flush();};
  }, []);
  function capture(event: FormEvent<HTMLDivElement>) {
    if (saving.current) return;
    const input = event.target as HTMLInputElement;
    if (!draftFieldNames.has(input.name)) return;
    fields.current[input.name] = input.value;
    if (input.name === 'projectId') {fields.current.kind = firstKind; fields.current.taskId = ''; fields.current.stockItemId = '';}
    if (input.name === 'kind') fields.current.stockItemId = '';
    revision.current++;
    setDraftStatus('saving');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {void flush();}, 250);
  }
  async function discard() {
    if (saving.current || !window.confirm(t.discardActivityDraft)) return;
    saving.current = true;
    if (timer.current) clearTimeout(timer.current);
    await writing.current;
    try {
      await vault.mutate(next => {
        const drafts = next.data[farm.id]?.activityDrafts;
        if (drafts?.[slot]?.id === draftId) delete drafts[slot];
      });
      onClose();
    } catch {saving.current = false; setDraftStatus('failed');}
  }
  async function close() {if (!saving.current && await flush()) onClose();}
  const stockKind = kind === 'input_use' || kind === 'harvest'; const stock = data.stock.find(s => s.id === stockId);
  return <Modal title={t.record} onClose={() => void close()}><p className="muted">{demo ? t.demoHint : t.recordHint}</p>
    <div onChange={capture}><Form onSubmit={async f => {
    if (saving.current) return;
    saving.current = true; setRefused(false);
    if (timer.current) clearTimeout(timer.current);
    await writing.current;
    const success = await run(async () => {
      const id = draftId, projectId = formValue(f, 'projectId'); const quantity = formNumber(f, 'quantity'); const unit = stockKind ? stock?.unit ?? null : formValue(f, 'unit') || null;
      if ((quantity === null) !== (unit === null)) throw new Error('invalid_input');
      if (stockKind && (!stock || quantity === null || quantity <= 0)) throw new Error('stock_required');
      const payload: Record<string, unknown> = {id, projectId, kind, observedAt: farmTimeToUtc(formValue(f, 'observedAt'), farm.timezone), note: formValue(f, 'note'), quantity, unit};
      const taskId = formValue(f, 'taskId'); if (taskId) {const task = data.tasks.find(row => row.id === taskId); if (!task || task.project_id !== projectId) throw new Error('invalid_input'); payload.taskId = taskId; payload.taskVersion = task.version;}
      if (stockKind) payload.stockItemId = stockId;
      if (kind === 'cost') {payload.amount = formNumber(f, 'amount'); payload.currency = formValue(f, 'currency').toUpperCase();}
      const media = await Promise.all(files.map(async file => ({id: crypto.randomUUID(), file: await prepareFile(file, snapshot.preferences?.compactPhotos ?? true)})));
      for (const item of media) await vault.storeAttachment(item.id, item.file);
      // All queue entries commit together; uploads still run independently after metadata syncs.
      await enqueue([
        {id, farmId: farm.id, path: `/v1/farms/${farm.id}/activities`, method: 'POST', payload, label: kind},
        ...media.map(item => ({id: item.id, farmId: farm.id, path: `/v1/farms/${farm.id}/media`, method: 'POST' as const, payload: {id: item.id, activityId: id}, label: item.file.mimeType.startsWith('image/') ? 'photograph' : 'voiceNote', mediaId: item.id}))
      ]);
    });
    if (success) onClose();
    else {setRefused(true); saving.current = false; await flush();}
  }}>
    <Field label={t.project}><select name="projectId" required value={projectId} onChange={e => {setProjectId(e.target.value); setKind(farm.role === 'adviser' ? 'observation' : 'work'); setStockId('');}}>{data.projects.filter(p => p.status !== 'closed').map(p => <option value={p.id} key={p.id}>{p.name}</option>)}</select></Field>
    <Field label={t.kind}><select name="kind" value={kind} onChange={e => {setKind(e.target.value); setStockId('');}}>{(farm.role==='adviser'?['observation',...(selectedProject?.enterprise_type==='crop'?['rain']:[])]:['work', 'observation', ...(selectedProject?.enterprise_type === 'crop' ? ['rain', 'irrigation', 'harvest', 'input_use'] : []), ...(manager ? ['cost'] : [])]).map(k => <option key={k} value={k}>{label(t, k)}</option>)}</select></Field>
    {farm.role!=='adviser'&&<Field label={t.linkedTask}><select name="taskId" defaultValue={initial?.fields.taskId}><option value="">{t.none}</option>{data.tasks.filter(task => task.project_id === projectId && !['completed', 'cancelled'].includes(task.status) && (manager || task.assignee_id === snapshot.identity.userId)).map(task => <option value={task.id} key={task.id}>{task.title}</option>)}</select></Field>}
    <Field label={t.when} hint={`${t.farmTime}: ${farm.timezone}`}><input name="observedAt" type="datetime-local" required defaultValue={observedAt}/></Field>
    <Field label={t.note}><textarea name="note" defaultValue={initial?.fields.note} rows={3} maxLength={4000}/></Field>
    {stockKind && <StockSelect required value={stockId} onChange={setStockId}/>}
    {kind !== 'cost' && <div className="field-row"><Field label={t.quantity}><input name="quantity" defaultValue={initial?.fields.quantity} type="number" min={stockKind ? '0.000001' : '0'} step="any" required={stockKind}/></Field><Field label={t.unit}>{stockKind ? <input name="unit" value={stock?.unit ?? ''} readOnly/> : <select name="unit" defaultValue={initial?.fields.unit}><option value="">{t.none}</option>{['mm', 'l', 'h', 'kg', 'count', '°C', 'pH'].map(unit => <option value={unit} key={unit}>{unit}</option>)}</select>}</Field></div>}
    {kind === 'cost' && <div className="field-row"><Field label={t.amount}><input name="amount" defaultValue={initial?.fields.amount} type="number" min="0" step="0.01" required/></Field><Field label={t.currency}><input name="currency" defaultValue={initial?.fields.currency} required minLength={3} maxLength={3} pattern="[A-Za-z]{3}" placeholder="USD" autoCapitalize="characters"/></Field></div>}
    {demo ? <DemoLimit text={t.demoNoFiles}/> : <details className="attachment-disclosure"><summary><Icon name="camera"/>{t.photograph} / {t.voiceNote}</summary><p className="muted small">{t.attachmentHint}</p><Field label={t.photograph}><input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={e => {const file = e.target.files?.[0]; if (file) setFiles(prev => [...prev, file]);}}/></Field><VoiceRecorder onFile={file => setFiles(prev => [...prev, file])}/><Field label={t.voiceNote}><input type="file" accept="audio/mp4,audio/mpeg,audio/webm,audio/wav" onChange={e => {const file = e.target.files?.[0]; if (file) setFiles(prev => [...prev, file]);}}/></Field>{files.map((file, i) => <div className="attachment-row" key={`${file.name}-${i}`}><span>{file.name} · {(file.size / 1024).toFixed(0)} KB</span><button type="button" className="icon-button" aria-label={t.removeDraft} onClick={() => setFiles(prev => prev.filter((_, j) => j !== i))}><Icon name="close" size={16}/></button></div>)}</details>}
    {refused && notice && <FormProblem text={notice}/>}<Submit/>
  </Form></div>
    {!demo && draftStatus && <p role="status" className="muted small">{draftStatus === 'saved' ? t.activityDraftSaved : draftStatus === 'saving' ? t.working : t.activityDraftFailed}</p>}
    {files.length > 0 && <p className="muted small">{t.draftFilesHint}</p>}
    {!demo && draftStatus && <button type="button" className="text-button" onClick={() => void discard()}>{t.removeDraft}</button>}
  </Modal>;
}
