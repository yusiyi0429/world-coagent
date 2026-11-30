import {readFileSync,writeFileSync} from 'node:fs';
import {WorldReader} from '../server/world.mjs';
import {SpeechClient} from '../server/speech.mjs';
import {createSentenceAnswerer} from '../server/sentence-stream.mjs';
import {MeetingStore} from '../server/store.mjs';
import {MeetingSession} from '../server/session.mjs';
// Real read-only company sources, citation gates and TTS; PCM is discarded, never sent to a meeting.
const env=JSON.parse(readFileSync('/data/providers.json','utf8')),start=Date.now(),world=new WorldReader({token:env.MEETING_WORLD_READ_TOKEN,includeContext:true});
const question='公司十月的目标是什么？',sources=await world.search(question,{signal:AbortSignal.timeout(20000)}),ontologyMs=Date.now()-start;
const transport=(url,o)=>{const u=new URL(url),host=u.host;if(u.hostname==='host.docker.internal')u.hostname=env.NEXUS_MODEL_GATEWAY_IP;return fetch(u,{...o,headers:{...o.headers,Host:host}});};
const model=createSentenceAnswerer({key:env.MEETING_MODEL_API_KEY,base:env.MEETING_MODEL_BASE_URL,model:'aliyun/deepseek-v4.1-flash',transport});
const speech=new SpeechClient({key:env.VOLC_SPEECH_API_KEY,ttsResource:env.VOLC_TTS_RESOURCE_ID,speaker:env.VOLC_TTS_SPEAKER});
const store=new MeetingStore(),meeting=store.create();let firstPcmMs,checks=0,needsKnowledge=false;
try{
 const session=new MeetingSession(store,meeting.id,{streamAnswers:true,answerer:options=>model({...options,sources,allowKnowledgeLookup:true,onSegment:segment=>options.onSegment({...segment,externalSources:sources})}).then(r=>{needsKnowledge=r.needsKnowledge;if(r.needsKnowledge)throw Error('Requires knowledge fallback');return r;}),
  validateSources:async cited=>{checks++;return world.revalidate(cited,{signal:AbortSignal.timeout(10000)});},player:async({text,signal,onStart})=>{let began=false;await speech.synthesize(text,{signal,onAudio:()=>{firstPcmMs??=Date.now()-start;if(!began){began=true;onStart();}}});return {kind:'player_ack'};}});
 session.send({requestId:'company-probe',text:question});await session.current.done;
 const answer=session.events().findLast(e=>e.type==='answer.generated')?.payload,result={realCompanySources:true,realMeeting:false,audioPlayed:false,ontologyMs,firstPcmMs,status:session.current.status,reason:session.current.reason,sourceChecks:checks,citedSources:answer?.companySources?.length||0,sentences:session.events().filter(e=>e.type==='answer.segment').length,textLength:answer?.text?.length||0,needsKnowledge,timing:session.events().findLast(e=>e.type==='answer.timing')?.payload};
 writeFileSync('/data/company-speed-probe.json',JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify(result));
}finally{store.close();}
