import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {encodeFrame,decodeFrame,ClientEvent} from '../feishu-client/realtime-dialog.mjs';
import {FastSlowAgent,sessionConfig} from '../feishu-client/fast-slow.mjs';
import {buildRagPack,selectSnippets} from '../feishu-client/briefing.mjs';
import {parseSlowBrain} from '../feishu-client/slow-brain.mjs';

const wait=ms=>new Promise(r=>setTimeout(r,ms));
const voiced=()=>{const b=Buffer.alloc(6400);for(let i=0;i<b.length;i+=2)b.writeInt16LE(i%4?3000:-3000,i);return b;};
const quiet=()=>Buffer.alloc(6400);

class FakeRealtime extends EventEmitter {
  constructor(){super();this.ready=false;this.audio=[];this.rag=[];this.tts=[];this.queries=[];this.sent=[];}
  async open(){this.ready=true;}
  pushAudio(pcm){this.audio.push(pcm);return true;}
  ragText(items){this.rag.push(items);}
  ttsText(content){this.tts.push(content);}
  textQuery(content){this.queries.push(content);}
  send(event,payload){this.sent.push({event,payload});}
  async close(){this.ready=false;this.emit('closed');}
  reply(type,text,id){this.emit('sentenceStart',{tts_type:type,text,reply_id:id});this.emit('audio',Buffer.alloc(480));this.emit('ttsEnded',{reply_id:id});}
}
class FakePlayer {constructor(){this.writes=0;this.ends=0;this.aborts=0;}async write(buf,onStart){if(!this.writes++)onStart?.();}async end(){this.ends++;this.writes=0;}async abort(){this.aborts++;}}

function setup(options={}){
  const rts=[],events=[],boards=[];const player=new FakePlayer();
  const agent=new FastSlowAgent({createRealtime:()=>{const rt=new FakeRealtime();rts.push(rt);return rt;},player,
    retrieve:async q=>[{id:'s1',title:'十月目标',text:'十月公司目标：完成 M2 试点，负责人林知远。\n其他无关段落。'}],
    transcript:()=>[{payload:{participantName:'林知远',text:'我们决定周五交付接口'}}],
    onEvent:(type,payload)=>events.push({type,payload}),onBoard:b=>boards.push(b),followUpMs:200,continuationGraceMs:40,firstAudioTimeoutMs:300,slowQuietMs:50,slowMaxWaitMs:400,...options});
  return {agent,rts,events,player,boards,rt:()=>rts.at(-1)};
}

test('frame encoding matches the documented StartConnection bytes',()=>{
  assert.deepEqual([...encodeFrame({event:ClientEvent.StartConnection,payload:{}})],[17,20,16,0,0,0,0,1,0,0,0,2,123,125]);
  const sid='10000000-0000-4000-8000-000000000004';
  const frame=encodeFrame({event:ClientEvent.StartSession,sessionId:sid,payload:{dialog:{bot_name:'豆包',dialog_id:'',extra:null}}});
  assert.equal(frame.readUInt32BE(4),100);assert.equal(frame.readUInt32BE(8),36);assert.equal(frame.subarray(12,48).toString(),sid);
});

test('decodes server audio and json frames',()=>{
  const sid='e0000000-0000-4000-8000-000000000001',id=Buffer.from(sid),audio=Buffer.from([1,2,3,4]);
  const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;};
  const a=decodeFrame(Buffer.concat([Buffer.from([0x11,0xb4,0,0]),u32(352),u32(id.length),id,u32(audio.length),audio]));
  assert.equal(a.type,'audio');assert.equal(a.event,352);assert.deepEqual([...a.audio],[1,2,3,4]);
  const body=Buffer.from(JSON.stringify({tts_type:'external_rag',text:'好'}));
  const j=decodeFrame(Buffer.concat([Buffer.from([0x11,0x94,0x10,0]),u32(350),u32(id.length),id,u32(body.length),body]));
  assert.equal(j.event,350);assert.equal(j.payload.tts_type,'external_rag');
  const err=Buffer.from(JSON.stringify({error:'bad speaker'}));
  const e=decodeFrame(Buffer.concat([Buffer.from([0x11,0xf0,0x10,0]),u32(55000001),u32(err.length),err]));
  assert.equal(e.type,'error');assert.equal(e.message,'bad speaker');
});

