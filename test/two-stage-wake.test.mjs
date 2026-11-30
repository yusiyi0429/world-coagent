import test from 'node:test';
import assert from 'node:assert/strict';
import {AddressedTurns,isBareWake} from '../feishu-client/addressing.mjs';
import {FastWake} from '../feishu-client/fast-wake.mjs';
import {ShortSpeech} from '../feishu-client/short-speech.mjs';
import {MeetingStore} from '../server/store.mjs';
import {MeetingSession} from '../server/session.mjs';
import {VoiceLoop} from '../feishu-client/voice-loop.mjs';
import {ttsRequestParams} from '../server/speech.mjs';
import {voiceProfile} from '../feishu-client/voice-profile.mjs';
const e=(id,text,more={})=>({id,type:'transcript.entry',payload:{participantId:'owner',text,final:true,startMs:1000,endMs:1500,...more}});
const flush=()=>new Promise(r=>setImmediate(r));
const deferred=()=>{let resolve;return {promise:new Promise(r=>{resolve=r;}),resolve:v=>resolve(v)};};

test('bare name is acknowledged before capture can submit; its next sentence needs no name',()=>{
  let now=2000;const turns=new AddressedTurns({clock:()=>now,twoStage:true,speakerAware:true});
  assert.equal(turns.observe(e('name','Nexus.')).kind,'wake');
  turns.observe(e('q','刚才谁负责，哪天复盘？',{startMs:2200,endMs:4000}));now=10000;assert.equal(turns.tick(),null);
  assert.equal(turns.acknowledged(),true);now=11300;
  assert.equal(turns.tick().question,'刚才谁负责，哪天复盘？');assert.equal(turns.tick(),null);
});
test('a fast wake binds to the native speaker despite a late name and an earlier-delivered question',()=>{
  let now=2000;const turns=new AddressedTurns({clock:()=>now,twoStage:true,speakerAware:true,maxQuestionMs:90000});
  assert.equal(turns.arm({startMs:1000,endMs:1500}),true);turns.acknowledged();
  turns.observe(e('overlap','对对对',{participantId:'other',startMs:1100,endMs:1600}));assert.equal(turns.pending.speaker,null);
  now=15000;assert.equal(turns.observe(e('q','刚才决定周几交付？',{startMs:3000,endMs:5000})).kind,'awaiting_speaker');
  turns.observe(e('other','不相关的插话',{participantId:'other',startMs:3200,endMs:5200}));
  turns.observe(e('native-name','Access',{startMs:1000,endMs:1500}));assert.equal(turns.pending.speaker,'owner');
  now=16300;const ready=turns.tick();assert.equal(ready.question,'刚才决定周几交付？');assert.deepEqual(ready.sourceIds,['native-name','q']);
});
test('native speaker-aware capture ignores mixed-audio activity and other speakers while preserving question revisions',()=>{
  let now=2000;const turns=new AddressedTurns({clock:()=>now,twoStage:true,speakerAware:true});turns.observe(e('wake','Nexus'));turns.acknowledged();
  now=3000;turns.observe(e('a','按刚才的讨论，'));now=4400;assert.equal(turns.tick(),null);
  turns.observe(e('b','周四的风险是什么？'));turns.observe(e('b2','周五的风险是什么？',{revisionOf:'b'}));
  now=5800;turns.activity();turns.observe(e('other','我继续说别的。',{participantId:'other'}));
  assert.equal(turns.tick().question,'按刚才的讨论，周五的风险是什么？');
});
test('a complete native question stays separate from later talk published in the same API batch',()=>{
  let now=10000;const turns=new AddressedTurns({clock:()=>now,twoStage:true,speakerAware:true});turns.observe(e('wake','Nexus'));turns.acknowledged();
  turns.observe(e('q','周五谁负责交付？',{startMs:3000,endMs:5000}));
  assert.equal(turns.observe(e('next','我们继续讨论预算。',{startMs:8000,endMs:10000})).kind,'later_context');
  now=11300;assert.equal(turns.tick().question,'周五谁负责交付？');
});
test('native question snapshots exclude later discussion even if its transcript arrived before processing began',async t=>{
  const store=new MeetingStore();t.after(()=>store.close());let captured;
  const session=new MeetingSession(store,store.create().id,{deferSpeechDuringAnswer:true,answerer:async options=>{captured=options.entries;return {text:'周五交付。',sourceIds:[]};},player:async()=>({kind:'player_ack'})});
  session.transcript(e('before','周五交付。',{startMs:1000,endMs:2000}).payload);session.transcript(e('after','改成周一交付。',{startMs:7000,endMs:9000}).payload);
  session.send({requestId:'frozen',text:'哪天交付？',timing:{contextThroughMs:5000}});await session.current.done;
  assert.deepEqual(captured.map(e=>e.payload.text),['周五交付。']);assert.equal(session.latestTranscript().length,2);
});
test('an unanswered wake expires silently and a new wake can start; no native speaker is guessed',()=>{
  let now=2000;const turns=new AddressedTurns({clock:()=>now,twoStage:true,maxQuestionMs:90000});
  turns.arm({startMs:1000,endMs:1500});turns.acknowledged();
  turns.observe(e('random','这个问题怎么看？',{startMs:10000,endMs:12000,participantId:'someone'}));
  now=34000;assert.equal(turns.tick().kind,'expired');assert.equal(turns.pending,null);assert.equal(turns.observe(e('new','Nexus')).kind,'wake');
});
test('a late revision of an expired native wake cannot wake the assistant a second time',()=>{
  let now=2000;const turns=new AddressedTurns({clock:()=>now,twoStage:true});turns.observe(e('name','Nexus'));turns.acknowledged();
  now=34000;assert.equal(turns.tick().kind,'expired');assert.equal(turns.observe(e('late','Nexus。',{revisionOf:'name'})).kind,'duplicate');
});
test('real voice-loop wake audio completes before the question submits; ordinary speech during reasoning is deferred',async t=>{
  let now=2000;const store=new MeetingStore();t.after(()=>store.close());const audio=deferred(),model=deferred(),questions=[];
  const session=new MeetingSession(store,store.create().id,{clock:()=>now,deferSpeechDuringAnswer:true,
    answerer:async req=>{questions.push(req);await model.promise;return {text:'林知远负责，周三复盘。',sourceIds:[]};},player:async()=>({kind:'player_ack'})});
  const loop=new VoiceLoop({session,speech:{},clock:()=>now,twoStageWake:true,wakeResponder:async({onStart})=>{onStart();await audio.promise;return {kind:'receiver_ack'};}});t.after(()=>loop.close());loop.setInputMode('feishu_native');
  loop.transcript(e('name','Nexus').payload,loop.epoch);await flush();
  now=3000;loop.transcript(e('q','谁负责，哪天复盘？',{startMs:2500,endMs:2900}).payload,loop.epoch);now=5000;loop.tick();assert.equal(questions.length,0);
  audio.resolve();await loop.wakeReply;now=6400;loop.tick();await flush();assert.equal(questions[0].question,'谁负责，哪天复盘？');
  loop.transcript(e('later','下周另开一次会。',{startMs:6500,endMs:6800}).payload,loop.epoch);assert.equal(session.current.abort.signal.aborted,false);
  model.resolve();await session.current.done;assert.equal(session.current.status,'completed');assert.ok(session.latestTranscript().some(e=>e.payload.text==='下周另开一次会。'));
});
test('wake playback failures and reset never create a phantom listening session',async t=>{
  const store=new MeetingStore();t.after(()=>store.close());const session=new MeetingSession(store,store.create().id,{});
  const loop=new VoiceLoop({session,speech:{},twoStageWake:true,wakeResponder:async()=>{throw Error('unavailable');}});t.after(()=>loop.close());
  loop.transcript({...e('name','Nexus').payload,startMs:Date.now(),endMs:Date.now()},loop.epoch);await loop.wakeReply;assert.equal(loop.turns.pending,null);
  assert.ok(session.events().some(e=>e.type==='wake.failed'));assert.equal(session.events().some(e=>e.type==='answer.started'),false);
});
test('fast name detection waits for a pause, excludes product mentions and never records another meeting transcript',()=>{
  let now=2000,options,enabled=true;const wakes=[],streams=[];
  const detector=new FastWake({speech:{},clock:()=>now,enabled:()=>enabled,onWake:a=>{wakes.push(a);enabled=false;return true;},createAsr:(s,o)=>{options=o;const stream={push(){},close(){this.closed=true;}};streams.push(stream);return stream;}});
  const pcm=Buffer.alloc(6400);for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(1000,i);
  detector.push(pcm,1800);options.onTranscript({text:'Nexus',startMs:1800,endMs:2000,final:false});now=2200;detector.tick();assert.equal(wakes.length,0);
  options.onTranscript({text:'Nexus 的产品怎么样？',startMs:1800,endMs:2200,final:true});now=2800;detector.tick();assert.equal(wakes.length,0);
  options.onTranscript({text:'奈克瑟斯。',startMs:2700,endMs:2800,final:true});now=3300;detector.tick();assert.equal(wakes.length,1);assert.equal(streams[0].closed,true);
  options.onTranscript({text:'Nexus',startMs:2700,endMs:2800,final:true});detector.tick();assert.equal(wakes.length,1);detector.close();
  for(const text of ['Access','Nexus 的平台','别人提到 Nexus','我们以后叫 Nexus'])assert.equal(isBareWake(text),false,text);
  for(const text of ['Hey Nexas.','奈可瑟斯。','内克思'])assert.equal(isBareWake(text),true,text);
});
test('only fixed public clips are cached, reused once synthesized and remain cancellable per playback',async()=>{
  let calls=0;const clips=new ShortSpeech({synthesize:async(text,{onAudio})=>{calls++;await onAudio(Buffer.from([1,0,2,0]));}},['在，你说。']);
  await Promise.all([clips.load('在，你说。'),clips.load('在，你说。')]);assert.equal(calls,1);
  await assert.rejects(()=>clips.load('公司私人答案'));
  const c=new AbortController(),p=await clips.prepare('在，你说。',c.signal);c.abort();await assert.rejects(()=>p.audio().next());
});
test('the conversational voice uses the TTS JSON-string additions contract and never puts style instructions in spoken text',()=>{
  const p=ttsRequestParams({speaker:voiceProfile.speaker,speechInstruction:voiceProfile.instruction});
  assert.equal(p.speaker,'zh_female_zhixingnv_uranus_bigtts');assert.equal(typeof p.additions,'string');assert.equal(JSON.parse(p.additions).context_texts[0],voiceProfile.instruction);assert.equal(p.text,undefined);
  assert.equal(ttsRequestParams({speaker:'legacy'}).additions,undefined);
});

