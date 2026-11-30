import {useEffect,useRef,useState} from 'react';
import {useFarm} from '../../context';
import {farmToolWords} from '../../farm-tools-locales';
import {useList,useResource} from '../../lib/resources';
import {jsonBody} from '../../lib/api';
import {compactAdvisorPhoto} from '../../lib/advisor-photo';
import {createAdvisorRequests} from '../../lib/advisor-request';
import {displayTime} from '../../lib/time';
import {label} from '../../locales';
import {MoreButton,ResourceState,rows,text,type Row} from '../../components/completion';
import {Badge,Field,Form,Section,Submit,formValue} from '../../components/ui';
import {SourceLink,ToolHeading} from './shared';

export function Advisor(){
  const {farm,lang,t,data,online,call,run}=useFarm();const w=farmToolWords(lang),base=`/v1/farms/${farm.id}`;
  const [projectId,setProjectId]=useState(''),[file,setFile]=useState<File|null>(null),[answer,setAnswer]=useState<Record<string,unknown>|null>(null);
  const [referenceIds,setReferenceIds]=useState<string[]>([]);
  const scope=`${farm.id}:${farm.role}:${projectId}:${lang}`;
  const requests=useRef(createAdvisorRequests(scope)).current;requests.updateScope(scope);
  useEffect(()=>()=>requests.invalidate(),[requests]);
  useEffect(()=>{setReferenceIds([]);setAnswer(null);setFile(null);},[farm.id,projectId]);
  const references=useList<Row>(`${base}/references`),guidance=useResource<Record<string,unknown>>(projectId?`${base}/projects/${projectId}/companion?language=${lang}`:null,{});
  const project=data.projects.find(p=>p.id===projectId);
  return <><ToolHeading name="advisor" intro="advisorIntro"/><Section title={t.project}><Field label={t.project}><select value={projectId} onChange={e=>{setProjectId(e.target.value);setFile(null);setAnswer(null);}}><option value="">{t.none}</option>{data.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></Field></Section>
    {project&&['owner','manager','worker','adviser'].includes(farm.role)&&<><Section title={t.question}><ResourceState {...guidance}/><Form key={projectId} onSubmit={async f=>{await run(async()=>{if(!online)throw new Error('online_required');if(file&&!f.has('imageConsent'))throw new Error('invalid_input');const selected=f.getAll('referenceIds').map(String);if(selected.length>8)throw new Error('invalid_input');await requests.run(async()=>{const image=file?await compactAdvisorPhoto(file):undefined;return{question:formValue(f,'question'),language:lang,referenceIds:selected,...(image?{image,imageConsent:true}:{})};},body=>call<Record<string,unknown>>(`${base}/projects/${projectId}/companion/chat`,jsonBody(body)),setAnswer);});}}>
      <Field label={t.question}><textarea name="question" required maxLength={3000}/></Field>
      <Field label={w.photo} hint={w.photoLimit}><input name="image" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={e=>{setFile(e.target.files?.[0]??null);setAnswer(null);}}/></Field>
      {file&&<label className="check-label"><input name="imageConsent" type="checkbox" required/>{w.photoConsent}</label>}
      <fieldset className="repeat-card"><legend>{t.sources}</legend><p>{w.referenceLimit}</p><ResourceState {...references}/>{references.items.map(reference=><label className="check-label" key={reference.id}><input type="checkbox" name="referenceIds" value={reference.id} checked={referenceIds.includes(reference.id)} disabled={!referenceIds.includes(reference.id)&&referenceIds.length>=8} onChange={e=>setReferenceIds(ids=>e.target.checked?[...ids,reference.id]:ids.filter(id=>id!==reference.id))}/>{text(reference.title)} · {text(reference.reviewed_by)}</label>)}{!references.loading&&!references.items.length&&<p>{t.noData}</p>}<MoreButton {...references}/></fieldset><Submit disabled={!online}>{t.askCompanion}</Submit>
    </Form>{answer&&<article className="companion-answer" aria-live="polite"><Badge value={label(t,text(answer.mode))}/>{answer.provider==='unconfigured'&&<p>{w.providerUnavailable}</p>}<p className="preserve-lines">{text(answer.answer)}</p>{Array.isArray(answer.limitations)&&<ul>{(answer.limitations as unknown[]).map((item,i)=><li key={i}>{typeof item==='string'&&label(t,item)!==t.unknown?label(t,item):text(item)}</li>)}</ul>}{file&&<p>{answer.imageAnalysed?w.imageAnalysed:w.imageNotAnalysed}</p>}{answer.languageReview==='pending'&&<p>{t.translationNote}</p>}</article>}</Section>
    <Section title={t.companionContext}><p>{project.name} · {project.crop??label(t,project.enterprise_type)}</p>{rows(guidance.value.recentRecords).map(item=><article className="record-card" key={item.id}><h3>{label(t,text(item.type))}</h3><p>{text(item.note)}</p><small>{displayTime(text(item.observed_at),lang,farm.timezone)}</small></article>)}{rows(guidance.value.nextActions).map((item,i)=><p key={item.id||i}>{text(item.title)}{item.reason?` · ${text(item.reason)}`:''}</p>)}{Array.isArray(guidance.value.missingFields)&&<ul>{(guidance.value.missingFields as string[]).map(key=><li key={key}>{label(t,key)}</li>)}</ul>}{references.items.map(reference=><p key={reference.id}><SourceLink value={reference.source_url}>{text(reference.title)}</SourceLink></p>)}</Section></>}
  </>;
}
