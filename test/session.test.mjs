import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MeetingStore} from '../server/store.mjs';
import {MeetingSession} from '../server/session.mjs';

const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
function setup(t,adapters={}) {
  let now=1000;
  const store=new MeetingStore(':memory:',{clock:()=>now});t.after(()=>store.close());
  const id=store.create().id;
  const session=new MeetingSession(store,id,{clock:()=>now,...adapters});
  return {store,id,session,time:n=>now=n,entry:(overrides={})=>session.transcript({participantId:'1',participantName:'甲',text:'接口改为周五交付',startMs:1100,endMs:1300,...overrides})};
}

test('source and changed-context validation overlap before playback, while a source rejection still blocks speech',async t=>{
  const model=deferred(),both=deferred(),release=deferred();let checks=0,plays=0;
  const check=async()=>{if(++checks===2)both.resolve();await release.promise;return true;};
  const {session,entry}=setup(t,{answerer:async()=>{await model.promise;return {text:'先做只读演示。',sourceIds:['company'],externalSources:[{id:'company'}]};},
    validateAnswer:check,validateSources:check,player:async()=>{plays++;return {kind:'receiver_ack'};}});
  session.send({requestId:'parallel',text:'周四怎么办？'});const job=session.current;entry();model.resolve();await both.promise;
  assert.equal(checks,2);assert.equal(plays,0);release.resolve();await job.done;assert.equal(job.status,'completed');assert.equal(plays,1);
  session.validateSources=async()=>false;session.send({requestId:'blocked',text:'继续？'});await session.current.done;
  assert.equal(session.current.status,'stopped');assert.equal(session.current.reason,'company_sources_changed');assert.equal(plays,1);
});

test('discussion alone cannot trigger reasoning; transcripts keep arriving while reasoning',async t=>{
  let calls=0;const gate=deferred();
  const {session,entry}=setup(t,{answerer:async()=>{calls++;await gate.promise;return {text:'回答',sourceIds:[]};},player:async()=>({kind:'receiver_ack'})});
  entry();assert.equal(calls,0);
  session.send({requestId:'r1',text:'还能周四试用吗？'});const job=session.current;
  entry({startMs:1500,endMs:1700,text:'只读演示也可以'});
  assert.equal(session.latestTranscript().length,2);
  gate.resolve();await job.done;
  assert.equal(calls,1);assert.equal(job.status,'stopped');
  assert.equal(session.events().at(-1).payload.reason,'context_changed_before_playback');
});

test('question window contains only the chosen participant, including late transcription',t=>{
  const {session,time,entry}=setup(t);
  session.startQuestion({participantId:'1'});
  entry({participantId:'2',participantName:'乙',text:'别人的插话'});
  time(2000);session.finishQuestion();
  assert.equal(session.questionCandidate().needsReview,true);
  entry();
  assert.equal(session.questionCandidate().text,'接口改为周五交付');
  assert.equal(session.questionCandidate().needsReview,false);
  assert.equal(session.latestTranscript().length,2);
});

test('utterance crossing click boundary requires review; interim text is never treated as final',t=>{
  const {session,time,entry}=setup(t);
  session.startQuestion({participantId:'1'});time(2000);session.finishQuestion();
  entry({startMs:900,endMs:1200,final:false});
  assert.equal(session.questionCandidate().needsReview,true);
  assert.match(session.questionCandidate().reason,/边界/);
});

test('revisions preserve originals and question references follow the current revision',t=>{
  const {session,time,entry}=setup(t);
  session.startQuestion({participantId:'1'});
  const original=entry({text:'周三交付',final:false});
  const revised=entry({text:'周五交付',revisionOf:original.id});
  time(2000);session.finishQuestion();
  assert.equal(session.events().filter(e=>e.type==='transcript.entry').length,2);
  assert.deepEqual(session.questionCandidate().sourceIds,[revised.id]);
  assert.equal(session.questionCandidate().text,'周五交付');
});

test('stop aborts reasoning and late model output cannot synthesize or play',async t=>{
  const gate=deferred();let plays=0;let signal;
  const {session,entry}=setup(t,{answerer:async options=>{signal=options.signal;await gate.promise;return {text:'晚到的旧回答'};},player:async()=>{plays++;return {kind:'receiver_ack'};}});
  session.send({requestId:'r1',text:'问题'});const old=session.current;
  session.stop();assert.equal(signal.aborted,true);entry();
  gate.resolve();await old.done;
  assert.equal(plays,0);assert.equal(session.latestTranscript().length,1);
  assert.equal(session.events().filter(e=>e.type==='answer.generated').length,0);
});

test('stop during playback aborts the player; its late receipt cannot complete the answer',async t=>{
  const started=deferred(),played=deferred();let signal;
  const {session}=setup(t,{answerer:async()=>({text:'回答',sourceIds:[]}),player:async options=>{signal=options.signal;started.resolve();return played.promise;}});
  session.send({requestId:'r1',text:'问题'});const job=session.current;await started.promise;
  session.stop();assert.equal(signal.aborted,true);played.resolve({kind:'receiver_ack'});await job.done;
  assert.equal(job.status,'stopped');assert.equal(session.events().some(e=>e.type==='answer.completed'),false);
});

