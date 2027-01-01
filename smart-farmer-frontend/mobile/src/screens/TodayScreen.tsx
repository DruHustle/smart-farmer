import React, { useMemo, useRef, useState } from 'react';
import { Text, View, useWindowDimensions } from 'react-native';
import * as Crypto from 'expo-crypto';
import { errorText, label, textFor } from '../i18n';
import { recentRecords, tasksByDueDate } from '../today';
import { farmNow, farmTimeToIso, formatFarmTime } from '../time';
import { decimalText } from '../product';
import type { Language, Task, TaskStatus } from '../types';
import { Button, Card, Choice, Field, Notice, Sheet, styles } from '../ui';
import type { Workspace } from '../use-workspace';
import { c, dateField, Form, memberOptions, projectOptions, selectField, textField } from '../completion-ui';

/** The second tap. An answer saves at once, and its words are what the farm keeps as the record of the work. */
function FinishTask({ work, language, task, onSaved }: { work: Workspace; language: Language; task: Task; onSaved: () => Promise<void> }) {
  const [note, setNote] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  // One id for as long as this sheet is open: neither a double tap nor a try after an error can save twice.
  const [id] = useState(() => Crypto.randomUUID());
  const saving = useRef(false);
  const requested = task.required_evidence?.trim();

  async function save(status: TaskStatus, answer: string) {
    if (saving.current) return;
    const details = note.trim();
    if (status === 'completed' && requested && !details) { setError(new Error('required')); return; }
    saving.current = true; setBusy(true); setError(null);
    try {
      await work.repository.enqueue({ id, farmId: work.farmId, kind: 'task-status', resourceId: task.id, body: { version: task.version, status, evidence: details ? `${answer}: ${details}` : answer }, state: 'pending', attempts: 0, lastError: null, createdAt: new Date().toISOString() });
      await onSaved();
    } catch (value) { saving.current = false; setBusy(false); setError(value); }
  }

  return <>
    {error ? <Notice error text={errorText(language, error)} /> : null}
    <Field testID="task-note" label={c(language, requested ? 'requiredEvidence' : 'optionalNote')} hint={requested || undefined} value={note} onChangeText={setNote} multiline maxLength={2000} />
    <Button testID="task-done-as-planned" title={c(language, 'doneAsPlanned')} disabled={busy} onPress={() => { void save('completed', c(language, 'doneAsPlanned')); }} />
    {/* A task has no "partly" state. The work is under way, so it stays open as started, with this answer on it. */}
    <View style={{ gap: 6 }}>
      <Button secondary testID="task-done-partly" title={c(language, 'donePartly')} disabled={busy} onPress={() => { void save('started', c(language, 'donePartly')); }} />
      <Text style={styles.caption}>{c(language, 'donePartlyHint')}</Text>
    </View>
  </>;
}