test('a rejected handshake fails open() cleanly without crashing the process',async()=>{
  const {WebSocketServer}=await import('ws');const {RealtimeDialog}=await import('../feishu-client/realtime-dialog.mjs');
  const wss=new WebSocketServer({port:0,verifyClient:(info,cb)=>cb(false,403,'not granted')});
  await new Promise(r=>wss.once('listening',r));
  const rt=new RealtimeDialog({apiKey:'x',url:'ws://127.0.0.1:'+wss.address().port});
  await assert.rejects(rt.open(),e=>e.code==='REALTIME_HTTP_403');
  await wait(100);wss.close();
});

test('session config carries required extras and keep-alive input',()=>{
  const c=sessionConfig({systemRole:'x',speakingStyle:'y'});
  assert.ok(c.asr.extra&&c.tts.extra);assert.equal(c.dialog.extra.input_mod,'keep_alive');assert.equal(c.tts.audio_config.format,'pcm_s16le');
});

test('wake replays the start of the utterance, injects knowledge, plays only grounded speech',async()=>{
  const {agent,rt,events,player}=setup();
  const t0=Date.now();
  agent.pushAudio(quiet(),t0-3000);
  agent.pushAudio(voiced(),t0-400);agent.pushAudio(voiced(),t0-200);
  agent.onContextEntry({text:'Nexus 十月目标是什么',startMs:t0-400,endMs:t0,final:false});
  await wait(10);
  assert.equal(agent.feeding,true);
  assert.equal(rt().audio.length,20,'two 200 ms frames replayed in 20 ms packets, old silence skipped');
  agent.pushAudio(voiced(),t0);assert.equal(rt().audio.length,30);
  rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus，十月目标是什么？',is_interim:false}]});
  rt().emit('asrEnded',{});
  assert.equal(agent.feeding,true,'keeps listening briefly in case the question continues');
  await wait(20);
  const pack=rt().rag[0];assert.ok(pack,'knowledge pack sent');
  assert.ok(pack.some(i=>i.content.includes('周五交付接口')),'recent meeting talk included');
  assert.ok(pack.some(i=>i.content.includes('负责人林知远')),'ontology snippet included');
  assert.ok(JSON.stringify(pack).length<4000);
  rt().reply('default','我觉得十月目标可能是……','r0');
  assert.equal(player.writes,0,'model small talk is never played');
  rt().reply('external_rag','十月目标是完成 M2 试点，林知远负责。','r1');
  await wait(20);
  const generated=events.find(e=>e.type==='answer.generated');
  assert.ok(generated);assert.match(generated.payload.text,/M2 试点/);
  assert.ok(events.find(e=>e.type==='answer.first_audio'));
  assert.equal(agent.feeding,true,'follow-up window opens after answering');
  await wait(260);assert.equal(agent.feeding,false,'follow-up window closes when nobody continues');
});

