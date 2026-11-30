import test from 'node:test';import assert from 'node:assert/strict';
import {AddressedTurns} from '../feishu-client/addressing.mjs';
import {VoiceLoop} from '../feishu-client/voice-loop.mjs';
import {createTurnEndJudge} from '../feishu-client/turn-end.mjs';
import {MeetingStore} from '../server/store.mjs';import {MeetingSession} from '../server/session.mjs';
import {createSentenceAnswerer} from '../server/sentence-stream.mjs';
const flush=()=>new Promise(r=>setImmediate(r));const e=(id,text,startMs,endMs)=>({id,type:'transcript.entry',payload:{participantId:'owner',text,startMs,endMs,final:true}});
const pcm=Buffer.alloc(12800);for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(1000,i);
function fixture(t,judge){let now=1000;const store=new MeetingStore();t.after(()=>store.close());let loop;const questions=[],cues=[];
 const session=new MeetingSession(store,store.create().id,{clock:()=>now,streamAnswers:true,deferSpeechDuringAnswer:true,acknowledger:o=>loop.acknowledgeQuestion(o),answerer:async({question,onSegment})=>{questions.push(question);await onSegment({text:'已完整回答。',sourceIds:[]});return {};},player:async({onStart})=>{onStart();return {kind:'player_ack'};}});
 loop=new VoiceLoop({session,speech:{},clock:()=>now,twoStageWake:true,classifyQuestionEnd:judge,wakeResponder:async({onStart})=>{onStart();return {kind:'player_ack'};},questionResponder:async({onStart})=>{cues.push(now);onStart();return {kind:'player_ack'};}});t.after(()=>loop.close());loop.setInputMode('feishu_native');
 return {loop,session,questions,cues,now:v=>now=v,voice:v=>{now=v;loop.push(pcm,v-400);},transcript:(id,text,start,end)=>loop.transcript(e(id,text,start,end).payload,loop.epoch),async wake(){loop.armWake({startMs:0,endMs:500});await loop.wakeReply;this.transcript('name','Nexus',0,500);}};
}
test('one and three second pauses do not acknowledge or submit a semantically partial native question; continuation after a gap is retained',async t=>{
 const f=fixture(t,async({question})=>({complete:question.includes('展示出来')}));await f.wake();f.voice(3000);f.transcript('part1','把我们10月份的战场。',2000,3000);
 f.now(4000);f.loop.tick();await flush();assert.equal(f.cues.length,0);assert.equal(f.questions.length,0);
 f.now(6000);f.loop.tick();await flush();assert.equal(f.questions.length,0);
 f.voice(6500);f.transcript('part2','按目标、负责人和进展用一张表展示出来。',6200,6500);
 f.now(10600);f.loop.tick();await flush();await f.session.current.done;
 assert.deepEqual(f.questions,['把我们10月份的战场。按目标、负责人和进展用一张表展示出来。']);assert.equal(f.cues.length,1);
});
test('a complete precheck overlaps the quiet window but never submits before three seconds',async t=>{
 let checks=0;const f=fixture(t,async()=>{checks++;return {complete:true};});await f.wake();f.voice(3000);f.transcript('q','请解释方案。',2000,3000);
 f.now(3600);f.loop.tick();await flush();assert.equal(checks,1);assert.equal(f.questions.length,0);assert.equal(f.cues.length,0);
 f.now(5999);f.loop.tick();await flush();assert.equal(f.questions.length,0);
 f.now(6000);f.loop.tick();await flush();await f.session.current.done;assert.equal(checks,1);assert.equal(f.questions.length,1);assert.equal(f.cues.length,1);
});
test('speech after a cached complete verdict invalidates it and merges the continuation',async t=>{
 const f=fixture(t,async()=>({complete:true}));await f.wake();f.voice(3000);f.transcript('q','请解释方案。',2000,3000);f.now(3600);f.loop.tick();await flush();
 f.voice(5000);f.transcript('more','还要说明主要风险。',4500,5000);f.now(5600);f.loop.tick();await flush();assert.equal(f.questions.length,0);
 f.now(8000);f.loop.tick();await flush();await f.session.current.done;assert.deepEqual(f.questions,['请解释方案。还要说明主要风险。']);assert.equal(f.cues.length,1);
});
test('even a long pause cannot submit a semantically unfinished phrase',async t=>{
 const seen=[],f=fixture(t,async({question})=>{seen.push(question);return {complete:question.includes('展示出来')};});await f.wake();f.voice(3000);f.transcript('a','把我们10月份的战场。',2000,3000);
 f.now(8000);f.loop.tick();await flush();assert.equal(seen.length,1);assert.equal(f.questions.length,0);assert.equal(f.cues.length,0);
 f.now(15000);f.loop.tick();await flush();assert.equal(seen.length,1,'do not loop on an unchanged incomplete fragment');
 f.voice(16000);f.transcript('b','结构化地展示出来。',15000,16000);f.now(21000);f.loop.tick();await flush();await f.session.current.done;assert.equal(f.questions[0],'把我们10月份的战场。结构化地展示出来。');
});
test('audio continuing during native caption lag blocks the boundary judge, and later native fragments are not lost',async t=>{
 let judges=0;const f=fixture(t,async()=>{judges++;return {complete:true};});await f.wake();f.voice(5000);f.voice(9000);
 f.now(15000);f.transcript('a','你怎么看？',2000,5000);f.now(20000);f.loop.tick();await flush();assert.equal(judges,0,'caption watermark is still before continued speech');
 f.transcript('b','还有，把风险也一起说一下。',6000,9000);f.now(22000);f.loop.tick();await flush();await f.session.current.done;assert.equal(judges,1);assert.match(f.questions[0],/风险/);
});
test('new speech aborts an in-flight end check, so a late complete verdict cannot steal the unfinished question',async t=>{
 let release,first=true;const f=fixture(t,async({signal})=>{if(!first)return {complete:true};first=false;return new Promise(r=>{release=()=>r({complete:true});});});await f.wake();f.voice(3000);f.transcript('a','请说明方案。',2000,3000);f.now(8000);f.loop.tick();await flush();
 f.voice(8200);f.transcript('b','尤其是成本和边界。',8000,8200);release();await flush();assert.equal(f.questions.length,0);assert.equal(f.cues.length,0);
 f.now(13000);f.loop.tick();await flush();await f.session.current.done;assert.match(f.questions[0],/成本和边界/);
});
test('a late misrecognized Access name is never submitted as a question',()=>{
 let now=1000;const turns=new AddressedTurns({clock:()=>now,twoStage:true,speakerAware:true,guardQuestionEnd:true});turns.arm({startMs:0,endMs:500});turns.acknowledged();turns.observe(e('name','Nexus',0,500));turns.observe(e('alias','Access.',1000,1000));now=10000;assert.equal(turns.tick(),null);assert.equal(turns.question(),'');
});
test('a native Next is rendering binds only an already armed wake at the same audio boundary',async t=>{
 const f=fixture(t,async()=>({complete:true}));
 f.loop.armWake({startMs:0,endMs:900});await f.loop.wakeReply;
 f.transcript('name','Next is.',0,0);assert.equal(f.loop.turns.pending.speaker,'owner');assert.equal(f.loop.turns.question(),'');
 f.voice(3000);f.transcript('question','请把刚才的决定整理成三条。',2000,3000);f.now(6000);f.loop.tick();await flush();await f.session.current.done;
 assert.deepEqual(f.questions,['请把刚才的决定整理成三条。']);
 const idle=new AddressedTurns({twoStage:true,speakerAware:true,guardQuestionEnd:true});
 assert.equal(idle.observe(e('ordinary','Next is.',0,0)).kind,'context');assert.equal(idle.pending,null);
 const mismatched=new AddressedTurns({clock:()=>1000,twoStage:true,speakerAware:true,guardQuestionEnd:true});mismatched.arm({startMs:0,endMs:900});mismatched.acknowledged();
 mismatched.observe(e('late','Next is.',6000,6000));assert.equal(mismatched.pending.speaker,null);
});
test('end checks fail closed and explicit native dates or roles are not required for a complete question',async()=>{
 const judge=createTurnEndJudge({key:'test',base:'https://example.test/v1',transport:async(u,o)=>{const body=JSON.parse(o.body);assert.equal(body.reasoning.effort,'low');assert.equal(body.stream,false);assert.equal(body.store,false);return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'{"status":"complete","confidence":"low"}'}]}]});}});
 assert.deepEqual(await judge({question:'请把它画成图。'}),{complete:false});
});
test('routing timeout never creates a blind high request and retains attempt diagnostics',async()=>{
 let calls=0;const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',routeTimeoutMs:15,transport:async(u,o)=>{calls++;return new Promise((r,j)=>o.signal.addEventListener('abort',()=>j(o.signal.reason),{once:true}));}});
 await assert.rejects(()=>answer({question:'查已有记录',entries:[],onSegment:()=>assert.fail('no answer')}),e=>e.code==='MODEL_ROUTE_TIMEOUT'&&e.metrics.reasoningEffort==='low');assert.equal(calls,1);
});
test('a failed model produces one explicit failure notice and cannot claim completion or replay its spoken prefix',async t=>{
 const store=new MeetingStore();t.after(()=>store.close());let plays=0,notices=0;
 const s=new MeetingSession(store,store.create().id,{streamAnswers:true,deferSpeechDuringAnswer:true,answerer:async({onSegment})=>{await onSegment({text:'已经核实第一点。',sourceIds:[]});await flush();throw Object.assign(Error('timed out'),{code:'MODEL_TIMEOUT',metrics:{durationMs:30000}});},player:async({onStart})=>{plays++;onStart();return {kind:'player_ack'};},failureNotifier:async({partialAudio})=>{notices++;assert.equal(partialAudio,true);return {kind:'player_ack'};}});
 s.send({requestId:'fail',text:'请分析'});await s.current.done;assert.equal(plays,1);assert.equal(notices,1);assert.equal(s.current.status,'failed');assert.equal(s.events().filter(e=>e.type==='answer.completed').length,0);assert.equal(s.events().filter(e=>e.type==='answer.failure_notice_completed').length,1);assert.equal(s.events().find(e=>e.type==='answer.timing').payload.model.durationMs,30000);
});
test('reset cancels an in-progress failure notice and prevents a stale notice from re-entering the new meeting context',async t=>{
 const store=new MeetingStore();t.after(()=>store.close());let started;const ready=new Promise(r=>started=r);let cancelled=false;
 const s=new MeetingSession(store,store.create().id,{streamAnswers:true,answerer:async()=>{throw Error('failed');},player:async()=>({kind:'player_ack'}),failureNotifier:async({signal})=>{started();await new Promise(r=>signal.addEventListener('abort',()=>{cancelled=true;r();},{once:true}));signal.throwIfAborted();}});
 s.send({requestId:'reset',text:'查询'});const job=s.current;await ready;assert.equal(job.status,'reporting_failure');s.resetContext();await job.done;assert.equal(cancelled,true);assert.equal(s.contextEvents().some(e=>e.type==='answer.failure_notice_completed'),false);
});

