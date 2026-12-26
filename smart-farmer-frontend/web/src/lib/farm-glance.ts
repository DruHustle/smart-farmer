import type {Incident, Project, Task} from '../types';
import {farmDate} from './time.ts';

export type DayWeather = {low: number; high: number; rain: number | null; wind: number | null};
const numbers = (value: unknown): Array<number | null> => Array.isArray(value) ? value.map(item => typeof item === 'number' && Number.isFinite(item) ? item : null) : [];

/**
 * Today on the farm's own calendar, from the hourly forecast. Nothing is shown when the forecast does not cover today.
 * Rain is unknown, never 0, as soon as one hour of today has no amount.
 */
export function weatherToday(hourly: Record<string, unknown>, timeZone: string, now = new Date()): DayWeather | null {
  const today = farmDate(now, timeZone);
  const times = Array.isArray(hourly.time) ? hourly.time.map(String) : [];
  const hours = times.flatMap((time, index) => Number.isFinite(Date.parse(time)) && farmDate(time, timeZone) === today ? [index] : []);
  const pick = (key: string) => {const series = numbers(hourly[key]); return hours.map(index => series[index] ?? null);};
  const known = (values: Array<number | null>) => values.filter(value => value !== null);
  const temperature = known(pick('temperature_2m')), rain = pick('precipitation'), wind = known(pick('wind_speed_10m'));
  if (!temperature.length) return null;
  return {low: Math.min(...temperature), high: Math.max(...temperature), rain: known(rain).length === rain.length ? known(rain).reduce((sum, value) => sum + value, 0) : null, wind: wind.length ? Math.max(...wind) : null};
}

/** Livestock with a problem still open, or with work due by the end of today on the farm's calendar. */
export type AnimalCare = {project: Project; reason: string; urgent: boolean};
export function animalsNeedingCare(projects: Project[], tasks: Task[], incidents: Incident[], timeZone: string, now = new Date()): AnimalCare[] {
  const today = farmDate(now, timeZone);
  return projects.filter(project => project.enterprise_type !== 'crop' && project.status === 'active').flatMap((project): AnimalCare[] => {
    const incident = incidents.find(item => item.project_id === project.id && item.status !== 'resolved');
    if (incident) return [{project, reason: incident.title, urgent: true}];
    const task = tasks.find(item => item.project_id === project.id && !['completed', 'cancelled'].includes(item.status) && item.due_at && farmDate(item.due_at, timeZone) <= today);
    return task ? [{project, reason: task.title, urgent: false}] : [];
  });
}