test('a bare wake gets a short acknowledgement and keeps listening',async()=>{
  const {agent,rt,player}=setup();
  agent.onContextEntry({text:'Nexus',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus。'}]});rt().emit('asrEnded',{});
  await wait(5);
  assert.equal(rt().rag.length,0,'no knowledge pack for a bare wake');
  rt().reply('default','在，你说。','r1');await wait(10);
  assert.ok(player.ends>=1,'the model\'s own short reply is played for a bare wake');
  assert.equal(agent.feeding,true,'listens for the question right after the acknowledgement');
});

test('slow brain supplement is spoken at the next quiet moment; skip stays silent',async()=>{
  let resolve;const slow=()=>new Promise(r=>{resolve=r;});
  const {agent,rt,events}=setup({slowBrain:slow});
  agent.onContextEntry({text:'Nexus 这两个方案怎么取舍',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus 这两个方案怎么取舍'}]});rt().emit('asrEnded',{});
  await wait(10);
  rt().reply('external_rag','初步看 A 更稳，我再仔细想想，稍后补充。','r1');
  await wait(10);
  resolve({supplement:true,speech:'A 方案的关键风险在交付周期，建议先锁定负责人再定预算。',board:{title:'A 优先',points:['风险在交付周期'],table:null}});
  await wait(80);
  assert.equal(rt().queries.length,1);assert.match(rt().queries[0],/逐字说出.*A 方案的关键风险/);
  rt().reply('default','补充一点：A 方案的关键风险在交付周期。','r2');await wait(10);
  assert.ok(events.find(e=>e.type==='answer.supplement_spoken'));

  const s2=setup({slowBrain:async()=>({supplement:false,speech:'',board:null})});
  s2.agent.onContextEntry({text:'Nexus 谁负责',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);s2.rt().emit('asrInfo',{});s2.rt().emit('asr',{results:[{text:'Nexus 谁负责'}]});s2.rt().emit('asrEnded',{});
  await wait(30);
  assert.ok(s2.events.find(e=>e.type==='slow.finished'&&e.payload.supplement===false));
  assert.equal(s2.rt().queries.length,0);
});

test('supplement waits while someone is talking',async()=>{
  let resolve;const {agent,rt}=setup({slowBrain:()=>new Promise(r=>{resolve=r;}),slowQuietMs:150});
  agent.onContextEntry({text:'Nexus 分析一下',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus 分析一下'}]});rt().emit('asrEnded',{});
  await wait(10);rt().reply('external_rag','先说结论。','r1');await wait(10);
  agent.closeWindow('test');
  resolve({supplement:true,speech:'深入一点的看法。',board:null});
  for(let i=0;i<3;i++){agent.pushAudio(voiced(),Date.now());await wait(50);}
  assert.equal(rt().queries.length,0,'does not talk over people');
  await wait(400);
  assert.equal(rt().queries.length,1);
});

test('no audio after the knowledge pack triggers a spoken fallback instead of silence',async()=>{
  const {agent,rt,events}=setup();
  agent.onContextEntry({text:'Nexus 十月目标',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus 十月目标'}]});rt().emit('asrEnded',{});
  await wait(350);
  assert.ok(events.find(e=>e.type==='answer.first_audio_timeout'));
  assert.equal(rt().queries.length,1);
});

test('realtime disconnect fails the turn and reconnects; next wake works',async()=>{
  const {agent,rts,events}=setup();
  agent.onContextEntry({text:'Nexus 十月目标',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rts[0].emit('asrInfo',{});rts[0].emit('asr',{results:[{text:'Nexus 十月目标'}]});rts[0].emit('asrEnded',{});
  await wait(10);
  rts[0].ready=false;rts[0].emit('closed');
  assert.ok(events.find(e=>e.type==='answer.failed'&&e.payload.code==='REALTIME_CLOSED'));
  await wait(1100);
  assert.equal(rts.length,2,'reconnected');assert.ok(rts[1].ready);
  agent.onContextEntry({text:'Nexus 再说一次',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);assert.equal(agent.feeding,true);
  await agent.close();
});

test('calling Nexus to stop interrupts speech',async()=>{
  const {agent,rt,player,events}=setup();
  agent.onContextEntry({text:'Nexus 十月目标',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus 十月目标'}]});rt().emit('asrEnded',{});
  await wait(10);
  rt().emit('sentenceStart',{tts_type:'external_rag',reply_id:'r1'});rt().emit('audio',Buffer.alloc(480));
  agent.onContextEntry({text:'Nexus 停一下',startMs:Date.now(),endMs:Date.now()+300,final:false});
  assert.ok(events.find(e=>e.type==='answer.stopped'));assert.ok(player.aborts>=1);
  rt().emit('audio',Buffer.alloc(480));await wait(5);
  assert.equal(agent.speaking,false);
});

test('ordinary talk without the name never interrupts an answer',async()=>{
  const {agent,rt}=setup();
  agent.onContextEntry({text:'Nexus 十月目标',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus 十月目标'}]});rt().emit('asrEnded',{});
  await wait(15);rt().emit('sentenceStart',{tts_type:'external_rag',reply_id:'r1'});
  await wait(60);
  assert.equal(agent.feeding,false,'window closes once the grace period ends while answering');
  agent.onContextEntry({text:'刚才那个方案呢',startMs:Date.now(),endMs:Date.now()+200,final:true});
  assert.equal(agent.feeding,false);assert.equal(agent.speaking,true);
});

test('knowledge pack picks relevant paragraphs and stays within the limit',()=>{
  const long={id:'x',title:'公司战略',text:Array.from({length:60},(_,i)=>i===37?'第38段：海外市场的负责人是何晴，预算26万元。':'无关的段落内容'.repeat(8)).join('\n')};
  const snippets=selectSnippets([long],'海外市场负责人是谁');
  assert.match(snippets[0].content,/何晴/);
  const pack=buildRagPack({question:'海外市场负责人是谁',transcript:'甲：'.padEnd(3000,'话'),sources:[long,long,long],anticipated:[{question:'海外市场负责人是谁',answer:'何晴'}]});
  assert.ok(JSON.stringify(pack).length<=3900);
  assert.ok(pack.some(i=>i.title==='【会前准备的观点】'));
  assert.ok(pack.some(i=>i.title.startsWith('【公司本体】')),'ontology snippets are labeled by source');
  assert.ok(pack.some(i=>/本场没有读到关联文档/.test(i.content)),'says plainly when there are no meeting documents');
  const withDoc=buildRagPack({question:'交付',sources:[{origin:'feishu_meeting_document',title:'灯塔方案',text:'交付在周五'}],meetingDocuments:1});
  assert.ok(withDoc.some(i=>i.title==='【本场关联文档】灯塔方案'));
});

test('slow brain output parsing rejects malformed decisions',()=>{
  assert.deepEqual(parseSlowBrain('```json\n{"supplement":true,"speech":"好","board":{"title":"t","points":["a"]}}\n```').supplement,true);
  assert.equal(parseSlowBrain('{"supplement":true,"speech":""}').supplement,false);
  assert.throws(()=>parseSlowBrain('没有 JSON'));
});

test('a pause mid-question merges both parts and drops the half answer',async()=>{
  const {agent,rt,player,events}=setup({continuationGraceMs:150});
  agent.onContextEntry({text:'Nexus 十月目标',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{question_id:'q1'});rt().emit('asr',{results:[{text:'Nexus，十月目标是什么'}]});rt().emit('asrEnded',{});
  await wait(10);
  assert.equal(rt().rag.length,1,'a complete-looking question is answered at once');
  rt().emit('sentenceStart',{tts_type:'external_rag',reply_id:'r1',question_id:'q1'});rt().emit('audio',Buffer.alloc(480));
  await wait(10);
  rt().emit('asrInfo',{question_id:'q2'});
  assert.ok(events.find(e=>e.type==='answer.superseded'));assert.ok(player.aborts>=1,'half answer stops');
  rt().emit('sentenceStart',{tts_type:'external_rag',reply_id:'r1',question_id:'q1'});rt().emit('audio',Buffer.alloc(480));
  assert.equal(agent.speaking,false,'old reply stays silent');
  rt().emit('asr',{results:[{text:'和九月比有什么变化？'}]});rt().emit('asrEnded',{});
  await wait(10);
  const asked=events.filter(e=>e.type==='question.accepted').at(-1).payload.question;
  assert.match(asked,/十月目标是什么.*和九月比有什么变化/);
  assert.equal(rt().rag.length,2);
});

test('an obviously unfinished question waits before answering',async()=>{
  const {agent,rt,events}=setup({continuationGraceMs:120,incompleteWaitMs:120});
  agent.onContextEntry({text:'Nexus 帮我',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{question_id:'q1'});rt().emit('asr',{results:[{text:'Nexus，帮我把刚才的决定'}]});rt().emit('asrEnded',{});
  await wait(30);
  assert.equal(rt().rag.length,0,'does not answer half a sentence');
  assert.ok(events.find(e=>e.type==='question.waiting_continuation'));
  rt().emit('asrInfo',{question_id:'q2'});rt().emit('asr',{results:[{text:'整理成两条。'}]});rt().emit('asrEnded',{});
  await wait(10);
  assert.equal(rt().rag.length,1);
  assert.match(events.filter(e=>e.type==='question.accepted').at(-1).payload.question,/刚才的决定.*整理成两条/);
  await wait(200);assert.equal(rt().rag.length,1,'answered exactly once');
});

test('unfinished question with no continuation is still answered after the grace period',async()=>{
  const {agent,rt}=setup({continuationGraceMs:80,incompleteWaitMs:80});
  agent.onContextEntry({text:'Nexus 还有',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus，白鹭方案的风险还有'}]});rt().emit('asrEnded',{});
  await wait(30);assert.equal(rt().rag.length,0);
  await wait(100);assert.equal(rt().rag.length,1);
});

test('speaking over the acknowledgement stops it and the question is still captured',async()=>{
  const {agent,rt,player}=setup({continuationGraceMs:40});
  agent.onContextEntry({text:'Nexus',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{question_id:'q1'});rt().emit('asr',{results:[{text:'Nexus。'}]});rt().emit('asrEnded',{});
  await wait(60);
  rt().emit('sentenceStart',{tts_type:'default',reply_id:'r1',question_id:'q1'});rt().emit('audio',Buffer.alloc(480));
  assert.equal(agent.feeding,true,'still listening during the acknowledgement');
  rt().emit('asrInfo',{question_id:'q2'});
  assert.ok(player.aborts>=1);
  rt().emit('asr',{results:[{text:'预算是多少？'}]});rt().emit('asrEnded',{});
  await wait(10);
  assert.equal(rt().rag.length,1);
});

test('question text drops the misheard name before retrieval',()=>{
  const {agent}=setup();
  assert.equal(agent.stripWake('Access 白路方案谁负责？'),'白路方案谁负责？');
  assert.equal(agent.stripWake('奈克瑟斯，帮我看看'),'帮我看看');
  assert.equal(agent.looksIncomplete('帮我把刚才的决定'),true);
  assert.equal(agent.looksIncomplete('帮我把刚才的决定整理成两条'),false);
  assert.equal(agent.looksIncomplete('十月目标是什么'),false);
  assert.equal(agent.looksIncomplete('那你觉得'),true);
  assert.equal(agent.looksIncomplete('你怎么看'),false);
});

test('calling the name while Nexus speaks interrupts and opens a new question',async()=>{
  const {agent,rt,player,events}=setup();
  agent.onContextEntry({text:'Nexus 十月目标',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{question_id:'q1'});rt().emit('asr',{results:[{text:'Nexus 十月目标'}]});rt().emit('asrEnded',{});
  await wait(60);rt().emit('sentenceStart',{tts_type:'external_rag',reply_id:'r1',question_id:'q1'});rt().emit('audio',Buffer.alloc(480));
  await wait(10);assert.equal(agent.feeding,false);
  agent.onContextEntry({text:'Nexus 白鹭谁负责',startMs:Date.now(),endMs:Date.now()+300,final:false});
  assert.ok(events.find(e=>e.type==='answer.superseded'&&e.payload.reason==='interrupted_by_name'));
  assert.ok(player.aborts>=1);await wait(5);assert.equal(agent.feeding,true);
});

test('a misheard short name fragment counts as a bare wake',async()=>{
  const {agent,rt,events}=setup();
  agent.onContextEntry({text:'Nexus',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Ex.'}]});rt().emit('asrEnded',{});
  await wait(60);
  assert.equal(events.find(e=>e.type==='question.accepted').payload.kind,'wake');
  assert.equal(rt().rag.length,0);
});

test('talking about Nexus does not wake it; calling it does',()=>{
  const {agent}=setup();
  assert.equal(agent.addressed('比如说 Nexus 然后他接着再说他的问题'),false);
  assert.equal(agent.addressed('我们把 Nexus 加到了会议成员里'),false);
  assert.equal(agent.addressed('Nexus，白鹭方案谁负责'),true);
  assert.equal(agent.addressed('嗯，Nexus 你看一下'),true);
  assert.equal(agent.addressed('这个方案你怎么看，Nexus？'),true);
  assert.equal(agent.addressed('那 Nexus'),true);
  // Real false wakes from 2026-10-18: descriptions, including their streaming partials.
  assert.equal(agent.addressed('我把 Nexus 拉进来，然后会中问他几个问题'),false);
  assert.equal(agent.addressed('我把 Nexus',{final:false}),false);
  assert.equal(agent.addressed('我发现一个问题，就是现在我在一句话中说到了 Nexus',{final:false}),false);
  assert.equal(agent.addressed('我们就叫它 Nexus'),false);
  // Real calls from the same evening still wake.
  assert.equal(agent.addressed('Hello Nexus，你知道赵文博是谁吗？'),true);
  assert.equal(agent.addressed('高启舟10月份的 Mission 是什么？Nexus。'),true);
  assert.equal(agent.addressed('高启舟10月份的 Mission 是什么？Nexus',{final:false}),false);
  assert.equal(agent.addressed('我想问一下 Nexus，TokenHub 现在什么情况'),true);
  assert.equal(agent.addressed('Nexus',{final:false}),true);
});
test('the four ways of calling Nexus keep working',()=>{
  const {agent}=setup();
  // 1. name first, then the question (also while the sentence is still streaming)
  for(const t of ['Nexus，白鹭方案谁负责','Nexus 公司的 TokenHub 现在是什么情况','嗯，Nexus 你看一下','那个 Nexus，帮我总结一下','你好 Nexus，十月目标是什么','请问 Nexus，谁负责'])assert.equal(agent.addressed(t,{final:false}),true,t);
  // 2. name last, judged once the sentence is finished
  for(const t of ['这个方案你怎么看，Nexus？','高启舟10月份的 Mission 是什么？Nexus。','你看一下这个方案，Nexus','帮我把排期画出来 Nexus','说一下你的意见，Nexus你'])assert.equal(agent.addressed(t),true,t);
  // 3. the bare name on its own
  for(const t of ['Nexus','Nexus。','嗯 Nexus','Hello Nexus'])assert.equal(agent.addressed(t,{final:false}),true,t);
  // 4. not a call: describing Nexus
  for(const t of ['我们就叫它 Nexus','这个功能是给 Nexus 的','刚才说到了 Nexus','我把 Nexus 拉进来了','比如说 Nexus 会自己进会'])assert.equal(agent.addressed(t),false,t);
});

test('a long monologue stops merging after two continuations',async()=>{
  const {agent,rt,events}=setup({continuationGraceMs:100});
  agent.onContextEntry({text:'Nexus 帮我看看',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);
  for(const part of ['Nexus，第一段','第二段','第三段','第四段']){
    rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:part}]});rt().emit('asrEnded',{});await wait(20);
  }
  const asked=events.filter(e=>e.type==='question.accepted').map(e=>e.payload.question);
  assert.ok(asked.some(q=>/第一段.*第二段.*第三段/.test(q)));
  assert.ok(!asked.some(q=>/第四段/.test(q)&&/第一段/.test(q)),'fourth part is not merged');
});

test('answer audio is held during the grace period and dropped if the question continues',async()=>{
  const {agent,rt,player}=setup({continuationGraceMs:150});
  agent.onContextEntry({text:'Nexus 十月目标',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(5);rt().emit('asrInfo',{question_id:'q1'});rt().emit('asr',{results:[{text:'Nexus，十月目标是什么'}]});rt().emit('asrEnded',{});
  await wait(10);
  rt().emit('sentenceStart',{tts_type:'external_rag',reply_id:'r1',question_id:'q1'});rt().emit('audio',Buffer.alloc(480));
  await wait(20);assert.equal(player.writes,0,'nothing played yet');
  rt().emit('asrInfo',{question_id:'q2'});
  await wait(200);assert.equal(player.writes,0,'held answer dropped, never chopped');
});

test('calendar events map to joinable meetings',async()=>{
  const {meetingFromEvent}=await import('../tools/nexus-autojoin.mjs');
  const m=meetingFromEvent({summary:'灯塔项目',event_id:'e1',vchat:{meeting_url:'https://vc.feishu.cn/j/100000001'},start_time:{datetime:'2026-10-17T17:00:00+08:00'},end_time:{datetime:'2026-10-17T17:30:00+08:00'},self_rsvp_status:'needs_action'});
  assert.equal(m.no,'100000001');assert.equal(m.title,'灯塔项目');assert.ok(m.end>m.start);
  assert.equal(meetingFromEvent({vchat:{meeting_url:''},start_time:{datetime:'2026-10-17T17:00:00+08:00'},end_time:{datetime:'2026-10-17T17:30:00+08:00'}}),null,'no video link');
  assert.equal(meetingFromEvent({vchat:{meeting_url:'https://vc.feishu.cn/j/100000001'},start_time:{datetime:'2026-10-17T17:00:00+08:00'},end_time:{datetime:'2026-10-17T17:30:00+08:00'},self_rsvp_status:'decline'}),null,'declined');
});

test('meeting links in messages to Nexus become join requests',async()=>{
  const {meetingsFromMessages}=await import('../tools/nexus-autojoin.mjs');
  const now=Date.now();
  const data={messages:[
    {message_id:'om_1',create_time:String(Math.floor(now/1000)),sender:{id:'ou_00000000000000000000000000000002',sender_type:'user'},body:{content:'{"text":"来开会 https://vc.feishu.cn/j/100000002"}'}},
    {message_id:'om_2',create_time:String(Math.floor(now/1000)),sender:{id:'ou_00000000000000000000000000000001',sender_type:'user'},body:{content:'https://vc.feishu.cn/j/111222333'}},
    {message_id:'om_3',create_time:String(Math.floor(now/1000)),sender:{id:'cli_x',sender_type:'bot'},body:{content:'https://vc.feishu.cn/j/222333444'}},
    {message_id:'om_4',create_time:String(Math.floor((now-3600_000)/1000)),sender:{id:'ou_a',sender_type:'user'},body:{content:'https://vc.feishu.cn/j/333444555'}},
    {message_id:'om_5',create_time:String(Math.floor(now/1000)),sender:{id:'ou_b',sender_type:'user'},body:{content:'会议 ID：100 000 001'}}
  ]};
  const got=meetingsFromMessages(data,{since:now-60_000}).map(m=>m.no);
  assert.deepEqual(got.sort(),['100000001','100000002'],'own, bot and old messages are ignored');
});

test('search-style messages (minute timestamps, app senders) are parsed',async()=>{
  const {meetingsFromMessages}=await import('../tools/nexus-autojoin.mjs');
  // lark-cli prints search times in the local zone shared with the watcher (Beijing on the Mac, UTC in the cloud).
  const wall=ms=>{const d=new Date(ms),p=n=>String(n).padStart(2,'0');return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;};
  const data={messages:[
    {message_id:'om_a',create_time:wall(Date.now()),content:'https://vc.feishu.cn/j/100000002',sender:{id:'ou_00000000000000000000000000000002',id_type:'open_id'}},
    {message_id:'om_b',create_time:wall(Date.now()),content:'https://vc.feishu.cn/j/123456789',sender:{id:'cli_0000000000000003',id_type:'app_id'}},
    {message_id:'om_c',create_time:wall(Date.now()-3600_000),content:'https://vc.feishu.cn/j/987654321',sender:{id:'ou_00000000000000000000000000000002',id_type:'open_id'}}
  ]};
  assert.deepEqual(meetingsFromMessages(data,{since:Date.now()-120_000}).map(m=>m.no),['100000002']);
});

test('an in-meeting invite card yields the meeting number',async()=>{
  const {meetingFromCard}=await import('../tools/nexus-autojoin.mjs');
  const raw={items:[{msg_type:'video_chat',body:{content:'{"topic":"测试会议 CoAgent","meet_number":"100000002","start_time":"1792244683000","end_time":null}'},sender:{id:'ou_00000000000000000000000000000002',sender_type:'user'}}]};
  assert.deepEqual(meetingFromCard(raw),{no:'100000002',topic:'测试会议 CoAgent',senderType:'user',senderId:'ou_00000000000000000000000000000002'});
  assert.equal(meetingFromCard({items:[{body:{content:'{}'}}]}),null);
});

test('a ringing call is a meeting listed as active that Nexus is not in, except one it just left',async()=>{
  const {ringingMeetings}=await import('../tools/nexus-autojoin.mjs');const now=1_000_000;
  assert.deepEqual(ringingMeetings([{no:'100000012',id:'1'}],{now}).map(m=>m.no),['100000012']);
  assert.deepEqual(ringingMeetings([{no:'100000012',id:'1'}],{current:{no:'100000012',id:'1'},now}),[],'already in it');
  assert.deepEqual(ringingMeetings([{no:'100000012',id:'1'}],{recentlyLeft:new Map([['100000012',now-5000]]),now}),[],'just left or removed');
  assert.deepEqual(ringingMeetings([{no:'100000012',id:'1'}],{recentlyLeft:new Map([['100000012',now-60000]]),now}).length,1,'called again later');
});

test('push to talk: the name never wakes Nexus, the held button does, release answers without a grace wait',async()=>{
  const {agent,rt,events,player}=setup({wakeMode:'ptt',pttTailMs:30,pttEndWaitMs:200});
  agent.onContextEntry({text:'Nexus，十月目标是什么？',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(10);assert.equal(agent.feeding,false,'voice wake is off');
  const t0=Date.now();agent.pushAudio(voiced(),t0-300);
  assert.equal(agent.pttDown(),true);await wait(10);
  assert.equal(agent.feeding,true);assert.ok(rt().audio.length>0,'speech just before the press is replayed');
  rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'十月目标是什么',is_interim:false}]});rt().emit('asrEnded',{});
  await wait(20);assert.equal(rt().rag.length,0,'a pause while the button is held does not end the question');
  rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'谁负责',is_interim:false}]});rt().emit('asrEnded',{});
  agent.pttUp();
  agent.pushAudio(voiced(),Date.now()+100);
  const before=rt().audio.length;await wait(5);
  assert.ok(rt().audio.slice(before).every(b=>b.every(x=>x===0))||rt().audio.length===before,'after release + tail only silence is fed');
  await wait(60);
  const accepted=events.find(e=>e.type==='question.accepted');
  assert.ok(accepted,'answer starts right after release');assert.match(accepted.payload.question,/十月目标是什么.*谁负责/);
  assert.equal(agent.feeding,false,'window closes at release');
  rt().reply('external_rag','十月目标是完成 M2 试点，林知远负责。','r1');await wait(30);
  assert.ok(events.find(e=>e.type==='answer.generated'));
  assert.equal(agent.feeding,false,'no follow-up window in push-to-talk');
  assert.ok(player.writes>=0);
});

test('push to talk: pressing while Nexus speaks interrupts it; an empty press closes quietly',async()=>{
  const {agent,rt,events}=setup({wakeMode:'ptt',pttTailMs:20,pttEndWaitMs:60});
  agent.pttDown();rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'十月目标',is_interim:false}]});rt().emit('asrEnded',{});agent.pttUp();
  await wait(50);rt().emit('sentenceStart',{tts_type:'external_rag',text:'十月目标是',reply_id:'r1'});rt().emit('audio',Buffer.alloc(480));await wait(5);
  assert.equal(agent.speaking,true);
  agent.pttDown();await wait(5);
  assert.ok(events.find(e=>e.type==='answer.superseded'&&e.payload.reason==='interrupted_by_ptt'));
  agent.pttUp();await wait(120);
  assert.equal(agent.feeding,false);assert.ok(events.find(e=>e.type==='window.closed'&&e.payload.reason==='ptt_no_speech'));
});

test('wake mode switches at runtime; voice mode keeps the existing name wake',async()=>{
  const {agent}=setup({wakeMode:'ptt'});
  assert.equal(agent.pttDown()&&agent.pttUp(),true);
  agent.setWakeMode('voice');assert.equal(agent.pttDown(),false,'button ignored in voice mode');
  agent.onContextEntry({text:'Nexus，十月目标是什么？',startMs:Date.now()-300,endMs:Date.now(),final:true});
  await wait(10);assert.equal(agent.feeding,true);
});

test('slow-brain detail goes to the meeting chat outbox once, speech stays short',async()=>{
  const {MeetingBoard}=await import('../feishu-client/board.mjs');
  const r=parseSlowBrain('{"supplement":true,"speech":"先做 A。","chat":"1. 第一步\\n2. 第二步","board":{"title":"t","points":["a"]}}');
  assert.equal(r.chat,'1. 第一步\n2. 第二步');
  assert.equal(parseSlowBrain('{"supplement":false,"speech":""}').chat,'');
  const board=new MeetingBoard(),id=board.postChat(r.chat,'怎么推进');
  const snap=board.snapshot();assert.equal(snap.chat.id,id);assert.match(snap.chat.text,/^关于「怎么推进」：\n1\. 第一步/);
  board.set({title:'x'});board.idle();assert.equal(board.snapshot().chat.id,id,'canvas updates never drop or resend the outbox');
  const chats=[];const {agent,rt}=setup({slowBrain:async()=>({supplement:false,speech:'',chat:'1. 明细',board:null,metrics:{}}),onChat:c=>chats.push(c)});
  agent.onContextEntry({text:'Nexus，怎么推进？',startMs:Date.now()-300,endMs:Date.now(),final:true});await wait(10);
  rt().emit('asrInfo',{});rt().emit('asr',{results:[{text:'Nexus，怎么推进？',is_interim:false}]});rt().emit('asrEnded',{});
  await wait(120);assert.equal(chats.length,1);assert.equal(chats[0].text,'1. 明细');
});

test('without any ontology snippet the fast mouth is told not to state company numbers, names or dates',()=>{
  const none=buildRagPack({question:'本体有什么进展',sources:[{id:'m',origin:'feishu_meeting_context',title:'本场会议上下文',text:'主题：测试'}]});
  const guard=none.find(i=>i.title.includes('没有公司本体资料'));
  assert.ok(guard,'guard present');assert.match(guard.content,/不要说任何公司的数字/);assert.match(guard.content,/我这里没查到/);
  const withOntology=buildRagPack({question:'十月目标',sources:[{id:'o',origin:'world_context',title:'十月目标',text:'十月公司目标：完成 M2 试点。'}]});
  assert.equal(withOntology.some(i=>i.title.includes('没有公司本体资料')),false,'no guard when the ontology answered');
  assert.match(withOntology.at(-1).content,/100字以内/);
});