test('duplicate send uses one job, even after stop; a new request can continue',async t=>{
  let calls=0;const gate=deferred();
  const {session}=setup(t,{answerer:async()=>{calls++;await gate.promise;return {text:'回答'};},player:async()=>({kind:'receiver_ack'})});
  const first=session.send({requestId:'r1',text:'问题'});const old=session.current;session.stop();
  const duplicate=session.send({requestId:'r1',text:'问题'});
  assert.equal(first.answerId,duplicate.answerId);assert.equal(duplicate.duplicate,true);assert.equal(calls,1);
  session.send({requestId:'r2',text:'新问题'});const next=session.current;
  gate.resolve();await Promise.all([old.done,next.done]);
  assert.equal(calls,2);assert.equal(old.status,'stopped');assert.equal(next.status,'completed');
});

test('fabricated source blocks playback; generated audio is not a playback confirmation',async t=>{
  let plays=0;
  const {session}=setup(t,{answerer:async()=>({text:'回答',sourceIds:['nonexistent']}),player:async()=>{plays++;return {kind:'receiver_ack'};}});
  session.send({requestId:'r1',text:'问题'});await session.current.done;
  assert.equal(plays,0);assert.equal(session.current.status,'failed');
  session.answerer=async()=>({text:'回答',sourceIds:[]});session.player=async()=>({kind:'generated'});
  session.send({requestId:'r2',text:'问题'});await session.current.done;
  assert.equal(session.current.status,'failed');assert.equal(session.events().some(e=>e.type==='answer.completed'),false);
});

test('restart preserves history, never replays an unfinished answer, and retains idempotency',async t=>{
  const folder=mkdtempSync(join(tmpdir(),'meeting-demo-test-'));t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const file=join(folder,'meetings.sqlite');let store=new MeetingStore(file);const id=store.create().id;
  store.append(id,'answer.started',{answerId:'old',requestId:'request-before-restart'});store.close();
  store=new MeetingStore(file);t.after(()=>store.close());
  const session=new MeetingSession(store,id);
  assert.equal(session.events().at(-1).type,'answer.interrupted');
  assert.deepEqual(session.send({requestId:'request-before-restart',text:'问题'}),{answerId:'old',duplicate:true});
  assert.equal(session.current,null);
});

test('no configured adapters means no answer; no false meeting connection is reported',t=>{
  const {session}=setup(t);
  assert.throws(()=>session.send({requestId:'r1',text:'问题'}),/尚未接通/);
  assert.equal(session.snapshot().connection,'not_connected');
});

test('reset removes prior transcript, question and answer history from the next answer and survives reload',async t=>{
  const gate=deferred();let oldSignal,plays=0,received;
  const {session,entry,time,store,id}=setup(t,{answerer:async options=>{oldSignal=options.signal;await gate.promise;return {text:'旧推理晚到的回答',sourceIds:[]};},player:async()=>{plays++;return {kind:'receiver_ack'};}});
  entry({text:'旧会议内容'});session.append('answer.generated',{answerId:'previous',text:'旧回答',sourceIds:[]});
  session.send({requestId:'before-reset',text:'旧提问'});const oldJob=session.current;
  time(2000);session.resetContext();assert.equal(oldSignal.aborted,true);assert.equal(session.current,null);
  assert.equal(session.snapshot().transcript.length,0);assert.equal(session.snapshot().events.some(e=>e.type==='answer.generated'),false);
  assert.equal(entry({text:'清空前的迟到识别',startMs:1500,endMs:2200}).ignored,true);
  entry({text:'新讨论',startMs:2100,endMs:2300});
  session.answerer=async options=>{received=options;return {text:'只使用新讨论',sourceIds:options.entries.map(e=>e.id)};};
  session.send({requestId:'after-reset',text:'现在怎么办？'});await session.current.done;
  gate.resolve();await oldJob.done;
  assert.deepEqual(received.entries.map(e=>e.payload.text),['新讨论']);assert.deepEqual(received.history,[]);assert.equal(plays,1);
  assert.equal(JSON.stringify(session.snapshot()).includes('旧会议内容'),false);
  const reloaded=new MeetingSession(store,id);assert.deepEqual(reloaded.context,session.context);
  assert.deepEqual(reloaded.latestTranscript().map(e=>e.payload.text),['新讨论']);
  assert.equal(reloaded.send({requestId:'before-reset',text:'旧请求重试'}).duplicate,true);
  reloaded.startQuestion({participantId:'1'});reloaded.resetContext();assert.equal(reloaded.questionCandidate(),null);
});

