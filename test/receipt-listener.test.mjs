import test from 'node:test';import assert from 'node:assert/strict';
import {ReceiptListener} from '../feishu-client/receipt-listener.mjs';
import {VoiceLoop} from '../feishu-client/voice-loop.mjs';
import {MeetingSession} from '../server/session.mjs';import {MeetingStore} from '../server/store.mjs';
import {createTurnEndJudge} from '../feishu-client/turn-end.mjs';
const flush=()=>new Promise(r=>setImmediate(r));
const pcm=Buffer.alloc(12800);for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(1000,i);
function fixture(t,{judge=async()=>({complete:true}),auxJudge=null,responder=async({onStart})=>{onStart();return {kind:'player_ack'};}}={}){
 let now=1000;const store=new MeetingStore();t.after(()=>store.close());let loop;const questions=[],streams=[],checks=[],receipts=[];
 const session=new MeetingSession(store,store.create().id,{clock:()=>now,streamAnswers:true,deferSpeechDuringAnswer:true,acknowledger:o=>loop.acknowledgeQuestion(o),answerer:async({question,onSegment})=>{questions.push(question);await onSegment({text:'回答。',sourceIds:[]});return {};},player:async()=>({kind:'player_ack'})});
 loop=new VoiceLoop({session,speech:{},clock:()=>now,twoStageWake:true,auxiliaryReceipt:true,classifyQuestionEnd:o=>{checks.push(o.question);return judge(o);},classifyAuxiliaryEnd:auxJudge,wakeResponder:async({onStart})=>{onStart();return {kind:'player_ack'};},questionResponder:async o=>{receipts.push(now);return responder(o);},createAsr:(s,options)=>{const stream={options,ended:false,push(){},close(){this.ended=true;}};streams.push(stream);return stream;}});t.after(()=>loop.close());loop.setInputMode('feishu_native');
 return {loop,session,questions,streams,checks,receipts,at:n=>now=n,voice:n=>{now=n;loop.push(pcm,n-400);},async wake(){loop.armWake({startMs:0,endMs:500});await loop.wakeReply;},aux:(text,startMs,endMs,more={})=>streams.at(-1).options.onTranscript({text,startMs,endMs,final:true,...more}),native:(text,startMs,endMs)=>loop.transcript({participantId:'owner',text,startMs,endMs,final:true},loop.epoch)};
}
test('auxiliary ASR opens only for post-wake speech and never adds its text to meeting history or answers',async t=>{
 const f=fixture(t);f.voice(1000);assert.equal(f.streams.length,0);await f.wake();f.voice(3000);assert.equal(f.streams.length,1);assert.equal(f.streams[0].options.participantId,'receipt-only-mix');
 f.aux('请说明方案。',2000,3000);f.at(3600);f.loop.tick();await flush();assert.deepEqual(f.checks,['请说明方案。']);assert.equal(f.receipts.length,0);
 f.at(5999);f.loop.tick();assert.equal(f.receipts.length,0);f.at(6000);f.loop.tick();await flush();assert.equal(f.receipts.length,1);assert.equal(f.questions.length,0);assert.equal(f.session.latestTranscript().length,0);
 const event=f.session.events().find(e=>e.type==='question.receipt_audio_started');assert.equal(event.payload.origin,'auxiliary_semantic');assert.equal(event.payload.questionEndToFeedbackMs,3000);assert.equal(f.streams[0].ended,true);
});
test('a two-second pause and continuation invalidate an early complete decision before receipt',async t=>{
 const f=fixture(t);await f.wake();f.voice(3000);f.aux('请说明方案。',2000,3000);f.at(3600);f.loop.tick();await flush();
 f.voice(5000);f.aux('还要比较成本。',4600,5000);f.at(5600);f.loop.tick();await flush();f.at(7999);f.loop.tick();assert.equal(f.receipts.length,0);
 f.at(8000);f.loop.tick();await flush();assert.equal(f.receipts.length,1);assert.equal(f.questions.length,0);assert.match(f.checks.at(-1),/比较成本/);
});
test('incomplete or interim ASR cannot cause an early receipt; revisions replace the old wording',async t=>{
 const f=fixture(t,{judge:async({question})=>({complete:question.endsWith('整理成三条。')})});await f.wake();f.voice(3000);const initial=f.aux('请把刚才的决定。',2000,3000,{final:false});f.at(7000);f.loop.tick();await flush();assert.equal(f.checks.length,0);
 const final=f.aux('请把刚才的决定。',2000,3000,{revisionOf:initial.id});f.at(7600);f.loop.tick();await flush();assert.equal(f.receipts.length,0);
 f.aux('请把刚才的决定整理成三条。',2000,3000,{revisionOf:final.id});f.at(8200);f.loop.tick();await flush();assert.deepEqual(f.checks,['请把刚才的决定。','请把刚才的决定整理成三条。']);assert.equal(f.receipts.length,1);
});
test('formal question and native completeness remain independent of differing auxiliary text, and reuse the receipt once',async t=>{
 const f=fixture(t);await f.wake();f.voice(3000);f.aux('辅助识别成了另一个问题。',2000,3000);f.at(6000);f.loop.tick();await flush();assert.equal(f.receipts.length,1);assert.equal(f.questions.length,0);
 f.at(16000);f.native('Nexus',0,500);f.native('请说明真实问题。',2000,3000);f.at(17200);f.loop.tick();await flush();await f.session.current.done;
 assert.deepEqual(f.questions,['请说明真实问题。']);assert.deepEqual(f.checks,['辅助识别成了另一个问题。','请说明真实问题。']);assert.equal(f.receipts.length,1);assert.equal(f.loop.receiptListener.capture,null);assert.equal(f.loop.receiptListener.parts.size,0);
 assert.equal(f.session.latestTranscript().some(e=>e.payload.text.includes('辅助识别')),false);
});
test('resumed speech aborts a running auxiliary check; reset rejects late ASR callbacks and verdicts',async t=>{
 let release;const f=fixture(t,{judge:async()=>new Promise(r=>release=r)});await f.wake();f.voice(3000);f.aux('请说明方案。',2000,3000);f.at(3600);f.loop.tick();await flush();const old=f.streams[0].options;
 f.voice(5000);release({complete:true});await flush();f.at(9000);f.loop.tick();await flush();assert.equal(f.receipts.length,0);
 f.loop.reset();assert.equal(f.streams[0].ended,true);assert.equal(f.loop.receiptListener.parts.size,0);assert.equal(old.onTranscript({text:'旧稿',startMs:2000,endMs:3000,final:true}).id,null);f.at(20000);f.loop.tick();await flush();assert.equal(f.receipts.length,0);
});
test('an auxiliary ASR gap fails closed and native acceptance still confirms and answers',async t=>{
 const f=fixture(t);await f.wake();f.voice(3000);f.streams[0].options.onGap();f.at(10000);f.loop.tick();await flush();assert.equal(f.receipts.length,0);assert.equal(f.loop.receiptListener.failed,true);
 f.at(16000);f.native('Nexus',0,500);f.native('请说明方案。',2000,3000);f.at(17200);f.loop.tick();await flush();await f.session.current.done;assert.equal(f.receipts.length,1);assert.deepEqual(f.questions,['请说明方案。']);
});
test('continuing speech keeps a started short receipt intact without submitting a partial question',async t=>{
 let calls=0,finish;const f=fixture(t,{responder:async({onStart,signal})=>{calls++;onStart();await new Promise(r=>finish=r);signal.throwIfAborted();return {kind:'player_ack'};}});await f.wake();f.voice(3000);f.aux('请说明方案。',2000,3000);f.at(6000);f.loop.tick();await flush();assert.equal(calls,1);
 f.voice(6500);await flush();assert.equal(f.loop.captureReceipt.controller.signal.aborted,false);assert.equal(f.questions.length,0);finish();await flush();
 f.at(16000);f.native('Nexus',0,500);f.native('请说明方案，也比较成本。',2000,6500);f.at(17200);f.loop.tick();await flush();await f.session.current.done;
 assert.equal(calls,1);assert.equal(f.session.current.status,'completed');assert.deepEqual(f.questions,['请说明方案，也比较成本。']);
});
test('switching input, closing and a stale caption watermark cannot acknowledge auxiliary text',async t=>{
 const f=fixture(t);await f.wake();f.voice(3000);f.aux('只有旧片段。',2000,3000);f.voice(8000);f.at(12000);f.loop.tick();await flush();assert.equal(f.receipts.length,0);assert.equal(f.checks.length,0);
 f.loop.setInputMode('asr');assert.equal(f.streams[0].ended,true);assert.equal(f.loop.receiptListener.capture,null);f.loop.close();assert.equal(f.loop.receiptListener.parts.size,0);
});
test('receipt-listener failures and empty input never guess a complete question',async()=>{
 let now=1000;const calls=[],f=new ReceiptListener({speech:{},clock:()=>now,createAsr:()=>{throw Error('unavailable');},classify:async()=>({complete:true}),onReceipt:()=>calls.push('cue')});f.sync({acknowledgedAt:0});f.push(pcm,600,true);assert.equal(f.failed,true);now=10000;f.tick();await flush();assert.equal(calls.length,0);f.clear();assert.equal(f.state().active,false);
});
test('a separate fast auxiliary judge cannot replace the native question-end judge',async t=>{
 let aux=0;const f=fixture(t,{auxJudge:async()=>{aux++;return {complete:true};},judge:async()=>({complete:false})});await f.wake();f.voice(3000);f.aux('辅助认为完整。',2000,3000);f.at(6000);f.loop.tick();await flush();assert.equal(aux,1);assert.equal(f.receipts.length,1);
 f.at(16000);f.native('Nexus',0,500);f.native('把刚才的决定。',2000,3000);f.at(17200);f.loop.tick();await flush();assert.deepEqual(f.checks,['把刚才的决定。']);assert.equal(f.questions.length,0);
});
test('turn-end effort is explicit per judge and every classification remains a non-stored boundary-only request',async()=>{
 const requests=[];const transport=async(u,o)=>{requests.push(JSON.parse(o.body));return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'{"status":"complete","confidence":"high"}'}]}]});};
 const shared={key:'test',base:'https://example.test/v1',transport};await createTurnEndJudge(shared)({question:'请比较方案。'});await createTurnEndJudge({...shared,model:'aliyun/qwen3.8-flash',reasoningEffort:'none'})({question:'请比较方案。'});
 assert.equal(requests[0].model,'wangsu/gpt-6.1-sol');assert.equal(requests[0].reasoning.effort,'low');assert.equal(requests[1].model,'aliyun/qwen3.8-flash');assert.equal(requests[1].reasoning.effort,'none');assert.equal(requests.every(r=>r.store===false&&r.stream===false&&!r.tools),true);
});