test('a slow answer gives one progress cue and formal playback waits for that cue to end',async t=>{
 const store=new MeetingStore();t.after(()=>store.close());let modelReady,releaseModel,progressReady,releaseProgress;const modelWait=new Promise(r=>releaseModel=r),progressStarted=new Promise(r=>progressReady=r),progressWait=new Promise(r=>releaseProgress=r);let progressCount=0,plays=0;
 const s=new MeetingSession(store,store.create().id,{streamAnswers:true,deferSpeechDuringAnswer:true,progressAfterMs:5,answerer:async({onSegment})=>{await modelWait;await onSegment({text:'完整回答。',sourceIds:[]});return {};},progressNotifier:async()=>{progressCount++;progressReady();await progressWait;},player:async({onStart})=>{plays++;onStart();return {kind:'player_ack'};}});
 s.send({requestId:'progress',text:'请分析'});await progressStarted;releaseModel();await flush();assert.equal(plays,0);releaseProgress();await s.current.done;assert.equal(progressCount,1);assert.equal(plays,1);assert.equal(s.current.status,'completed');
});

test('opt-in empty routing timeout retries the same GPT once without upgrading reasoning',async()=>{
 const requests=[],fallbacks=[],sentences=[];
 const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',routeTimeoutMs:15,routeRetries:1,transport:async(u,o)=>{
  requests.push(JSON.parse(o.body));if(requests.length===1)return new Promise((r,j)=>o.signal.addEventListener('abort',()=>j(o.signal.reason),{once:true}));
  return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'{"type":"route","task":"fact","confidence":"high"}\n{"type":"sentence","text":"林舟负责。","sourceIds":[]}\n{"type":"end"}\n'}]}]});
 }});
 const result=await answer({question:'谁负责？',entries:[],onSegment:s=>sentences.push(s),onReasoningFallback:e=>fallbacks.push(e)});
 assert.equal(requests.length,2);assert.equal(requests.every(r=>r.model==='wangsu/gpt-6.1-sol'&&r.reasoning.effort==='low'),true);assert.equal(sentences.length,1);assert.equal(fallbacks[0].fallback,'retry_same_model_once');assert.equal(result.metrics.routeRetries,1);
});
test('opt-in retry is bounded at two empty route requests',async()=>{
 let calls=0;const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',routeTimeoutMs:10,routeRetries:1,transport:async(u,o)=>{calls++;return new Promise((r,j)=>o.signal.addEventListener('abort',()=>j(o.signal.reason),{once:true}));}});
 await assert.rejects(()=>answer({question:'谁负责？',entries:[],onSegment:()=>assert.fail('no answer')}),e=>e.code==='MODEL_ROUTE_TIMEOUT');assert.equal(calls,2);
});
