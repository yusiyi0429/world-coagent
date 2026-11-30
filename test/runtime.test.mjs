import test from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket} from 'ws';
import {MeetingRuntime} from '../server/runtime.mjs';
import {createApp} from '../server/main.mjs';

const post=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<100;i++){const result=await fn();if(result)return result;await pause(10);}throw Error('Condition not met');}
async function connect(url){const ws=new WebSocket(url);ws.on('error',()=>{});await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});return ws;}
async function setup(t,{synthesize,acknowledge=false}={}){
  const requests=[];const runtime=new MeetingRuntime({env:{PUBLIC_API_BASE_URL:'https://example.test/meeting-coagent-demo',RECALL_API_KEY:'not-a-real-key',VOLC_SPEECH_API_KEY:'not-a-real-key'},transport:async(url,options)=>{
    requests.push({url,body:options.body&&JSON.parse(options.body)});return new Response(JSON.stringify(url.endsWith('leave_call/')?{}:{id:'10000000-0000-4000-8000-000000000003'}));
  }});
  runtime.answerer=async({entries})=>({text:'根据刚才的讨论，先做只读演示。',sourceIds:entries.filter(e=>e.payload.final).map(e=>e.id)});
  runtime.speech={ready:true,synthesize:synthesize|| (async(text,{onAudio})=>{await onAudio(Buffer.alloc(320));return {audioBytes:320};}),
    openAsr:({onResult})=>({done:Promise.resolve(),push:pcm=>{if(pcm.length)onResult({utterances:[{text:'把交付改为周五',start_time:0,end_time:pcm.length/32,definite:true}]},true);},close(){}})};
  const adapters=runtime.adapters.bind(runtime);runtime.adapters=id=>({...adapters(id),...(acknowledge?{}:{acknowledger:null})});
  const app=createApp({runtime});await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port,wsBase=base.replace('http:','ws:');
  t.after(async()=>{runtime.close();await new Promise(resolve=>app.server.close(resolve));app.store.close();});
  const meeting=await(await fetch(base+'/api/meetings',post({title:'test',meetingUrl:'https://meet.google.com/abc-defg-hij'}))).json();
  assert.equal((await fetch(base+'/api/meetings/'+meeting.id+'/join',post({}))).status,200);
  const item=runtime.connections.get(meeting.id);
  return {...app,base,wsBase,meeting,item,requests};
}

test('one authenticated participant stream reaches model and an authenticated player returns bounded playback acknowledgement',async t=>{
  const {base,wsBase,meeting,item,requests}=await setup(t);
  assert.equal(requests.length,1);assert.equal(requests[0].body.recording_config.audio_separate_raw.constructor,Object);
  assert.match(requests[0].body.output_media.camera.config.url,/#session=/);
  const input=await connect(wsBase+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
  const player=await connect(wsBase+'/ws/player/'+meeting.id+'/');let samples=0,ready=false;
  player.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='ready')ready=true;if(m.type==='audio')samples+=Buffer.from(m.pcm,'base64').length/2;if(m.type==='end')player.send(JSON.stringify({type:'played',answerId:m.answerId,samples}));});
  player.send(JSON.stringify({type:'auth',token:item.playerToken}));await until(()=>ready);
  input.send(JSON.stringify({event:'audio_separate_raw.data',data:{bot:{id:item.botId},data:{buffer:Buffer.alloc(6400).toString('base64'),timestamp:{absolute:new Date().toISOString()},participant:{id:1,name:'测试人'}}}}));
  await until(()=>item.session.latestTranscript().length);
  const response=await fetch(base+'/api/meetings/'+meeting.id+'/send',post({requestId:'first',text:'如何调整试用？'}));assert.equal(response.status,200);
  await until(()=>item.session.current?.status==='completed');
  const event=item.session.events().at(-1);assert.equal(event.payload.receipt.kind,'player_ack');assert.equal(event.payload.receipt.listenerAudibility,'not_verified');assert.equal(samples,160);
  assert.equal((await fetch(base+'/api/meetings/'+meeting.id+'/leave',post({}))).status,200);
});

