import type {Task} from '../types';

export function prioritiseTasks(tasks: Task[]): Task[] {
  const due = (task: Task) => {
    const time = task.due_at ? Date.parse(task.due_at) : NaN;
    return Number.isFinite(time) ? time : Infinity;
  };
  return tasks.filter(task => !['completed', 'cancelled'].includes(task.status))
    .sort((left, right) => due(left) - due(right));
}
