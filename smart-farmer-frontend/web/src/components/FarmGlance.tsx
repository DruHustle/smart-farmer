import {useFarm} from '../context';
import {animalsNeedingCare, weatherToday} from '../lib/farm-glance';
import {useFreshnessClock} from '../lib/freshness-clock';
import {hasAlertLevel, isLowStock} from '../lib/low-stock';
import {forecastIsStale} from '../lib/monitoring';
import {useResource} from '../lib/resources';
import {displayNumber, displayTime} from '../lib/time';
import {label} from '../locales';
import {asObject, text} from './completion';
import {Icon} from './ui';

/** More cards than this would push today's work off the first screen. */
const shownFields = 6;
/** What a farmer looks for first: the fields, today's weather, what is running low and which animals need someone. */
export function FarmGlance() {
  const {data, farm, t, lang, navigate, online} = useFarm();
  const now = useFreshnessClock();
  const active = data.projects.filter(project => project.status === 'active');
  const weather = useResource<Record<string, unknown>>(active.length ? `/v1/farms/${farm.id}/weather` : null, {});
  if (!active.length) return null;
  const fields = active.filter(project => project.enterprise_type === 'crop');
  const hasAnimals = active.length > fields.length;
  const forecast = asObject(weather.value.forecast);
  const today = weather.value.locationMatched === false ? null : weatherToday(asObject(forecast.hourly), farm.timezone);
  // An old forecast is still useful in the field, so it stays and says how old it is.
  const stale = forecastIsStale(weather.value, online && !weather.failed, now);
  const low = data.stock.filter(isLowStock);
  const care = animalsNeedingCare(active, data.tasks, data.incidents, farm.timezone);
  const number = (value: unknown, decimals = 0) => displayNumber(value, lang, decimals);
  return <section className="farm-glance" aria-labelledby="farm-glance-title">
    <h2 id="farm-glance-title">{t.farmGlance}</h2>
    {fields.length > 0 && <ul className="field-cards" aria-label={t.fields}>{fields.slice(0, shownFields).map(field => <li key={field.id}>
      <button type="button" className="field-card" onClick={() => navigate('farm', {projectId: field.id})}>
        <strong>{field.name}</strong>
        <span>{[field.crop, field.stage].filter(Boolean).join(' · ') || label(t, field.enterprise_type)}</span>
        <small className={field.irrigation ? 'irrigated' : ''}><Icon name={field.irrigation ? 'water' : 'weather'} size={15}/>{[field.irrigation ? t.irrigated : t.rainFed, field.area_ha ? `${number(field.area_ha, 2)} ha` : ''].filter(Boolean).join(' · ')}</small>
      </button></li>)}</ul>}
    {fields.length > shownFields && <button type="button" className="text-button all-fields" onClick={() => navigate('farm')}>{t.allFields} ({number(fields.length)})<Icon name="chevron" size={15}/></button>}
    <div className="glance-tiles">
      {today && <button type="button" className="glance-tile" onClick={() => navigate('weather')}><Icon name="weather" size={22}/><span><small>{t.weatherToday}</small><strong>{number(today.low)}–{number(today.high)} °C</strong><span>{t.rainExpected}: {number(today.rain, 1)} mm{today.wind !== null && <> · {t.windUpTo} {number(today.wind)} km/h</>}</span>{stale && <em className="stale">{t.stale} · {displayTime(text(forecast.fetchedAt), lang, farm.timezone)}</em>}{text(forecast.attribution) && <em>{text(forecast.attribution)}</em>}</span></button>}
      {data.stock.some(hasAlertLevel) && <button type="button" className="glance-tile" onClick={() => navigate('stock')}><Icon name="stock" size={22}/><span><small>{t.lowStock}</small>{low.length ? low.slice(0, 3).map(item => <span key={item.id}><strong>{item.name}</strong> {number(item.quantity, 2)} {label(t, item.unit)}</span>) : <span>{t.nothingLow}</span>}</span></button>}
      {hasAnimals && <button type="button" className="glance-tile" onClick={() => care.length === 1 ? navigate('farm', {projectId: care[0].project.id}) : navigate(care.some(item => item.urgent) ? 'incidents' : 'farm')}><Icon name="animal" size={22}/><span><small>{t.animalsNeedCare}</small>{care.length ? care.slice(0, 3).map(item => <span key={item.project.id}><strong>{item.project.name}</strong> {item.reason}</span>) : <span>{t.noAnimalsNeedCare}</span>}</span></button>}
    </div>
  </section>;
}
