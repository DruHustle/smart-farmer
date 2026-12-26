import {farmDate, farmTimeToUtc} from '../lib/time.ts';
import {tx, type SampleText} from './text.ts';

/**
 * One invented farm. Nobody and nothing in it is real: people are roles, buyers and suppliers are marked as
 * samples, there are no phone numbers, e-mail addresses or coordinates, and every date is relative to now.
 */
export type Row = {id: string; [key: string]: unknown};
export const timezone = 'Africa/Harare';
export const sampleId = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
export const farmId = sampleId(1), managerId = sampleId(11);
const fieldTeam = sampleId(12), livestockTeam = sampleId(13);
export const ids = {
  river: sampleId(101), hill: sampleId(102), garden: sampleId(103), east: sampleId(104), valley: sampleId(105),
  layers: sampleId(111), broilers: sampleId(112), fish: sampleId(113),
  layerFeed: sampleId(201), diesel: sampleId(202), topDressing: sampleId(203), eggs: sampleId(204), broilerFeed: sampleId(205), tomatoes: sampleId(206), fishFeed: sampleId(207),
  pump: sampleId(301), drip: sampleId(302), tractor: sampleId(303),
};
export type Money = {id: string; kind: 'cost' | 'revenue' | 'payment'; projectId: string | null; category: string; amount: number; at: string; note: SampleText | string; invoiceId?: string};

