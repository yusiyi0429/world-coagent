// Public synthetic data only. Credentials come from the process environment, never argv or logs.
import {SpeechClient} from '../server/speech.mjs';
import {createAnswerer} from '../server/model.mjs';
import {writeFile} from 'node:fs/promises';

const report={date:'2026-10-15',scope:'Public synthetic speech and model adapter; no bot or company data'};
const speech=new SpeechClient({key:process.env.VOLC_SPEECH_API_KEY});
try{
  const phrase='你好，这是会议助手的语音链路测试。';const audio=[];
  report.tts=await speech.synthesize(phrase,{onAudio:pcm=>audio.push(pcm)});
  let finalText='',failed=false;
  const asr=speech.openAsr({onResult:value=>{if(value.text)finalText=value.text;},onError:()=>{failed=true;}});
  const pcm=Buffer.concat([...audio,Buffer.alloc(32000)]);
  for(let offset=0;offset<pcm.length;offset+=6400){
    asr.push(pcm.subarray(offset,offset+6400),{last:offset+6400>=pcm.length});
    if(offset+6400<pcm.length)await new Promise(resolve=>setTimeout(resolve,200));
  }
  await asr.done;
  const normalized=s=>s.replace(/[^\p{L}\p{N}]/gu,'');
  report.asr={ok:!failed&&normalized(finalText)===normalized(phrase),text:finalText};
  if(!report.asr.ok)throw Error('ASR probe mismatch');
  const answerer=createAnswerer({key:process.env.MEETING_MODEL_API_KEY,base:process.env.MEETING_MODEL_BASE_URL});
  if(!answerer)throw Error('Model probe configuration missing');
  const started=Date.now(),now=Date.now();
  const entries=[{id:'sample-plan',payload:{final:true,participantName:'测试甲',startMs:now-20000,text:'接口原定周三交付，计划周四做完整客户试用。'}},
    {id:'sample-correction',payload:{final:true,participantName:'测试乙',startMs:now-10000,text:'更正，接口交付改为周五；不依赖该接口的只读演示可以先做。'}}];
  const answer=await answerer({question:'周四还能做完整试用吗？给一个具体调整建议。',entries});
  report.model={ok:Boolean(answer.text&&answer.sourceIds.includes('sample-correction')&&answer.sourceIds.every(id=>entries.some(e=>e.id===id))),durationMs:Date.now()-started,answer:answer.text,sourceIds:answer.sourceIds};
  if(!report.model.ok)throw Error('Model probe source validation failed');
  report.ok=true;
}catch(error){report.ok=false;report.error={type:error.name,code:error.code||'PROBE_FAILED'};}
await writeFile(new URL('../verification/runtime-adapters-20261015.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));if(!report.ok)process.exitCode=1;
