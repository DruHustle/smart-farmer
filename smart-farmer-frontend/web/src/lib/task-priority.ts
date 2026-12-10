import type {Task} from '../types';
import {farmDate} from './time.ts';

const closed = (task: Pick<Task, 'status'>) => ['completed', 'cancelled'].includes(task.status);
const dueTime = (task: Pick<Task, 'due_at'>) => {
  const time = task.due_at ? Date.parse(task.due_at) : NaN;
  return Number.isFinite(time) ? time : Infinity;
};

/** Open work, earliest due first (overdue work therefore leads). */
export function prioritiseTasks(tasks: Task[]): Task[] {
  return tasks.filter(task => !closed(task)).sort((left, right) => dueTime(left) - dueTime(right));
}

/** Full task list: open work by due date, then finished work, most recently due first. */
export function orderTasks(tasks: Task[]): Task[] {
  const finished = tasks.filter(closed).sort((left, right) => {
    const a = dueTime(left), b = dueTime(right);
    return (b === Infinity ? -Infinity : b) - (a === Infinity ? -Infinity : a);
  });
  return [...prioritiseTasks(tasks), ...finished];
}

export function isOverdue(task: Pick<Task, 'due_at' | 'status'>, now = Date.now()): boolean {
  return !closed(task) && dueTime(task) < now;
}

/** Farm-calendar day of a due time relative to now: today, tomorrow or neither. */
export function dueDay(dueAt: string | null, timeZone: string, now = new Date()): 'today' | 'tomorrow' | null {
  if (!dueAt || !Number.isFinite(Date.parse(dueAt))) return null;
  const due = farmDate(dueAt, timeZone), today = farmDate(now, timeZone);
  if (due === today) return 'today';
  const next = new Date(today + 'T00:00:00Z'); next.setUTCDate(next.getUTCDate() + 1);
  return due === next.toISOString().slice(0, 10) ? 'tomorrow' : null;
}