export const soilMoisture = tx('Soil moisture', 'Hunyoro hwevhu', 'Ubumanzi bomhlabathi');
export function createSample(now: Date) {
  const today = farmDate(now, timezone);
  /** A calendar day on the farm, counted from today. */
  const day = (offset: number) => {const date = new Date(`${today}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + offset); return date.toISOString().slice(0, 10);};
  const at = (offset: number, time: string) => farmTimeToUtc(`${day(offset)}T${time}`, timezone);
  const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  /** Later today, on a half hour; never tomorrow, however late the demo is opened. */
  const laterToday = (hours: number) => {
    const half = 1_800_000, next = Math.ceil((now.getTime() + hours * 3_600_000) / half) * half;
    return new Date(Math.min(next, Date.parse(at(0, '23:30')))).toISOString();
  };
  let next = 1000;
  const id = () => sampleId(next++);

  const crop = (row: {id: string; name: SampleText; crop: SampleText; irrigation: boolean; planted: number; area: number; stage: SampleText; objective: SampleText; location: string}): Row => ({
    id: row.id, name: row.name, crop: row.crop, irrigation: row.irrigation, planting_date: day(-row.planted), variety: tx('Medium season', 'Yemwaka wepakati', 'Eyesikhathi esiphakathi'), objective: row.objective, area_ha: row.area,
    stage: row.stage, enterprise_type: 'crop', status: 'active', version: 1, as_of_date: null, opening_count: null, current_count: null, location_id: row.location, onboarding_mode: 'new', count_basis: 'unknown',
  });
  const herd = (row: {id: string; name: SampleText; type: string; opening: number; current: number; since: number; stage: SampleText; location: string}): Row => ({
    id: row.id, name: row.name, crop: null, irrigation: false, planting_date: null, variety: null, objective: null, area_ha: null, stage: row.stage, enterprise_type: row.type, status: 'active',
    version: 1, as_of_date: day(-row.since), opening_count: row.opening, current_count: row.current, location_id: row.location, onboarding_mode: 'new', count_basis: 'verified',
  });
  const place = {river: sampleId(401), hill: sampleId(402), garden: sampleId(403), east: sampleId(404), valley: sampleId(405), house: sampleId(406), pond: sampleId(407), store: sampleId(408)};
  const name = {
    river: tx('River Field', 'Munda wekurwizi', 'Insimu yemfuleni'), hill: tx('Hill Field', 'Munda wepachikomo', 'Insimu yeqaqeni'),
    garden: tx('Well Garden', 'Gadheni retsime', 'Isivande somthombo'), east: tx('East Field', 'Munda wekumabvazuva', 'Insimu yempumalanga'),
    valley: tx('Valley Field', 'Munda wemumupata', 'Insimu yesigodini'), layers: tx('Layer house', 'Huku dzemazai', 'Inkukhu zamaqanda'),
    broilers: tx('Broiler batch 4', 'Mabroiler, boka 4', 'Amabroyila, iqembu 4'), fish: tx('Tilapia pond', 'Dziva rehove', 'Idanyana lenhlanzi'),
  };
  const maize = tx('Maize', 'Chibage', 'Umumbu');
  const projects = [
    crop({id: ids.river, name: name.river, crop: maize, irrigation: true, planted: 48, area: 12, stage: tx('10 leaves', 'Mashizha 10', 'Amahlamvu 10'), objective: tx('Grain for sale', 'Chibage chekutengesa', 'Umumbu wokuthengisa'), location: place.river}),
    crop({id: ids.hill, name: name.hill, crop: maize, irrigation: false, planted: 34, area: 8, stage: tx('6 leaves', 'Mashizha 6', 'Amahlamvu 6'), objective: tx('Grain and feed', 'Chikafu nechekupfuyisa', 'Ukudla lokwezifuyo'), location: place.hill}),
    crop({id: ids.garden, name: name.garden, crop: tx('Tomatoes', 'Madomasi', 'Utamatisi'), irrigation: true, planted: 62, area: 1.5, stage: tx('First picking', 'Kutanga kukohwa', 'Ukuvuna kokuqala'), objective: tx('Fresh market', 'Musika', 'Imakethe'), location: place.garden}),
    crop({id: ids.east, name: name.east, crop: tx('Soya beans', 'Soya bhinzi', 'Indumba zesoya'), irrigation: false, planted: 40, area: 6, stage: tx('Flowering', 'Kutumbuka maruva', 'Ukuqhakaza'), objective: tx('Beans for sale and rotation', 'Kutengesa nekuchinja zvirimwa', 'Ukuthengisa lokuntshintsha izilimo'), location: place.east}),
    crop({id: ids.valley, name: name.valley, crop: tx('Sugar beans', 'Bhinzi', 'Indumba'), irrigation: true, planted: 25, area: 4, stage: tx('3 leaves', 'Mashizha 3', 'Amahlamvu 3'), objective: tx('Dry beans for sale', 'Bhinzi dzakaoma dzekutengesa', 'Indumba ezomileyo zokuthengisa'), location: place.valley}),
    herd({id: ids.layers, name: name.layers, type: 'layer', opening: 492, current: 480, since: 160, stage: tx('In lay', 'Dziri kukandira', 'Ziyabekela'), location: place.house}),
    herd({id: ids.broilers, name: name.broilers, type: 'broiler', opening: 1000, current: 962, since: 22, stage: tx('Week 4', 'Vhiki 4', 'Iviki 4'), location: place.house}),
    herd({id: ids.fish, name: name.fish, type: 'fish', opening: 1200, current: 1150, since: 70, stage: tx('Growing', 'Dziri kukura', 'Ziyakhula'), location: place.pond}),
  ];
  const members = [
    {id: managerId, username: tx('Farm manager', 'Maneja wepurazi', 'Umphathi wepulazi'), role: 'manager'},
    {id: fieldTeam, username: tx('Field team', 'Chikwata chemunda', 'Iqembu lensimu'), role: 'worker'},
    {id: livestockTeam, username: tx('Livestock team', 'Chikwata chezvipfuyo', 'Iqembu lezifuyo'), role: 'worker'},
  ];
  const task = (projectId: string | null, assignee: string, due: string, title: SampleText, instructions: SampleText | string = '', done?: SampleText): Row => ({
    id: id(), title, project_id: projectId, assignee_id: assignee, due_at: due, instructions, status: done ? 'completed' : 'planned', version: 1, evidence: done ?? null,
  });
  const tasks = [
    task(ids.river, fieldTeam, laterToday(1), tx('Irrigate River Field', 'Diridza munda wekurwizi', 'Thelela insimu yemfuleni'), tx('Block B, two hours. Check the end of each line.', 'Chikamu B, maawa maviri. Tarisa kumagumo emitsetse.', 'Isigaba B, amahola amabili. Khangela ekucineni kwemizila.')),
    task(ids.layers, livestockTeam, laterToday(3), tx('Collect and grade the eggs', 'Unganidza uronge mazai', 'Qoqa uhlele amaqanda')),
    task(ids.broilers, livestockTeam, laterToday(4), tx('Check the broilers again', 'Tarisa mabroiler zvakare', 'Khangela amabroyila futhi'), tx('Listen for coughing and write down the count.', 'Teerera kukosora wonyora nhamba.', 'Lalela ukukhwehlela ubhale inani.')),
    task(ids.valley, fieldTeam, at(1, '07:00'), tx('Walk the bean rows for pests', 'Famba mumitsetse yebhinzi uchitsvaga zvipukanana', 'Hamba emigqeni yendumba udinga izinambuzane')),
    task(ids.garden, fieldTeam, at(1, '06:30'), tx('Pick and crate the tomatoes', 'Kohwa madomasi uaise mumabhokisi', 'Vuna utamatisi uwufake emabhokisini')),
    task(ids.garden, fieldTeam, at(3, '08:00'), tx('Clean the drip filters', 'Geza mafirita edripu', 'Geza izihluzo zedripu')),
    task(ids.hill, fieldTeam, at(4, '07:00'), tx('Top-dress the maize after rain', 'Isa fetireza kuchibage mushure mekunaya', 'Faka umanyolo emumbini ngemva kwezulu'), tx('Wait until the soil is moist.', 'Mirira kuti ivhu rinyorove.', 'Lindela umhlabathi ube manzi.')),
    task(null, fieldTeam, at(6, '09:00'), tx('Service the irrigation pump', 'Gadzirisa pombi yekudiridza', 'Lungisa iphampu yokuthelela')),
    task(ids.east, fieldTeam, at(-1, '16:00'), tx('Weed the soya beans', 'Sakura soya bhinzi', 'Hlakula indumba zesoya'), '', tx('All 6 hectares done.', 'Mahekita ese 6 apera.', 'Amahektare wonke angu-6 aphelile.')),
  ];
  const activity = (projectId: string, kind: string, when: string, note: SampleText, quantity: number | null = null, unit: string | null = null): Row => ({id: id(), project_id: projectId, kind, observed_at: when, recorded_at: when, note, quantity, unit, amount: null, currency: null});
  const activities = [
    activity(ids.river, 'irrigation', ago(20), tx('Block A watered. Even pressure on every line.', 'Chikamu A chadiridzwa. Mvura yakaenzana mumitsetse yese.', 'Isigaba A sithelelwe. Amanzi alingana emizileni yonke.'), 18, 'mm'),
    activity(ids.valley, 'irrigation', ago(44), tx('Short watering, the top soil was dry.', 'Kudiridza kushoma, ivhu repamusoro ranga rakaoma.', 'Ukuthelela okufutshane, umhlabathi ubomile.'), 10, 'mm'),
    activity(ids.garden, 'harvest', ago(70), tx('First tomatoes picked.', 'Madomasi ekutanga akohwewa.', 'Utamatisi wokuqala uvuniwe.'), 180, 'kg'),
    activity(ids.hill, 'rain', ago(96), tx('Rain gauge read in the morning.', 'Mvura yakayerwa mangwanani.', 'Izulu lilinganiswe ekuseni.'), 14, 'mm'),
    activity(ids.east, 'observation', ago(100), tx('First flowers in most rows.', 'Maruva ekutanga mumitsetse yakawanda.', 'Amaluba okuqala emigqeni eminengi.')),
    activity(ids.river, 'work', ago(290), tx('Weeded blocks A and B.', 'Zvikamu A naB zvasakurwa.', 'Izigaba A lo-B zihlakuliwe.'), 36, 'h'),
  ];
  const item = (row: {id: string; name: SampleText; unit: string; quantity: number; level: number | null; projectId?: string; cost?: number; grade?: SampleText; pack?: number}): Row => ({
    id: row.id, version: 1, name: row.name, unit: row.unit, quantity: row.quantity, reserved_quantity: 0, reorder_level: row.level, project_id: row.projectId ?? null, unit_cost: row.cost ?? null,
    currency: row.cost === undefined ? null : 'USD', grade: row.grade ?? null, location_id: place.store, pack_size: row.pack ?? null, pack_unit: row.pack ? row.unit : null,
  });
  const stock = [
    item({id: ids.layerFeed, name: tx('Layer feed', 'Chikafu chehuku dzemazai', 'Ukudla kwenkukhu zamaqanda'), unit: 'kg', quantity: 140, level: 200, projectId: ids.layers, cost: 0.41, pack: 50}),
    item({id: ids.diesel, name: tx('Diesel', 'Dhiziri', 'Idizili'), unit: 'l', quantity: 85, level: 100, cost: 1.5}),
    item({id: ids.broilerFeed, name: tx('Broiler feed', 'Chikafu chemabroiler', 'Ukudla kwamabroyila'), unit: 'kg', quantity: 620, level: 300, projectId: ids.broilers, cost: 0.52, pack: 50}),
    item({id: ids.topDressing, name: tx('Top-dressing fertiliser', 'Fetireza yekuwedzera', 'Umanyolo wokwengeza'), unit: 'kg', quantity: 1200, level: 400, cost: 0.68, pack: 50}),
    item({id: ids.eggs, name: tx('Eggs, graded', 'Mazai akarongwa', 'Amaqanda ahleliweyo'), unit: 'egg', quantity: 1260, level: null, projectId: ids.layers, grade: tx('Large', 'Makuru', 'Amakhulu'), pack: 30}),
    item({id: ids.tomatoes, name: tx('Tomatoes', 'Madomasi', 'Utamatisi'), unit: 'kg', quantity: 40, level: null, projectId: ids.garden}),
    item({id: ids.fishFeed, name: tx('Fish feed', 'Chikafu chehove', 'Ukudla kwenhlanzi'), unit: 'kg', quantity: 95, level: 40, projectId: ids.fish, cost: 0.9, pack: 25}),
  ];
  const movement = (itemId: string, kind: string, quantity: number, unit: string, when: string, note: SampleText): Row => ({id: id(), item: itemId, kind, quantity, unit, observed_at: when, note});
  const movements = [
    movement(ids.layerFeed, 'consumption', -55, 'kg', ago(26), tx('Daily feed', 'Chikafu chezuva', 'Ukudla kwelanga')), movement(ids.layerFeed, 'purchase', 1000, 'kg', at(-16, '10:00'), tx('Delivery', 'Zvasvitswa', 'Okulethiweyo')),
    movement(ids.diesel, 'consumption', -40, 'l', ago(20), tx('Irrigation pump', 'Pombi yekudiridza', 'Iphampu yokuthelela')), movement(ids.eggs, 'egg_collection', 430, 'egg', ago(22), tx('Collected and graded', 'Zvaunganidzwa', 'Okuqoqiweyo')),
    movement(ids.tomatoes, 'sale', -140, 'kg', at(-2, '10:00'), tx('Sold at the market', 'Atengeswa pamusika', 'Kuthengiswe emakethe')), movement(ids.tomatoes, 'harvest', 180, 'kg', ago(70), tx('First picking', 'Kukohwa kwekutanga', 'Ukuvuna kokuqala')),
  ];
  const cough = id(), leak = id();
  const incidents: Row[] = [
    {id: cough, created_by: livestockTeam, project_id: ids.broilers, title: tx('Some broilers are coughing', 'Mamwe mabroiler ari kukosora', 'Amanye amabroyila ayakhwehlela'), description: tx('About ten birds in the east corner. Ask a vet before giving anything.', 'Huku dzinenge gumi kukona yekumabvazuva. Bvunza chiremba wemhuka usati wapa chinhu.', 'Izinyoni ezingaba litshumi ekhoneni lempumalanga. Buza udokotela wezifuyo ungakaniki lutho.'), severity: 'high', status: 'open', version: 1, created_at: ago(5), assignee_id: livestockTeam},
    {id: leak, created_by: fieldTeam, project_id: ids.garden, title: tx('Drip line leaks in row 7', 'Dripu iri kudonha mumutsetse 7', 'Idripu iyavuza emgqeni 7'), description: tx('Closed the valve. A joiner is on the way.', 'Vhavha yavharwa. Chekubatanidza chiri kuuya.', 'Ivalvu ivaliwe. Okokuxhuma kuyeza.'), severity: 'medium', status: 'acknowledged', version: 2, created_at: ago(30), assignee_id: fieldTeam},
  ];
  const incidentHistory: Row[] = [
    {id: id(), incident: cough, action: 'open', reason: tx('Reported on the morning round.', 'Zvataurwa mangwanani.', 'Kubikwe ekuseni.'), created_at: ago(5)},
    {id: id(), incident: leak, action: 'open', reason: tx('Seen while irrigating.', 'Zvaonekwa pakudiridza.', 'Kubonwe kuthelelwa.'), created_at: ago(30)},
    {id: id(), incident: leak, action: 'acknowledged', reason: tx('Valve closed.', 'Vhavha yavharwa.', 'Ivalvu ivaliwe.'), created_at: ago(28)},
  ];
  const event = (projectId: string, type: string, when: string, note: SampleText, more: Record<string, unknown> = {}): Row => ({id: id(), project_id: projectId, type, observed_at: when, recorded_at: when, count: null, destination_project_id: null, stock_item_id: null, quantity: null, unit: null, note, metadata: {}, ...more});
  const events = [
    event(ids.layers, 'egg_collection', ago(22), tx('Daily collection', 'Kuunganidza kwezuva', 'Ukuqoqa kwelanga'), {count: 430, stock_item_id: ids.eggs, metadata: {rejects: 6}}),
    event(ids.layers, 'feed', ago(26), tx('Daily feed', 'Chikafu chezuva', 'Ukudla kwelanga'), {quantity: 55, unit: 'kg', stock_item_id: ids.layerFeed}),
    event(ids.broilers, 'observation', ago(5), tx('Coughing heard in the east corner', 'Kukosora kwanzwika kukona yekumabvazuva', 'Ukukhwehlela kuzwakele ekhoneni')),
    event(ids.broilers, 'growth_sample', ago(48), tx('Weekly weighing', 'Kuyera kwevhiki', 'Ukukala kweviki'), {quantity: 1.12, unit: 'kg', metadata: {sampleSize: 30, measurementBasis: 'average'}}),
    event(ids.broilers, 'mortality', ago(52), tx('Found on the morning round', 'Zvaonekwa mangwanani', 'Kutholwe ekuseni'), {count: 3}),
    event(ids.fish, 'water_observation', ago(28), tx('Morning reading', 'Kuyera kwemangwanani', 'Ukulinganisa kwekuseni'), {metadata: {measurement: 'dissolved_oxygen', value: 6.1, unit: 'mg/l', source: 'manual'}}),
    event(ids.fish, 'growth_sample', ago(120), tx('Net sample', 'Hove dzakabatwa nemambure', 'Inhlanzi ezibanjwe ngenetha'), {quantity: 0.14, unit: 'kg', metadata: {sampleSize: 25, measurementBasis: 'average'}}),
  ];
  const locations = [
    ['river', 'plot', 12], ['hill', 'plot', 8], ['garden', 'plot', 1.5], ['east', 'plot', 6], ['valley', 'plot', 4],
  ].map(([key, kind, area]): Row => ({id: place[key as keyof typeof place], name: name[key as keyof typeof name], kind, area_ha: area, description: '', version: 1}));
  locations.push(
    {id: place.house, name: tx('Poultry houses', 'Dzimba dzehuku', 'Izindlu zenkukhu'), kind: 'house', area_ha: null, description: '', version: 1},
    {id: place.pond, name: name.fish, kind: 'pond', area_ha: 0.2, description: '', version: 1},
    {id: place.store, name: tx('Farm store', 'Dura', 'Isiphala'), kind: 'store', area_ha: null, description: '', version: 1},
  );
  const asset = (assetId: string, title: SampleText, category: string): Row => ({id: assetId, name: title, category, model: null, integration_state: 'unsupported', capabilities: {telemetry: [], commands: []}, last_observed_at: null, fresh: false, latest_telemetry: null});
  const assets = [
    asset(ids.pump, tx('River pump', 'Pombi yekurwizi', 'Iphampu yemfuleni'), 'pump'), asset(ids.drip, tx('Garden drip system', 'Dripu yegadheni', 'Idripu yesivande'), 'irrigation'), asset(ids.tractor, tx('Tractor', 'Tarakita', 'Ugandaganda'), 'tractor'),
  ];
  const maintenance: Row[] = [
    {id: id(), asset: ids.pump, title: tx('Pump service', 'Kugadzirisa pombi', 'Ukulungisa iphampu'), status: 'planned', due_at: at(6, '09:00'), interval_days: 90, instructions: tx('Oil, belts and seals.', 'Oiri, mabhandi nezvivharo.', 'Amafutha, amabhande lezivalo.'), version: 1},
    {id: id(), asset: ids.tractor, title: tx('Tyres and grease', 'Matayi negirizi', 'Amavili legrisi'), status: 'planned', due_at: at(12, '08:00'), interval_days: 30, instructions: '', version: 1},
  ];
  const usage: Row[] = [
    {id: id(), asset: ids.pump, kind: 'runtime', quantity: 6, unit: 'h', observed_at: ago(20), note: tx('River Field, block A', 'Munda wekurwizi, chikamu A', 'Insimu yemfuleni, isigaba A')},
    {id: id(), asset: ids.tractor, kind: 'runtime', quantity: 4.5, unit: 'h', observed_at: ago(75), note: tx('Moving crates and feed', 'Kutakura mabhokisi nechikafu', 'Ukuthutha amabhokisi lokudla')},
  ];
  const invoices = {eggsPaid: id(), eggsOpen: id(), feed: id(), draft: id()};
  let entry = 5000;
  const money = (kind: Money['kind'], projectId: string | null, category: string, amount: number, daysAgo: number, note: SampleText, invoiceId?: string): Money => ({id: sampleId(entry++), kind, projectId, category, amount, at: at(-daysAgo, '10:00'), note, ...(invoiceId ? {invoiceId} : {})});
  const seed = tx('Seed', 'Mbeu', 'Inhlanyelo'), eggs = tx('Eggs sold', 'Mazai atengeswa', 'Amaqanda athengisiweyo'), labour = tx('Weeding team', 'Chikwata chekusakura', 'Iqembu lokuhlakula');
  const ledger = [
    money('cost', ids.river, 'seed', 720, 50, seed), money('cost', ids.river, 'fertiliser', 1150, 48, tx('Planting fertiliser', 'Fetireza yekudyara', 'Umanyolo wokuhlanyela')), money('cost', ids.river, 'fuel', 180, 20, tx('Diesel for the pump', 'Dhiziri repombi', 'Idizili yephampu')), money('cost', ids.river, 'labour', 240, 12, labour),
    money('cost', ids.hill, 'seed', 440, 36, seed), money('cost', ids.hill, 'fertiliser', 620, 34, tx('Planting fertiliser', 'Fetireza yekudyara', 'Umanyolo wokuhlanyela')),
    money('cost', ids.garden, 'seed', 310, 64, tx('Tomato seedlings', 'Mbeu yemadomasi', 'Izithombo zikatamatisi')), money('cost', ids.garden, 'labour', 160, 7, labour),
    money('cost', ids.east, 'seed', 390, 42, seed), money('cost', ids.valley, 'seed', 360, 27, seed),
    money('cost', ids.layers, 'feed', 410, 16, tx('Layer feed, 1,000 kg', 'Chikafu chehuku dzemazai, 1,000 kg', 'Ukudla kwenkukhu zamaqanda, 1,000 kg'), invoices.feed),
    money('cost', ids.broilers, 'other', 650, 22, tx('Day-old chicks', 'Hukwana', 'Amantshontsho')), money('cost', ids.broilers, 'feed', 780, 15, tx('Broiler feed', 'Chikafu chemabroiler', 'Ukudla kwamabroyila')),
    money('cost', ids.fish, 'feed', 150, 10, tx('Fish feed', 'Chikafu chehove', 'Ukudla kwenhlanzi')), money('cost', null, 'equipment', 130, 30, tx('Pump service', 'Kugadzirisa pombi', 'Ukulungisa iphampu')),
    money('revenue', ids.layers, 'other', 410, 20, eggs), money('revenue', ids.layers, 'other', 435, 13, eggs), money('revenue', ids.layers, 'other', 452, 6, eggs, invoices.eggsPaid), money('revenue', ids.layers, 'other', 448, 1, eggs, invoices.eggsOpen),
    money('revenue', ids.garden, 'other', 112, 2, tx('Tomatoes, 140 kg', 'Madomasi, 140 kg', 'Utamatisi, 140 kg')),
    money('payment', ids.layers, 'other', 410, 20, eggs), money('payment', ids.layers, 'other', 435, 13, eggs), money('payment', ids.layers, 'other', 452, 4, eggs, invoices.eggsPaid), money('payment', ids.garden, 'other', 112, 2, tx('Tomatoes, 140 kg', 'Madomasi, 140 kg', 'Utamatisi, 140 kg')),
  ];
  const budgets: Row[] = [{id: id(), project: ids.river, version_name: tx('Season plan', 'Hurongwa hwemwaka', 'Uhlelo lwesikhathi'), reason: tx('First plan before planting', 'Hurongwa hwekutanga', 'Uhlelo lokuqala'), lines: [
    {id: id(), category: 'seed', description: seed, amount: 750, currency: 'USD'}, {id: id(), category: 'fertiliser', description: tx('Planting and top-dressing', 'Kudyara nekuwedzera', 'Ukuhlanyela lokwengeza'), amount: 2100, currency: 'USD'},
    {id: id(), category: 'fuel', description: tx('Irrigation pump', 'Pombi yekudiridza', 'Iphampu yokuthelela'), amount: 600, currency: 'USD'}, {id: id(), category: 'labour', description: labour, amount: 500, currency: 'USD'},
  ]}];
  const weatherObservations: Row[] = [
    {id: id(), kind: 'rainfall', value: 14, unit: 'mm', source: 'manual', calibration: '', note: tx('Hill Field gauge', 'Chiyero chepachikomo', 'Isilinganiso seqaqeni'), observed_at: ago(96), recorded_at: ago(96)},
    {id: id(), kind: 'soil_moisture', value: 24, unit: '%', source: 'manual', calibration: '', note: name.river, observed_at: ago(27), recorded_at: ago(27)},
  ];
  const trial = {id: id(), name: tx('Mulch between the tomato rows', 'Mashizha pakati pemitsetse yemadomasi', 'Amahlamvu phakathi kwemigqa katamatisi'), project_id: ids.garden, practice: tx('Straw mulch', 'Uswa hwakaoma', 'Utshani obomileyo'), metric: tx('Fruit per plant', 'Madomasi pachirimwa', 'Izithelo esihlahleni'), unit: 'kg', control_label: tx('No mulch', 'Pasina mashizha', 'Kungelamahlamvu'), treatment_label: tx('Mulch', 'Ane mashizha', 'Kulamahlamvu'), started_on: day(-40)};
  const reading = (arm: string, value: number, days: number): Row => ({id: id(), trial: trial.id, arm, value, observed_at: at(-days, '08:00'), source: 'manual', note: '', media_ids: []});
  const trialReadings = [reading('treatment', 1.9, 2), reading('control', 1.6, 2), reading('treatment', 1.7, 3), reading('control', 1.5, 3), reading('treatment', 2.0, 4), reading('control', 1.7, 4)];
  const system = {id: id(), name: tx('Lettuce raft', 'Retisi pamvura', 'Iletisi emanzini'), type: 'aquaponics', crop_project_id: null, fish_project_id: ids.fish, location_id: place.pond, volume_litres: 2400, notes: tx('Small trial beside the pond', 'Muedzo mudiki padivi pedziva', 'Isilingo esincane eceleni kwedanyana')};
  const systemLogs: Row[] = [1, 3, 5].map(days => ({id: id(), system: system.id, observed_at: at(-days, '07:30'), ph: 6.8 + days / 20, ec_ms_cm: 1.4, temperature_c: 23 + days / 2, dissolved_oxygen_mg_l: 6.1, ammonia_mg_l: 0.2, nitrite_mg_l: 0.1, nitrate_mg_l: 32, source: 'manual', note: ''}));
  const sampleMarket = tx('Sample town market', 'Musika wemuenzaniso', 'Imakethe yesibonelo'), samplePrice = tx('Invented price for this demo', 'Mutengo wekufungidzira wemuenzaniso', 'Intengo yokuzicabangela yesibonelo');
  const price = (commodity: SampleText, value: number, unit: string | SampleText, days: number): Row => ({id: id(), commodity, market: sampleMarket, price: value, currency: 'USD', unit, observed_at: at(-days, '08:00'), source: samplePrice, source_url: null, note: ''});
  const prices = [price(tx('Tomatoes', 'Madomasi', 'Utamatisi'), 0.8, 'kg', 1), price(tx('Eggs', 'Mazai', 'Amaqanda'), 4, tx('tray of 30', 'tireyi re30', 'ithreyi elingu-30'), 1), price(maize, 0.32, 'kg', 2), price(tx('Sugar beans', 'Bhinzi', 'Indumba'), 1.4, 'kg', 4)];
  const neighbour = sampleId(2);
  const listing = (title: SampleText, value: number, unit: string, quantity: number, area: SampleText, more: Record<string, unknown> = {}): Row => ({id: id(), title, price: value, currency: 'USD', price_quantity: 1, unit, quantity, available_quantity: quantity, collection_area: area, status: 'active', terms: tx('Sample listing. Nothing here is for sale.', 'Muenzaniso chete. Hapana chinotengeswa pano.', 'Isibonelo kuphela. Akuthengiswa lutho lapha.'), farm_id: neighbour, seller_farm_id: neighbour, expires_at: at(14, '18:00'), ...more});
  const nearby = tx('Neighbour farm (sample)', 'Purazi rebwamuvakidzani (muenzaniso)', 'Ipulazi likamakhelwane (isibonelo)');
  const listings = [
    listing(tx('Fresh eggs, trays of 30', 'Mazai matsva, matireyi e30', 'Amaqanda amatsha, amathreyi angu-30'), 4, 'egg', 1200, tx('Farm gate (sample)', 'Pagedhi repurazi (muenzaniso)', 'Esangweni lepulazi (isibonelo)'), {price_quantity: 30, farm_id: farmId, seller_farm_id: farmId, own: true}),
    listing(tx('Hay in bales', 'Uswa hwemabheyari', 'Utshani ngamabheyili'), 0.2, 'kg', 2400, nearby), listing(tx('Sweet potatoes', 'Mbambaira', 'Imbambayila'), 0.45, 'kg', 300, nearby), listing(tx('Weaned rabbits', 'Tsuro dzarumurwa', 'Imivundla elunyuliweyo'), 8, 'rabbit', 15, nearby),
  ];
  const service = (title: SampleText, description: SampleText, rate: number, basis: SampleText, capability: SampleText, operator: boolean): Row => ({id: id(), farm_id: neighbour, name: title, description, service_area: nearby, rate, currency: 'USD', rate_basis: basis, minimum_charge: rate, mobilisation_charge: 0, capability, availability_note: tx('Weekdays, booked two days ahead', 'Mazuva ebasa, bhuka mazuva maviri pamberi', 'Insuku zomsebenzi, bhukha insuku ezimbili ngaphambili'), cancellation_terms: tx('Free until the day before', 'Mahara kusvika zuro waro', 'Mahala kuze kube ngayizolo kwalolosuku'), operator_included: operator, fuel_included: operator});
  const services = [
    service(tx('Tractor ploughing', 'Kurima netarakita', 'Ukulima ngogandaganda'), tx('Sample offer. Tractor with a three-disc plough.', 'Muenzaniso. Tarakita negejo.', 'Isibonelo. Ugandaganda lekhuba.'), 65, tx('per hectare', 'pahekita', 'ngehekitha'), tx('Up to 6 hectares a day', 'Kusvika mahekita 6 pazuva', 'Kusiya kumahekitha angu-6 ngosuku'), true),
    service(tx('Portable irrigation pump', 'Pombi yekudiridza inotakurika', 'Iphampu yokuthelela ethwalekayo'), tx('Sample offer. Pump with 50 m of pipe.', 'Muenzaniso. Pombi ine hosi ye50 m.', 'Isibonelo. Iphampu elephayiphi elingu-50 m.'), 20, tx('per day', 'pazuva', 'ngosuku'), tx('Up to 30 m³ an hour', 'Kusvika 30 m³ paawa', 'Kusiya ku-30 m³ ngehola'), false),
  ];
  const post = (row: {topic: string; title: SampleText; body: SampleText; author: SampleText; when: string; replies: Array<{author: SampleText; body: SampleText; when: string}>; mine?: boolean}): Row & {replies: Row[]} => {
    const base = {status: 'visible', version: 1, canEdit: false, canModerate: false};
    return {...base, id: id(), kind: 'discussion', displayName: row.author, title: row.title, topic: row.topic, body: row.body, createdAt: row.when, updatedAt: row.when, replyCount: row.replies.length, mine: Boolean(row.mine),
      replies: row.replies.map(reply => ({...base, id: id(), kind: 'reply', displayName: reply.author, title: null, topic: row.topic, body: reply.body, createdAt: reply.when, updatedAt: reply.when, replyCount: 0, mine: false}))};
  };
  const grower = tx('Sample grower', 'Murimi wemuenzaniso', 'Umlimi wesibonelo'), vegetable = tx('Sample vegetable grower', 'Murimi wemiriwo wemuenzaniso', 'Umlimi wemibhida wesibonelo');
  const discussions = [
    post({topic: 'irrigation', title: tx('How do you keep drip lines clean?', 'Munochengetedza sei dripu dzakachena?', 'Ligcina njani amadripu ehlanzekile?'), author: vegetable, when: at(-1, '17:40'), body: tx('My filters block every two weeks with river water.', 'Mafirita angu anovhara vhiki mbiri dzega dzega nemvura yemurwizi.', 'Izihluzo zami zivaleka njalo ngamaviki amabili ngamanzi omfula.'), replies: [{author: grower, when: at(-1, '19:15'), body: tx('Open the line ends once a week and let the water run clear.', 'Vhura magumo emitsetse kamwe pavhiki mvura ibude yakachena.', 'Vula imicino yemizila kanye ngeviki amanzi aphume ehlanzekile.')}]}),
    post({topic: 'livestock', title: tx('Keeping layers cool in the hot season', 'Kutonhodza huku dzemazai munguva yekupisa', 'Ukupholisa inkukhu zamaqanda ngesikhathi sokutshisa'), author: grower, when: at(-2, '12:30'), body: tx('Shade cloth on the west side and more drinkers helped us.', 'Jira remumvuri kumadokero nemidziyo yekunwira yakatibatsira.', 'Ilembu lomthunzi entshonalanga leminye imiganu yokunathela kusisizile.'), replies: []}),
    post({topic: 'markets', title: tx('Selling tomatoes in small crates', 'Kutengesa madomasi mumabhokisi madiki', 'Ukuthengisa utamatisi emabhokisini amancane'), author: vegetable, when: at(-3, '18:05'), body: tx('Small crates bruise less and shops asked for more.', 'Mabhokisi madiki haakuvadzi madomasi uye zvitoro zvakakumbira mamwe.', 'Amabhokisi amancane kawalimazi utamatisi njalo izitolo zicele amanengi.'), replies: []}),
  ];
  const template = {id: id(), name: tx('Maize season outline', 'Hurongwa hwemwaka wechibage', 'Uhlelo lwesikhathi sommumbu'), enterprise_type: 'crop', source: tx('Sample plan for this demo', 'Hurongwa hwemuenzaniso', 'Uhlelo lwesibonelo'), source_date: day(-120), version: 1, steps: [
    {key: 'scout', title: tx('Walk the field', 'Famba mumunda', 'Hamba ensimini'), offsetDays: 14, instructions: tx('Count plants and look for pests.', 'Verenga zvirimwa utsvage zvipukanana.', 'Bala izilimo udinge izinambuzane.'), requiredEvidence: ''},
    {key: 'weed', title: tx('Weed the rows', 'Sakura mitsetse', 'Hlakula imigqa'), offsetDays: 21, instructions: '', requiredEvidence: ''},
  ]};
  return {projects, members, tasks, activities, stock, movements, incidents, incidentHistory, events, locations, assets, maintenance, usage, ledger, budgets, weatherObservations, trials: [trial] as Row[], trialReadings, systems: [system] as Row[], systemLogs, prices, listings, services, discussions, templates: [template] as Row[], invoices, alertRules: [
    {id: id(), name: tx('Dry soil in River Field', 'Ivhu rakaoma kumunda wekurwizi', 'Umhlabathi owomileyo ensimini yemfuleni'), source: 'asset', metric: soilMoisture, unit: '%', operator: 'below', threshold: 20, enabled: true, version: 1, last_triggered_at: null},
    {id: id(), name: tx('Strong wind', 'Mhepo ine simba', 'Umoya olamandla'), source: 'weather', metric: tx('Wind speed', 'Kumhanya kwemhepo', 'Isivinini somoya'), unit: 'km/h', operator: 'above', threshold: 40, enabled: true, version: 1, last_triggered_at: null},
  ] as Row[], transfers: [] as Row[], valuations: [] as Row[], records: [] as Row[], favourites: new Set<string>()};
}
export type Sample = ReturnType<typeof createSample>;

/** Three invented days, hour by hour, always marked as a sample and never as a provider's forecast. */
export function sampleForecast(now: Date) {
  const start = Date.parse(farmTimeToUtc(`${farmDate(now, timezone)}T00:00`, timezone));
  const hours = Array.from({length: 72}, (_, index) => index);
  const wet: Record<number, number> = {38: 1.2, 39: 4.1, 40: 3.4, 41: 0.8, 64: 0.6};
  const warmth = (hour: number) => Math.cos(((hour % 24) - 14) / 24 * 2 * Math.PI);
  const name = tx('Sample forecast, not a real one', 'Fungidziro yemuenzaniso, haisi yechokwadi', 'Isibikezelo sesibonelo, kayisiso esiqotho');
  return {provider: name, attribution: name, fetchedAt: now.toISOString(), validFrom: new Date(start).toISOString(), validUntil: new Date(start + 72 * 3_600_000).toISOString(), timezone, hourly: {
    time: hours.map(hour => new Date(start + hour * 3_600_000).toISOString()),
    temperature_2m: hours.map(hour => Math.round((23.5 + 6 * warmth(hour) - (hour > 36 ? 1.5 : 0)) * 10) / 10),
    precipitation: hours.map(hour => wet[hour] ?? 0),
    wind_speed_10m: hours.map(hour => Math.round(10 + 5 * warmth(hour) + (hour >= 36 && hour <= 42 ? 8 : 0))),
    relative_humidity_2m: hours.map(hour => Math.round(60 - 18 * warmth(hour))),
  }};
}
