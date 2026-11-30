// Real provider smoke test with an in-memory meeting and a simulated Recall transport/player.
// No real bot joins. No production meeting records or ontology objects are written.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {MeetingRuntime} from '../server/runtime.mjs';
import {createApp} from '../server/main.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,timeout=45000)=>{const deadline=Date.now()+timeout;while(Date.now()<deadline){if(fn())return;await sleep(50);}throw Error('WAIT_TIMEOUT');};
const report={at:new Date().toISOString(),scope:'Real deployed ASR, GPT 6.1, ontology GET and TTS; simulated Recall transport and player acknowledgements; in-memory records',realMeetingJoined:false,tests:[]};
const botId=randomUUID(),runtime=new MeetingRuntime({transport:async(url,options)=>url.includes('.recall.ai/')?new Response(JSON.stringify(options.method==='GET'?{id:botId,status_changes:[{code:'done'}]}:{id:botId})):fetch(url,options)});
const app=createApp({runtime});let input,player;
try{
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+app.server.address().port;
 const post=async(path,body={})=>{const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});assert.equal(response.status<300,true,'CONTROLLER_HTTP_'+response.status);return response.json();};
 const meeting=await post('/api/meetings',{title:'独立版本联调',meetingUrl:'https://meet.google.com/abc-defg-hij'}),path='/api/meetings/'+meeting.id;
 await post(path+'/join');const item=runtime.connections.get(meeting.id),session=item.session;const captured=[];
 const original=session.answerer;session.answerer=async options=>{captured.push({question:options.question,entries:options.entries.map(e=>e.payload.text),history:options.history.length});return original(options);};
 const socket=async url=>{const ws=new WebSocket(url);ws.on('error',()=>{});await new Promise((r,j)=>{ws.once('open',r);ws.once('error',j);});return ws;};
 input=await socket(base.replace('http:','ws:')+'/ws/recall/'+meeting.id+'/?token='+item.inputToken);
 player=await socket(base.replace('http:','ws:')+'/ws/player/'+meeting.id+'/');
 const audio=new Map(),boards=[];let active,samples=0;
 player.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='board')boards.push(m);if(m.type==='start'){active=m.answerId;samples=0;audio.set(active,{chunks:[],startedAt:Date.now(),firstAudioAt:null});}
  if(m.type==='audio'){const entry=audio.get(m.answerId),pcm=Buffer.from(m.pcm,'base64');samples+=pcm.length/2;entry.firstAudioAt??=Date.now();entry.chunks.push(pcm);}
  if(m.type==='end')player.send(JSON.stringify({type:'played',answerId:m.answerId,samples}));});
 player.send(JSON.stringify({type:'auth',token:item.playerToken}));await until(()=>item.player);
 input.send(JSON.stringify({event:'participant_events.join',data:{bot:{id:botId},data:{participant:{id:1,name:'联调发言人'}}}}));await until(()=>item.participants.size===1);
 assert.equal(runtime.state(meeting.id).companyAccessEnabled,true);report.model=process.env.MEETING_MODEL;report.effort=process.env.MEETING_REASONING_EFFORT||'medium';report.tests.push({name:'controller-and-authenticated-media',ok:true,ontologyDefault:true});
 const phrase='接口改为周五交付。周四只做只读演示，周五接口交付后再做完整试用。',chunks=[];
 const seed=await runtime.speech.synthesize(phrase,{signal:AbortSignal.timeout(20000),onAudio:pcm=>chunks.push(pcm)});
 const pcm=Buffer.concat(chunks),speechStart=Date.now();
 for(let offset=0;offset<pcm.length;offset+=6400){input.send(JSON.stringify({event:'audio_separate_raw.data',data:{bot:{id:botId},data:{participant:{id:1,name:'联调发言人'},buffer:pcm.subarray(offset,offset+6400).toString('base64'),timestamp:{absolute:new Date(speechStart+offset/32).toISOString()}}}}));await sleep(200);}
 await until(()=>session.latestTranscript().some(e=>e.payload.final&&e.payload.text.includes('完整试用')),45000);
 const transcript=session.latestTranscript().filter(e=>e.payload.final).map(e=>e.payload.text).join('');assert.match(transcript,/周五/);assert.match(transcript,/只读演示/);
 assert.equal(session.events().filter(e=>e.type==='answer.started').length,0);
 report.tests.push({name:'real-asr-background-context',ok:true,ttsFirstAudioMs:seed.firstAudioMs,transcript,asrFinalAfterSpeechMs:Date.now()-(speechStart+pcm.length/32),noUnsolicitedAnswer:true});
 async function ask(question){const started=Date.now();const sent=await post(path+'/send',{requestId:randomUUID(),text:question});const job=session.current;await job.done;assert.equal(job.status,'completed',job.reason||job.status);
  const generated=session.events().findLast(e=>e.type==='answer.generated'&&e.payload.answerId===sent.answerId),output=audio.get(sent.answerId),ack=audio.get(sent.answerId+'-ack');
  return {question,answer:generated.payload.text,sourceCount:generated.payload.companySources.length,modelMs:generated.payload.metrics?.durationMs,retrievalMs:generated.payload.metrics?.retrievalMs,readyMs:generated.payload.readyMs,serverFinalFirstAudioMs:output.firstAudioAt-started,receiptFirstAudioMs:ack.firstAudioAt-started,audioBytes:Buffer.concat(output.chunks).length,pcm:Buffer.concat(output.chunks),answerId:sent.answerId};}
 const contextual=await ask('按刚才讨论，分别说出周四做什么、周五做什么。');
 assert.match(contextual.answer,/周四/);assert.match(contextual.answer,/周五/);assert.match(contextual.answer,/只读/);
 const generatedVoice=contextual.pcm;delete contextual.pcm;assert.ok(generatedVoice.length>0);
 let spoken='',recognitionFailed=false;const verifyAsr=runtime.speech.openAsr({signal:AbortSignal.timeout(30000),onResult:r=>{if(r.text)spoken=r.text;},onError:()=>{recognitionFailed=true;}});
 const verifyPcm=Buffer.concat([generatedVoice,Buffer.alloc(32000)]);
 for(let offset=0;offset<verifyPcm.length;offset+=6400){verifyAsr.push(verifyPcm.subarray(offset,offset+6400),{last:offset+6400>=verifyPcm.length});await sleep(200);}await verifyAsr.done;
 assert.equal(recognitionFailed,false);assert.match(spoken,/周四/);assert.match(spoken,/周五/);assert.match(spoken,/只读/);
 report.tests.push({name:'real-context-model-tts-roundtrip',ok:true,...contextual,spoken,simulatedPlaybackAck:true});
 const company=await ask('词元云集的长期愿景是什么？只回答已有资料支持的内容。');assert.ok(company.sourceCount>0);delete company.pcm;
 report.tests.push({name:'real-ontology-model-tts',ok:true,...company,answer:'[Company answer omitted; citations and playback checked]',simulatedPlaybackAck:true});
 assert.ok(boards.some(b=>b.phase==='speaking'&&b.text===contextual.answer));assert.ok(boards.some(b=>b.phase==='speaking'&&b.text===company.answer));
 report.tests.push({name:'dynamic-board-per-answer',ok:true,distinctAnswerCards:boards.filter(b=>b.phase==='speaking').length});
 const before=session.context.id;await post(path+'/context-reset',{contextId:before});assert.notEqual(session.context.id,before);assert.equal(session.latestTranscript().length,0);assert.equal(session.snapshot().events.some(e=>e.type==='answer.generated'),false);assert.equal(boards.at(-1)?.text,'');assert.equal(item.inputConnected,true);
 runtime.approveCompany(session,false);
 const resetAnswer=await ask('上一轮会议的接口是周几交付？当前没有记录就直接说不知道。');delete resetAnswer.pcm;assert.equal(captured.at(-1).entries.length,0);assert.equal(captured.at(-1).history,0);assert.doesNotMatch(resetAnswer.answer,/周五/);assert.match(resetAnswer.answer,/不知道|没有|不清楚|无法|未记录|缺/);
 report.tests.push({name:'reset-prevents-old-context',ok:true,...resetAnswer,transcriptEmpty:true,historyEmpty:true,mediaRemainsConnected:item.inputConnected});
 const sent=await post(path+'/send',{requestId:randomUUID(),text:'请分析一下刚才的安排。'});const job=session.current;await post(path+'/stop');await job.done;
 assert.equal(job.status,'stopped');assert.equal(audio.has(sent.answerId),false);
 report.tests.push({name:'stop-cancels-real-provider-job',ok:true,noFinalAudio:true});
 await post(path+'/leave');report.ok=true;
}catch(error){report.ok=false;report.error={name:error.name,code:error.code||null,message:String(error.message).slice(0,180)};}
finally{runtime.close();input?.close();player?.close();await new Promise(r=>app.server.close(r));app.store.close();}
console.log(JSON.stringify(report));if(!report.ok)process.exitCode=1;