export function TodayScreen({ work, language, onRecord }: { work: Workspace; language: Language; onRecord: () => void }) {
  const t = textFor(language);
  const { width, fontScale } = useWindowDimensions();
  const [task, setTask] = useState<Task | null>(null);
  const [finishing, setFinishing] = useState('');
  const [status, setStatus] = useState<TaskStatus>('started');
  const [evidence, setEvidence] = useState('');
  const [reason, setReason] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [newTask, setNewTask] = useState(false);
  const snapshot = work.snapshot;
  const saving = useRef(false);
  const [savingStatus, setSavingStatus] = useState(false);
  const tasks = useMemo(() => tasksByDueDate(snapshot?.tasks || [], showAll), [snapshot?.tasks, showAll]);
  const records = useMemo(() => snapshot ? recentRecords(snapshot, work.mutations) : [], [snapshot, work.mutations]);
  if (!snapshot) return <Notice text={t.neverSynced} />;
  // A record that names the task completes it too, so it counts as waiting until the server has it.
  const waiting = (item: Task) => work.mutations.some(mutation => mutation.state !== 'resolved' && (mutation.kind === 'task-status' ? mutation.resourceId === item.id : mutation.kind === 'activity' && mutation.body.taskId === item.id));
  // The server takes this from an owner, a manager, or the worker the task belongs to.
  const finishable = (item: Task) => !['completed', 'cancelled'].includes(item.status) && !waiting(item)
    && (work.canManage || work.selectedFarm?.role === 'worker' && item.assignee_id === work.session.userId);
  // Read from the farm each time: the sheet closes by itself if the task is finished or given to someone else meanwhile.
  const finishTask = snapshot.tasks.find(item => item.id === finishing && finishable(item));
  // Forgotten once it is closed, so it cannot open again by itself when the task does.
  if (finishing && !finishTask) setFinishing('');
  const column = width / Math.max(1, fontScale) >= 800 ? { flexBasis: '48%' as const, flexGrow: 1 } : { width: '100%' as const };

  async function saved() {
    await work.reloadLocal(); setTask(null); setFinishing(''); work.setNotice('savedLocally'); if (work.online) void work.sync();
  }

  async function saveStatus() {
    if (!task || saving.current) return;
    saving.current = true; setSavingStatus(true);
    try {
      if (status === 'completed' && !evidence.trim() || ['blocked', 'cancelled'].includes(status) && !reason.trim()) throw new Error('required');
      const id = Crypto.randomUUID();
      await work.repository.enqueue({ id, farmId: work.farmId, kind: 'task-status', resourceId: task.id, body: { version: task.version, status, evidence: evidence.trim(), reason: reason.trim() }, state: 'pending', attempts: 0, lastError: null, createdAt: new Date().toISOString() });
      await saved();
    } catch (value) { work.setError(value); } finally { saving.current = false; setSavingStatus(false); }
  }

  return <>
    <View style={styles.between}><View style={{ flexShrink: 1 }}><Text accessibilityRole="header" style={styles.title}>{t.today}</Text><Text style={styles.muted}>{farmNow(snapshot.farm.timezone).slice(0, 10)} · {snapshot.farm.timezone}</Text></View><Button title={t.record} onPress={onRecord} testID="today-record" /></View>
    <View style={styles.grid}>
      <Card title={t.tasks} style={column}><Button secondary title={c(language, showAll ? 'open' : 'history')} onPress={() => setShowAll(!showAll)} />
        {tasks.length ? tasks.map(item => {
          const editable = work.canManage || item.assignee_id === work.session.userId;
          return <View key={item.id} style={styles.item}><Text style={styles.text}>{item.title}</Text><Text style={styles.caption}>{label(language, item.status)}{item.due_at ? ` · ${Date.parse(item.due_at) < Date.now() && !['completed', 'cancelled'].includes(item.status) ? t.taskOverdue : t.due} ${formatFarmTime(item.due_at, snapshot.farm.timezone, language)}` : ''}</Text>{item.instructions ? <Text style={styles.muted}>{item.instructions}</Text> : null}
            {waiting(item) ? <Text style={styles.caption}>{t.taskPending}</Text> : editable ? <View style={styles.row}>
              {finishable(item) ? <View style={{ flexGrow: 1 }}><Button testID={`task-done-${item.id}`} title={c(language, 'done')} accessibilityLabel={`${c(language, 'done')}: ${item.title}`} onPress={() => setFinishing(item.id)} /></View> : null}
              <View style={finishable(item) ? null : { flexGrow: 1 }}><Button secondary title={t.edit} onPress={() => { setTask(item); setStatus(item.status === 'planned' ? 'started' : 'completed'); setEvidence(''); setReason(''); }} /></View>
            </View> : null}
          </View>;
        }) : <Text style={styles.muted}>{t.empty}</Text>}
        {work.canManage ? <Button secondary title={t.newTask} onPress={() => setNewTask(true)} /> : null}
      </Card>
      <Card title={t.recent} style={column}>
        {records.map(({ activity, state }, index) => <View key={activity.id} style={[styles.item, index === records.length - 1 && { borderBottomWidth: 0, paddingBottom: 0 }]}>
          <Text style={styles.label}>{label(language, activity.kind)} · {snapshot.projects.find(project => project.id === activity.project_id)?.name || t.project}</Text>
          <Text style={styles.caption}>{formatFarmTime(activity.observed_at, snapshot.farm.timezone, language)} · {t[state]}</Text>
          {activity.kind === 'cost' && activity.amount != null && activity.currency
            ? <Text style={styles.text}>{decimalText(activity.amount, language)} {activity.currency}</Text>
            : activity.quantity != null && activity.unit ? <Text style={styles.text}>{decimalText(activity.quantity, language)} {activity.unit}</Text> : null}
          {activity.note ? <Text style={styles.text}>{activity.note}</Text> : null}
        </View>)}
        {!records.length ? <Text style={styles.muted}>{t.empty}</Text> : null}
      </Card>
    </View>
    {snapshot.assets.some(asset => ['offline', 'degraded'].includes(asset.integration_state)) ? <Card title={t.equipment}>{snapshot.assets.filter(asset => ['offline', 'degraded'].includes(asset.integration_state)).map(asset => <Text key={asset.id} style={styles.text}>{asset.name} · {label(language, asset.integration_state)}</Text>)}</Card> : null}
    <Sheet title={finishTask?.title || t.task} visible={Boolean(finishTask)} onClose={() => setFinishing('')} closeLabel={t.close} keyboardDismissLabel={t.hideKeyboard}>
      {finishTask ? <FinishTask key={finishTask.id} work={work} language={language} task={finishTask} onSaved={saved} /> : null}
    </Sheet>
    <Sheet title={task?.title || t.task} visible={Boolean(task)} onClose={() => setTask(null)} closeLabel={t.close} keyboardDismissLabel={t.hideKeyboard}>
      {work.error ? <Notice error text={errorText(language, work.error)} /> : null}
      <Choice label={t.stage} value={status} onChange={setStatus} closeLabel={t.close} options={(['started', 'completed', 'blocked', ...(work.canManage ? ['cancelled'] : [])] as TaskStatus[]).map(value => ({ value, label: label(language, value) }))} />
      <Field label={t.evidence} value={evidence} onChangeText={setEvidence} multiline maxLength={2000} /><Field label={t.reason} value={reason} onChangeText={setReason} multiline maxLength={2000} />
      <Button title={t.save} busy={savingStatus} onPress={() => { void saveStatus(); }} />
      {task && work.canManage ? <Form work={work} language={language} title={c(language, 'taskDetails')} includeId={false} fields={[textField('title', true, { maxLength: 200 }), textField('instructions', false, { multiline: true }), dateField('dueAt', false), selectField('assigneeId', memberOptions(work)), textField('reason', true, { maxLength: 1000 })]} initial={{ ...task, dueAt: task.due_at ? farmNow(snapshot.farm.timezone, new Date(task.due_at)) : '', assigneeId: task.assignee_id }} submit={body => work.api.request(`/v1/farms/${work.farmId}/tasks/${task.id}`, 'PATCH', { ...body, dueAt: body.dueAt ?? null, assigneeId: body.assigneeId ?? null, version: task.version })} onSaved={async () => { setTask(null); await work.refresh(); }} /> : null}
    </Sheet>
    <Sheet title={t.newTask} visible={newTask} onClose={() => setNewTask(false)} closeLabel={t.close} keyboardDismissLabel={t.hideKeyboard}>
      <Form work={work} language={language} fields={[textField('title', true, { maxLength: 200 }), textField('instructions', false, { multiline: true }), selectField('projectId', projectOptions(work)), selectField('assigneeId', memberOptions(work)), dateField('dueAt', false)]} submit={body => work.api.request(`/v1/farms/${work.farmId}/tasks`, 'POST', body)} onSaved={async () => { setNewTask(false); await work.refresh(); }} />
    </Sheet>
  </>;
}
