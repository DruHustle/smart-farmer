import type {FarmData} from '../types';
export type SetupStep = {page: 'farm' | 'stock' | 'people' | 'tasks'; done: boolean};
/** The first things an owner or manager does before the app is useful to their team. */
export function setupSteps(data: Pick<FarmData, 'projects' | 'stock' | 'members' | 'tasks'>): SetupStep[] {
  return [{page: 'farm', done: data.projects.length > 0}, {page: 'stock', done: data.stock.length > 0}, {page: 'people', done: data.members.length > 1}, {page: 'tasks', done: data.tasks.length > 0}];
}
export function showSetupGuide(steps: SetupStep[], manager: boolean, farmId: string, hiddenGuides: string[] = []): boolean {
  return manager && !hiddenGuides.includes(farmId) && steps.some(step => !step.done);
}
