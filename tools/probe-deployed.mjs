import {SpeechClient} from './server/speech.mjs';
import {createAnswerer} from './server/model.mjs';
import {WorldReader} from './server/world.mjs';
const speech=new SpeechClient({key:process.env.VOLC_SPEECH_API_KEY});
const report={scope:'Public synthetic test from deployed container; no meeting or company data'};
try{
 if(process.env.MEETING_WORLD_READ_TOKEN){
  report.scope='Read-only company ontology and model adapter from deployed container; no meeting or ontology writes';
  const world=new WorldReader({token:process.env.MEETING_WORLD_READ_TOKEN});
  const sources=await world.search('词元云集的长期愿景是什么？哪些内容仍需确认？');
  if(!sources.length)throw Error('World returned no sources');
  const answerer=createAnswerer({key:process.env.MEETING_MODEL_API_KEY,base:process.env.MEETING_MODEL_BASE_URL,model:process.env.MEETING_MODEL,reasoningEffort:process.env.MEETING_REASONING_EFFORT});
  const started=Date.now(),answer=await answerer({question:'词元云集的长期愿景是什么？区分已有记录与待确认内容，简短回答。',entries:[],sources});
  const valid=answer.sourceIds.length>0&&answer.sourceIds.every(id=>sources.some(s=>s.id===id));
  report.world={ok:valid&&await world.revalidate(sources.filter(s=>answer.sourceIds.includes(s.id))),sourceCount:sources.length,citedSources:answer.sourceIds.length,contractVersions:[...new Set(sources.map(s=>s.contractVersion))],onlyGetRequests:true};
  report.model={ok:valid,reasoningEffort:answer.metrics.reasoningEffort,durationMs:Date.now()-started};report.ok=report.world.ok;
 }else{
  const phrase='你好，会议助手的服务器语音测试。',chunks=[];
  report.tts=await speech.synthesize(phrase,{onAudio:pcm=>chunks.push(pcm)});
  let text='',failure=false;const asr=speech.openAsr({onResult:r=>{if(r.text)text=r.text;},onError:()=>{failure=true;}});
  const pcm=Buffer.concat([...chunks,Buffer.alloc(32000)]);
  for(let offset=0;offset<pcm.length;offset+=6400){asr.push(pcm.subarray(offset,offset+6400),{last:offset+6400>=pcm.length});if(offset+6400<pcm.length)await new Promise(r=>setTimeout(r,200));}
  await asr.done;const norm=s=>s.replace(/[^\p{L}\p{N}]/gu,'');report.asr={ok:!failure&&norm(text)===norm(phrase)};
  const answerer=createAnswerer({key:process.env.MEETING_MODEL_API_KEY,base:process.env.MEETING_MODEL_BASE_URL,model:process.env.MEETING_MODEL,reasoningEffort:process.env.MEETING_REASONING_EFFORT});
  const started=Date.now();const answer=await answerer({question:'请用一句中文确认你已接到这条公开测试问题。',entries:[]});
  report.model={ok:Boolean(answer.text)&&answer.sourceIds.length===0,durationMs:Date.now()-started};
  report.ok=report.asr.ok&&report.model.ok;
 }
}catch(error){report.ok=false;report.error={type:error.name,code:error.code||'PROBE_FAILED'};}
console.log(JSON.stringify(report));if(!report.ok)process.exitCode=1;