test('missing native caption after later audio reports a bounded capture failure, never submits a fragment',()=>{
 let now=2000;const turns=new AddressedTurns({clock:()=>now,twoStage:true,speakerAware:true,guardQuestionEnd:true,maxQuestionMs:180000});
 turns.observe(e('wake','Nexus'));turns.acknowledged();now=4000;turns.observe(e('q','谁负责？',{startMs:3000,endMs:4000}));now=9000;turns.activity();
 now=33000;assert.equal(turns.tick(),null);now=35001;assert.deepEqual(turns.tick(),{kind:'capture_failed',reason:'native_caption_catchup_timeout'});assert.equal(turns.pending,null);
 assert.equal(turns.observe(e('late','谁负责，预算又是多少？',{revisionOf:'q',startMs:3000,endMs:9000})).kind,'duplicate');
});

test('capture gap speaks one failure notice, locks new wakes during it, and allows the next request',async t=>{
 let now=2000,cues=0,finish;const store=new MeetingStore();const session=new MeetingSession(store,store.create().id,{clock:()=>now,deferSpeechDuringAnswer:true});
 const loop=new VoiceLoop({session,speech:{},clock:()=>now,twoStageWake:true,classifyQuestionEnd:async()=>({complete:true}),captureFailureResponder:async()=>{cues++;await new Promise(r=>finish=r);}});t.after(()=>{loop.close();store.close();});loop.setInputMode('feishu_native');
 loop.transcript(e('wake','Nexus').payload,loop.epoch);await flush();now=4000;loop.transcript(e('q','谁负责？',{startMs:3000,endMs:4000}).payload,loop.epoch);now=9000;loop.turns.activity();now=35001;loop.tick();await flush();
 assert.equal(cues,1);assert.equal(loop.busy,true);assert.equal(session.current,null);assert.equal(loop.armWake({startMs:35000,endMs:35001}),false);loop.tick();assert.equal(cues,1);finish();await flush();assert.equal(loop.busy,false);assert.equal(loop.armWake({startMs:35000,endMs:35001}),true);
});
