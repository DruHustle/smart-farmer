import {test} from 'node:test';
import assert from 'node:assert/strict';
import {forecastDays,sensorRuleSource,sensorIsStale,forecastIsStale,gatewayState} from '../src/lib/monitoring.ts';
import {farmToolWords,farmToolPhrases} from '../src/farm-tools-locales.ts';
import {destination} from '../src/lib/destination.ts';
import {isQueueable} from '../src/lib/sync.ts';

test('forecast summaries use the farm day across UTC midnight and retain missing precipitation',()=>{
  const days=forecastDays({time:['2026-11-28T20:00:00Z','2026-11-28T21:00:00Z','2026-11-28T22:00:00Z','2026-11-28T23:00:00Z'],temperature_2m:[0,null,-2,3],precipitation:[0,null,1,2]},'Africa/Harare');
  assert.deepEqual(days,[{date:'2026-11-28',hours:2,min:0,max:0,rain:null},{date:'2026-11-29',hours:2,min:-2,max:3,rain:3}]);
});
test('empty forecasts and nonnumeric provider data cannot become invented zero readings',()=>{
  assert.deepEqual(forecastDays({},'Africa/Harare'),[]);
  assert.deepEqual(forecastDays({time:['invalid','2026-11-28T12:00:00Z'],temperature_2m:[null,'0'],precipitation:[null,'0']},'Africa/Harare'),[{date:'2026-11-28',hours:1,min:null,max:null,rain:null}]);
});
test('sensor freshness expires on the client and remains conservative offline, after failure and with invalid clock data',()=>{
  const now=Date.parse('2026-11-30T12:00:00Z');
  const sensor={stale:false,observedAt:'2026-11-30T11:59:00Z',staleAfterSeconds:120};
  assert.equal(sensorIsStale(sensor,true,now),false);
  assert.equal(sensorIsStale(sensor,false,now),true);
  assert.equal(sensorIsStale(sensor,true,now+61_000),true);
  for(const patch of [{stale:true},{observedAt:null},{observedAt:'invalid'},{observedAt:'2026-11-30T13:00:00Z'},{staleAfterSeconds:0},{staleAfterSeconds:NaN}])assert.equal(sensorIsStale({...sensor,...patch},true,now),true);
});
test('forecast freshness checks cache age, validity, location and live connection',()=>{
  const now=Date.parse('2026-11-30T12:00:00Z');
  const weather={stale:false,locationMatched:true,forecast:{fetchedAt:'2026-11-30T11:00:00Z',validUntil:'2026-12-01T00:00:00Z'}};
  assert.equal(forecastIsStale(weather,true,now),false);
  assert.equal(forecastIsStale(weather,false,now),true);
  assert.equal(forecastIsStale(weather,true,now+6*3600_000),true);
  for(const patch of [{stale:true},{locationMatched:false},{forecast:{}},{forecast:{...weather.forecast,validUntil:null}},{forecast:{...weather.forecast,validUntil:'2026-11-30T11:30:00Z'}},{forecast:{...weather.forecast,fetchedAt:'2026-11-30T13:00:00Z'}}])assert.equal(forecastIsStale({...weather,...patch},true,now),true);
});
test('cached gateway status cannot claim connected after disconnection or heartbeat expiry',()=>{
  const now=Date.parse('2026-11-30T12:00:00Z'),gateway={state:'online',lastReceivedAt:'2026-11-30T11:59:00Z'};
  assert.equal(gatewayState(gateway,true,now),'online');
  assert.equal(gatewayState(gateway,false,now),'offline');
  assert.equal(gatewayState(gateway,true,now+15*60_000),'offline');
  assert.equal(gatewayState({...gateway,state:'offline'},true,now),'offline');
  assert.equal(gatewayState({...gateway,lastReceivedAt:null},true,now),'unknown');
  assert.equal(gatewayState({...gateway,lastReceivedAt:'2026-11-30T13:00:00Z'},true,now),'unknown');
});
test('sensor rule targets retain exact source and unit without mixing asset and gateway identities',()=>{
  assert.deepEqual(sensorRuleSource({source:'asset',metric:'soil_moisture',unit:'%',assetId:'one',gatewayId:null,sourceId:null,edgeAssetId:null}),{source:'asset',metric:'soil_moisture',unit:'%',assetId:'one'});
  assert.deepEqual(sensorRuleSource({source:'edge',metric:'water_level',unit:'m',assetId:null,gatewayId:'gateway',sourceId:'tank',edgeAssetId:'tank-1'}),{source:'edge',metric:'water_level',unit:'m',gatewayId:'gateway',sourceId:'tank',edgeAssetId:'tank-1'});
});
test('farm-tool entry routes round-trip after sign-in and all three draft catalogs contain every label',()=>{
  for(const key of Object.keys(farmToolPhrases))for(const lang of ['en','sn','nd'])assert.ok(farmToolWords(lang)[key]?.trim(),`${lang}.${key}`);
  for(const page of ['sensors','market-prices','support','trials','growing-systems','advisor','basic-phone'])assert.deepEqual(destination(new URL('/?page='+page,'https://farmer.example.test')),{page,path:'/?page='+page});
});
test('advisor transfers, phone linking and alert rules never enter the offline field-record queue',()=>{
  for(const path of ['/v1/farms/f/projects/p/companion/chat','/v1/farms/f/basic-phone/link','/v1/farms/f/monitoring/rules','/v1/farms/f/support/visits','/v1/farms/f/market-prices'])assert.equal(isQueueable(path,'POST'),false,path);
});