test('reset during playback aborts the audio and rejects its late completion',async t=>{
  const playing=deferred(),done=deferred();let signal;
  const {session,time}=setup(t,{answerer:async()=>({text:'正在播出的旧回答',sourceIds:[]}),player:async options=>{signal=options.signal;playing.resolve();return done.promise;}});
  session.send({requestId:'old-playback',text:'旧问题'});const old=session.current;await playing.promise;
  time(3000);session.resetContext();assert.equal(signal.aborted,true);assert.equal(session.snapshot().current,null);
  done.resolve({kind:'receiver_ack'});await old.done;
  assert.equal(session.snapshot().events.some(e=>e.type==='answer.completed'),false);
});

test('ordinary speech arriving during a successful validation no longer silently cancels the answer',async t=>{
  let calls=0,plays=0;
  const {session,entry}=setup(t,{answerer:async()=>{entry({text:'有人补充普通信息'});return {text:'可继续按现有方案讨论',sourceIds:[]};},validateAnswer:async()=>{calls++;await Promise.resolve();entry({text:'复核时仍有人正常发言',startMs:1500+calls,endMs:1600+calls});return true;},player:async()=>{plays++;return {kind:'receiver_ack'};}});
  session.send({requestId:'continuous-discussion',text:'我们现在怎么安排？'});await session.current.done;
  assert.equal(session.current.status,'completed');assert.equal(plays,1);assert.ok(calls>=1);
  assert.equal(session.events().some(e=>e.type==='answer.stopped'),false);
});

test('Start then Send captures the selected speaker without requiring an extra end click',async t=>{
  let received;
  const {session,time,entry}=setup(t,{answerer:async options=>{received=options;return {text:'先缩小试用范围',sourceIds:options.entries.map(e=>e.id)};},player:async()=>({kind:'receiver_ack'})});
  session.startQuestion({participantId:'1'});entry({text:'周四怎么试用？'});
  entry({participantId:'2',text:'只读演示也可以'});time(2000);
  session.send({requestId:'r1'});await session.current.done;
  assert.equal(received.question,'周四怎么试用？');assert.equal(received.entries.length,2);
  assert.equal(session.current.status,'completed');assert.equal(session.capture,null);
});

test('Send with unfinished transcription holds the question for review rather than guessing',t=>{
  const {session,time,entry}=setup(t,{answerer:async()=>({text:'回答'}),player:async()=>({kind:'receiver_ack'})});
  session.startQuestion({participantId:'1'});entry({final:false});time(2000);
  assert.throws(()=>session.send({requestId:'r1'}),/核对/);
  assert.equal(session.capture.endMs,2000);assert.equal(session.current,null);
});

test('receipt plays alongside retrieval and thinking, then finishes before the actual answer',async t=>{
  const ack=deferred(),model=deferred();let heard=0,received,ackStarted=false;
  const {session,entry,time}=setup(t,{acknowledger:async()=>{ackStarted=true;await ack.promise;return {kind:'player_ack'};},
    answerer:async options=>{received=options;options.onStage('retrieving');await model.promise;options.onStage('reasoning');return {text:'先做只读演示',sourceIds:options.entries.map(e=>e.id)};},player:async()=>{heard++;return {kind:'receiver_ack'};}});
  entry({startMs:500,endMs:700,text:'完整接口延至周五，周四可以先做只读演示'});time(2000);
  session.startQuestion({participantId:'1'});entry({startMs:2100,endMs:2300,text:'那周四怎么办？'});time(3000);
  session.send({requestId:'with-receipt'});await Promise.resolve();assert.equal(ackStarted,true);
  assert.equal(session.current.status,'retrieving');assert.equal(received.entries.length,2);
  assert.equal(received.entries[0].payload.text,'完整接口延至周五，周四可以先做只读演示');
  model.resolve();await Promise.resolve();assert.equal(heard,0);
  ack.resolve();await session.current.done;assert.equal(heard,1);assert.equal(session.current.status,'completed');
  assert.equal(session.events().filter(e=>e.type==='answer.acknowledged').length,1);
});

test('Stop during the receipt cancels receipt and thinking without stopping transcript intake',async t=>{
  const ack=deferred(),model=deferred();let acknowledgementSignal,answerPlays=0;
  const {session,entry}=setup(t,{acknowledger:async({signal})=>{acknowledgementSignal=signal;await ack.promise;return {kind:'player_ack'};},answerer:async()=>{await model.promise;return {text:'晚到的回答',sourceIds:[]};},player:async()=>{answerPlays++;return {kind:'receiver_ack'};}});
  session.send({requestId:'cancel-receipt',text:'怎么做？'});await Promise.resolve();session.stop();entry();
  assert.equal(acknowledgementSignal.aborted,true);ack.resolve();model.resolve();await session.current.done;
  assert.equal(answerPlays,0);assert.equal(session.current.status,'stopped');assert.equal(session.latestTranscript().length,1);
  assert.equal(session.events().some(e=>e.type==='answer.acknowledged'),false);
});