test('unauthenticated socket cannot consume audio or inject transcript; bot identity must match',async t=>{
  const {wsBase,meeting,item}=await setup(t);
  await assert.rejects(connect(wsBase+'/ws/recall/'+meeting.id+'/?token=invalid'));
  const player=await connect(wsBase+'/ws/player/'+meeting.id+'/');let messages=0;player.on('message',()=>messages++);
  const closed=new Promise(resolve=>player.once('close',resolve));player.send(JSON.stringify({type:'auth',token:'wrong'}));await closed;assert.equal(messages,0);
  const input=await connect(wsBase+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
  input.send(JSON.stringify({event:'audio_separate_raw.data',data:{bot:{id:'another-bot'},data:{participant:{id:1},buffer:Buffer.alloc(640).toString('base64'),timestamp:{absolute:new Date().toISOString()}}}}));
  await pause(30);assert.equal(item.session.latestTranscript().length,0);
});

test('new unrelated context is validated and can keep the proposed answer; a critical correction stops it',async t=>{
  const {base,wsBase,meeting,item}=await setup(t);
  const input=await connect(wsBase+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
  const player=await connect(wsBase+'/ws/player/'+meeting.id+'/');player.send(JSON.stringify({type:'auth',token:item.playerToken}));await until(()=>item.player);
  item.session.validateAnswer=async()=>true;
  item.session.answerer=async()=>{item.session.transcript({participantId:'2',text:'还有一个不相关议题',startMs:Date.now(),endMs:Date.now()+1});return {text:'先做只读演示',sourceIds:[]};};
  const response=await fetch(base+'/api/meetings/'+meeting.id+'/send',post({requestId:'r1',text:'如何调整？'}));assert.equal(response.status,200);
  await until(()=>item.session.current?.status==='playing');
  item.session.validateAnswer=async()=>false;
  item.session.transcript({participantId:'2',text:'更正，只读演示也取消',startMs:Date.now(),endMs:Date.now()+1});
  await until(()=>item.session.current?.status==='stopped');assert.equal(item.session.events().at(-1).payload.reason,'critical_context_changed');
  input.close();
});

test('saved bot identity survives service recovery and prevents a second join',async t=>{
  const {item,runtime,meeting}=await setup(t);runtime.connections.clear();runtime.recover(item.session);
  assert.equal(runtime.state(meeting.id).canJoin,false);assert.equal(runtime.state(meeting.id).canLeave,true);
  await assert.rejects(runtime.join(item.session),/已有机器人/);
});

test('reset keeps the bot and input socket, drops late ASR callbacks, and records fresh speech',async t=>{
  const {runtime,item,wsBase,base,meeting,requests}=await setup(t);const channels=[];runtime.world={ready:true};
  runtime.speech.openAsr=({onResult})=>{const channel={onResult,closed:false,push(){},close(){this.closed=true;}};channels.push(channel);return channel;};
  const input=await connect(wsBase+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
  const audio=at=>input.send(JSON.stringify({event:'audio_separate_raw.data',data:{bot:{id:item.botId},data:{buffer:Buffer.alloc(6400).toString('base64'),timestamp:{absolute:new Date(at).toISOString()},participant:{id:1,name:'甲'}}}}));
  audio(Date.now());await until(()=>channels.length===1);
  channels[0].onResult({utterances:[{text:'旧讨论',start_time:0,end_time:100,definite:true}]},true);
  const contextId=item.session.context.id,botId=item.botId,inputSocket=item.input;
  assert.equal(runtime.state(meeting.id).companyAccessEnabled,true);
  await pause(5);
  const reset=await fetch(base+'/api/meetings/'+meeting.id+'/context-reset',post({contextId}));assert.equal(reset.status,200);
  assert.equal(channels[0].closed,true);assert.equal(item.input,inputSocket);assert.equal(item.inputConnected,true);
  assert.equal(runtime.state(meeting.id).companyAccessEnabled,true);assert.equal(item.botId,botId);assert.equal(requests.length,1);
  channels[0].onResult({utterances:[{text:'旧识别晚到',start_time:0,end_time:100,definite:true}]},true);
  assert.equal(item.session.latestTranscript().length,0);
  audio(Date.now()+1);await until(()=>channels.length===2);
  channels[1].onResult({utterances:[{text:'新讨论',start_time:0,end_time:100,definite:true}]},true);
  assert.deepEqual(item.session.latestTranscript().map(e=>e.payload.text),['新讨论']);
  const socket=item.input;item.session.append('answer.generated',{answerId:'old',text:'新轮开始前的回答',sourceIds:[]});
  await runtime.leave(meeting.id);await runtime.join(item.session);
  assert.notEqual(item.session.context.id,contextId);assert.equal(item.session.latestTranscript().length,0);
  assert.equal(item.session.snapshot().events.some(e=>e.type==='answer.generated'),false);assert.notEqual(runtime.connections.get(meeting.id).input,socket);
});

test('separate local records cannot create duplicate bots for the same Google Meet URL',async t=>{
  const {base,meeting,requests}=await setup(t);
  const another=await(await fetch(base+'/api/meetings',post({title:'另一次记录',meetingUrl:meeting.meetingUrl}))).json();
  const result=await fetch(base+'/api/meetings/'+another.id+'/join',post({}));
  assert.equal(result.status,400);assert.equal(requests.length,1);
});

test('company access is bound to the approved meeting audience and pauses on participant changes',async t=>{
  const {runtime,meeting,item,wsBase}=await setup(t);
  runtime.world={ready:true};
  const input=await connect(wsBase+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
  const participant=(event,id,name)=>input.send(JSON.stringify({event,data:{bot:{id:item.botId},data:{participant:{id,name}}}}));
  participant('participant_events.join',1,'甲');await until(()=>item.participants.size===1);
  assert.equal(runtime.state(meeting.id).companyAccessEnabled,true);
  item.companyUsed=true;
  runtime.approveCompany(item.session,true);assert.equal(runtime.state(meeting.id).companyAccessEnabled,true);
  participant('participant_events.join',2,'乙');await until(()=>item.participants.size===2);
  assert.equal(runtime.state(meeting.id).companyAccessEnabled,false);
  runtime.approveCompany(item.session,true);participant('participant_events.leave',2,'乙');await until(()=>item.participants.size===1);
  assert.equal(runtime.state(meeting.id).companyAccessEnabled,false);
});

test('all saved Google Meet links default on; manual off does not carry into a new meeting',async t=>{
  const {runtime,meeting,item,base}=await setup(t);runtime.world={ready:true};
  assert.equal(runtime.state(meeting.id).companyAccessRequested,true);
  assert.equal(runtime.state(meeting.id).companyAccessUnavailableReason,null);
  runtime.approveCompany(item.session,false);
  const other=await(await fetch(base+'/api/meetings',post({title:'new link',meetingUrl:'https://meet.google.com/xyz-abcd-efg'}))).json();
  assert.equal(runtime.state(other.id).companyAccessRequested,true);
  const repeated=await(await fetch(base+'/api/meetings',post({title:'new record',meetingUrl:meeting.meetingUrl}))).json();
  assert.equal(runtime.state(repeated.id).companyAccessRequested,true);
  const empty=await(await fetch(base+'/api/meetings',post({title:'no link yet'}))).json();
  assert.equal(runtime.state(empty.id).companyAccessAvailable,false);
  assert.match(runtime.state(empty.id).companyAccessUnavailableReason,/填写/);
  assert.throws(()=>runtime.approveCompany(runtime.sessionFor(empty.id),true),/尚不可用/);
  runtime.connections.clear();runtime.recover(runtime.sessionFor(other.id));
  runtime.recover(item.session);assert.equal(runtime.state(meeting.id).companyAccessRequested,false);
});

test('default company preference is on before connection; manual off persists across reconnects',async t=>{
  const {runtime,meeting,item,wsBase}=await setup(t);runtime.world={ready:true};
  assert.equal(runtime.state(meeting.id).companyAccessRequested,true);
  runtime.approveCompany(item.session,false);assert.equal(runtime.state(meeting.id).companyAccessRequested,false);
  const input=await connect(wsBase+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
  input.send(JSON.stringify({event:'participant_events.join',data:{bot:{id:item.botId},data:{participant:{id:1,name:'甲'}}}}));await until(()=>item.participants.size);
  assert.equal(runtime.state(meeting.id).companyAccessEnabled,false);
  await runtime.leave(meeting.id);assert.equal(runtime.state(meeting.id).companyAccessRequested,false);
  await runtime.join(item.session);assert.equal(runtime.state(meeting.id).companyAccessRequested,false);
  await runtime.leave(meeting.id);runtime.approveCompany(item.session,true);
  assert.equal(runtime.state(meeting.id).companyAccessRequested,true);assert.equal(runtime.state(meeting.id).companyAccessEnabled,false);
});

test('authenticated player receives receipt then final answer as separate nonoverlapping playbacks',async t=>{
  const {base,wsBase,meeting,item}=await setup(t,{acknowledge:true});
  const input=await connect(wsBase+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
  const player=await connect(wsBase+'/ws/player/'+meeting.id+'/');let samples=0,active=null,order=[];
  player.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='start'){assert.equal(active,null);active=m.answerId;samples=0;order.push(m.answerId);}if(m.type==='audio')samples+=Buffer.from(m.pcm,'base64').length/2;if(m.type==='end'){player.send(JSON.stringify({type:'played',answerId:m.answerId,samples}));active=null;}});
  player.send(JSON.stringify({type:'auth',token:item.playerToken}));await until(()=>item.player);
  const result=await fetch(base+'/api/meetings/'+meeting.id+'/send',post({requestId:'ack-flow',text:'怎么做？'}));assert.equal(result.status,200);
  await until(()=>item.session.current?.status==='completed');assert.equal(order.length,2);assert.equal(order[0],order[1]+'-ack');
  assert.equal(item.session.events().filter(e=>e.type==='answer.acknowledged').length,1);
});

test('camera page receives validated answer cards and clears them on stop and context reset',async t=>{
  const {base,wsBase,meeting,item}=await setup(t);const boards=[];
  const input=await connect(wsBase+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
  const player=await connect(wsBase+'/ws/player/'+meeting.id+'/');
  player.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='board')boards.push(m);});
  player.send(JSON.stringify({type:'auth',token:item.playerToken}));await until(()=>item.player);
  const sent=await fetch(base+'/api/meetings/'+meeting.id+'/send',post({requestId:'board',text:'先做什么？'}));assert.equal(sent.status,200);
  await until(()=>boards.some(b=>b.phase==='speaking'));assert.equal(boards.find(b=>b.phase==='speaking').text,'根据刚才的讨论，先做只读演示。');
  await fetch(base+'/api/meetings/'+meeting.id+'/stop',post({}));await until(()=>boards.at(-1)?.phase==='stopped');assert.equal(boards.at(-1).text,'');
  await fetch(base+'/api/meetings/'+meeting.id+'/context-reset',post({}));await until(()=>boards.at(-1)?.label.includes('已清空'));assert.equal(boards.at(-1).text,'');input.close();
});

test('only constant receipts reuse audio; company answers still synthesize separately and Stop cancels cached audio',async t=>{
  const calls=[];
  const {runtime,item,wsBase,meeting}=await setup(t,{synthesize:async(text,{onAudio})=>{calls.push(text);onAudio(Buffer.alloc(320));return {audioBytes:320};}});
  await until(()=>runtime.receiptAudio.has('收到，我先查一下资料。'));
  const player=await connect(wsBase+'/ws/player/'+meeting.id+'/');let samples=0,autoAck=true,stops=0,started=false;
  player.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='start'){samples=0;started=true;}if(m.type==='audio')samples+=Buffer.from(m.pcm,'base64').length/2;
    if(m.type==='end'&&autoAck)player.send(JSON.stringify({type:'played',answerId:m.answerId,samples}));if(m.type==='stop')stops++;});
  player.send(JSON.stringify({type:'auth',token:item.playerToken}));await until(()=>item.player);
  const signal=new AbortController().signal;
  const receipt=await runtime.play(meeting.id,{answerId:'cached',text:'收到，我先查一下资料。',signal,cacheReceipt:true});assert.equal(receipt.synthesis.cacheHit,true);
  assert.equal(calls.length,1);
  await runtime.play(meeting.id,{answerId:'answer',text:'公司资料只能引用当前版本。',signal,cacheReceipt:true});
  assert.equal(calls.length,2);assert.equal(runtime.receiptAudio.has('公司资料只能引用当前版本。'),false);
  autoAck=false;started=false;const controller=new AbortController(),pending=runtime.play(meeting.id,{answerId:'stop-cache',text:'收到，我先查一下资料。',signal:controller.signal,cacheReceipt:true});
  const rejected=assert.rejects(pending,/已停止/);await until(()=>started);controller.abort();await rejected;await until(()=>stops>0);
});
