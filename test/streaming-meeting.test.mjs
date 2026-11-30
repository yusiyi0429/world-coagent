import test from 'node:test';
import assert from 'node:assert/strict';
import {MeetingStore} from '../server/store.mjs';
import {MeetingSession} from '../server/session.mjs';
import {SentenceRecords,createSentenceAnswerer} from '../server/sentence-stream.mjs';
import {prepareSpeech} from '../feishu-client/prepared-speech.mjs';
import {groundedVisual} from '../feishu-client/visuals.mjs';
import {MeetingBoard,answerBoard} from '../feishu-client/board.mjs';
import {selectReasoning} from '../server/meeting-prompt.mjs';
const deferred=()=>{let resolve;return {promise:new Promise(r=>{resolve=r;}),resolve:v=>resolve(v)};};
const tick=()=>new Promise(r=>setImmediate(r));
function session(t,options){const store=new MeetingStore(),meeting=store.create();t.after(()=>store.close());return new MeetingSession(store,meeting.id,{streamAnswers:true,...options});}

test('first sentence plays before model completion; the second speech prepares while the first plays',async t=>{
  const firstAudio=deferred(),secondPrepared=deferred(),releaseFirst=deferred(),releaseModel=deferred(),order=[];
  const s=session(t,{answerer:async({onSegment})=>{await onSegment({text:'第一句。',sourceIds:[]});await onSegment({text:'第二句。',sourceIds:[]});await releaseModel.promise;return {metrics:{streamingReceived:true}};},
    prepareSpeech:({text})=>{order.push('prepare:'+text);if(text==='第二句。')secondPrepared.resolve();return {cancel(){}};},
    player:async({text,onStart})=>{onStart();order.push('play:'+text);if(text==='第一句。'){firstAudio.resolve();await releaseFirst.promise;}return {kind:'player_ack'};}});
  s.send({requestId:'stream',text:'说明一下'});await firstAudio.promise;await secondPrepared.promise;
  assert.equal(s.events().some(e=>e.type==='answer.completed'),false);assert.ok(order.includes('prepare:第二句。'));assert.ok(!order.includes('play:第二句。'));
  releaseFirst.resolve();releaseModel.resolve();await s.current.done;assert.equal(s.current.status,'completed');assert.equal(s.events().filter(e=>e.type==='answer.segment').length,2);assert.ok(s.events().find(e=>e.type==='answer.timing').payload.firstAudioMs>=0);
});
test('unknown references and changed company evidence never start audio',async t=>{
  for(const invalid of ['unknown','changed']){
    let plays=0;
    const s=session(t,{deferSpeechDuringAnswer:true,answerer:async({onSegment})=>{await onSegment({text:'预算是12万元。',sourceIds:[invalid==='unknown'?'missing':'doc'],externalSources:[{id:'doc',text:'预算12万元'}]});return {metrics:{}};},validateSources:async()=>false,player:async()=>{plays++;return {kind:'player_ack'};}});
    s.send({requestId:invalid,text:'预算多少'});await s.current.done;assert.equal(plays,0);assert.ok(['failed','stopped'].includes(s.current.status));
  }
});
test('Stop aborts model and buffered future sentences, and never replays the first sentence',async t=>{
  const started=deferred();let plays=0,cancelled=0;
  const s=session(t,{deferSpeechDuringAnswer:true,answerer:async({onSegment,signal})=>{await onSegment({text:'第一句。',sourceIds:[]});await onSegment({text:'第二句。',sourceIds:[]});await new Promise((r,j)=>signal.addEventListener('abort',()=>j(Error('aborted')),{once:true}));},prepareSpeech:()=>({cancel(){cancelled++;}}),player:async({signal,onStart})=>{plays++;onStart();started.resolve();await new Promise((r,j)=>signal.addEventListener('abort',()=>j(Error('aborted')),{once:true}));}});
  s.send({requestId:'stop',text:'分析一下'});await started.promise;await tick();s.stop();await s.current.done;assert.equal(plays,1);assert.equal(cancelled,2);assert.equal(s.current.status,'stopped');assert.equal(s.events().some(e=>e.type==='answer.completed'),false);
});
test('the record parser waits for complete JSON lines and rejects trailing or incomplete output',async()=>{
  const records=[],parser=new SentenceRecords(r=>records.push(r));await parser.push('{"type":"sentence","text":"周五');assert.equal(records.length,0);
  await parser.push('交付。","sourceIds":[]}\n{"type":"end"}');await parser.finish();assert.equal(records[0].text,'周五交付。');
  await assert.rejects(()=>parser.push('\n{"type":"sentence","text":"额外。","sourceIds":[]}\n'));
  const incomplete=new SentenceRecords(()=>{});await incomplete.push('{"type":"sentence","text":"只有一句。","sourceIds":[]}\n');await assert.rejects(()=>incomplete.finish());
});
test('real SSE chunk boundaries and UTF8 splits preserve sentence records; truncated streams fail',async()=>{
  const record='{"type":"sentence","text":"周五交付。","sourceIds":[]}\n{"type":"end"}\n';let request;
  const data=['data: '+JSON.stringify({choices:[{delta:{content:record},finish_reason:null}]})+'\n\n','data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n'].join('');
  const bytes=new TextEncoder().encode(data),parts=[bytes.slice(0,80),bytes.slice(80,81),bytes.slice(81)];
  const transport=async(u,o)=>{request=JSON.parse(o.body);return new Response(new ReadableStream({start(c){parts.forEach(p=>c.enqueue(p));c.close();}}),{headers:{'Content-Type':'text/event-stream'}});};
  const answer=createSentenceAnswerer({api:'chat',key:'test',base:'https://example.test/v1',transport,mode:'low'}),segments=[];
  const result=await answer({question:'周几交付',entries:[],onSegment:s=>segments.push(s)});assert.equal(segments[0].text,'周五交付。');assert.equal(result.metrics.streamingReceived,true);assert.equal(request.reasoning_effort,'low');assert.equal(request.stream,true);
  const broken=createSentenceAnswerer({api:'chat',key:'test',base:'https://example.test/v1',transport:async()=>new Response('data: '+JSON.stringify({choices:[{delta:{content:record}}]})+'\n\n',{headers:{'Content-Type':'text/event-stream'}})});
  await assert.rejects(()=>broken({question:'x',entries:[],onSegment:()=>{}}));
});
test('prepared speech buffers only a bounded sentence and cancels an idle consumer',async()=>{
  const controller=new AbortController();const p=prepareSpeech({synthesize:async(t,{signal,onAudio})=>{await onAudio(Buffer.alloc(100));await new Promise((r,j)=>signal.addEventListener('abort',()=>j(Error('stopped')),{once:true}));}},{text:'句子',signal:controller.signal});
  const iterator=p.audio();assert.equal((await iterator.next()).value.length,100);const waiting=iterator.next();controller.abort();await assert.rejects(()=>waiting);await assert.rejects(()=>p.done);
  const q=prepareSpeech({synthesize:async(t,{onAudio})=>{await onAudio(Buffer.alloc(101));}},{text:'过长',signal:new AbortController().signal,maxBytes:100});await assert.rejects(()=>q.done);
});
test('visuals require exact numeric evidence, units, references and valid pie values',()=>{
  const entries=[{id:'a',payload:{text:'一月销售额10万元；二月销售额15万元。'}}],context={text:'销售额上升。',entries,sourceIds:['a']};
  const board={kind:'bar',unit:'万元',data:[{label:'一月',value:10,valueText:'10万元',sourceId:'a',quote:'一月销售额10万元'}]};
  assert.equal(groundedVisual(board,context).data[0].value,10);
  const repeatedLabel={kind:'bar',unit:'万元',data:[{label:'甲组',value:10,valueText:'甲组10万元',sourceId:'b',quote:'甲组10万元'}]},repeatedContext={entries:[{id:'b',text:'甲组10万元'}],sourceIds:['b']};
  assert.equal(groundedVisual(repeatedLabel,repeatedContext).data[0].value,10);
  assert.equal(groundedVisual({...repeatedLabel,data:[{...repeatedLabel.data[0],value:15}]},repeatedContext),null);
  for(const patch of [{value:1},{valueText:'100万元'},{sourceId:'unknown'}])assert.equal(groundedVisual({...board,data:[{...board.data[0],...patch}]},context),null);
  const swapped={...board,data:[{label:'一月',value:15,valueText:'15万元',sourceId:'a',quote:entries[0].payload.text}]};assert.equal(groundedVisual(swapped,context),null);
  assert.equal(groundedVisual({...board,unit:'元'},context),null);
  const negative={kind:'pie',unit:'万元',data:[{label:'亏损',value:-1,valueText:'-1万元',sourceId:'a',quote:'亏损-1万元'}]};assert.equal(groundedVisual(negative,{...context,entries:[{id:'a',text:'亏损-1万元'}]}),null);
});
test('tables reject invented cells; source access changes remove charts and rows from the board',()=>{
  const visual=groundedVisual({kind:'table',columns:['项目','状态'],rows:[{cells:['接口','进行中'],sourceId:'a',quote:'接口处于进行中'}]},{entries:[{id:'a',text:'接口处于进行中'}],sourceIds:['a']});assert.deepEqual(visual.rows,[['接口','进行中']]);
  assert.equal(groundedVisual({kind:'table',columns:['状态'],rows:[{cells:['已完成'],sourceId:'a',quote:'接口处于进行中'}]},{entries:[{id:'a',text:'接口处于进行中'}],sourceIds:['a']}),null);
  const board=new MeetingBoard();board.event({type:'answer.segment',payload:{board:visual,text:'接口进行中。'}});assert.equal(board.value.kind,'table');assert.equal(board.snapshot({clearAnswer:true}).rows.length,0);
  board.event({type:'answer.stopped',payload:{}});assert.equal(board.value.kind,'points');assert.equal(board.value.rows.length,0);
});
test('fixed reasoning settings are respected; auto requires contextual semantic selection rather than keyword guessing',()=>{
  for(const question of ['谁负责这个项目','战略取舍怎么做'])assert.deepEqual(selectReasoning(question,'auto'),{effort:'high',reason:'semantic_route_required'});
  assert.equal(selectReasoning('战略取舍怎么做','low').effort,'low');
  for(const question of ['周几交付','战略取舍怎么做'])assert.deepEqual(selectReasoning(question,'high'),{effort:'high',reason:'configured'});
});
test('knowledge escalation is a silent pre-answer decision and cannot be mixed with speech',async()=>{
  const parser=new SentenceRecords(()=>assert.fail('must not speak'),{allowLookup:true});await parser.push('{"type":"lookup"}\n{"type":"end"}\n');await parser.finish();assert.equal(parser.lookup,true);
  const denied=new SentenceRecords(()=>{});await assert.rejects(()=>denied.push('{"type":"lookup"}\n'));
  const mixed=new SentenceRecords(()=>{},{allowLookup:true});await mixed.push('{"type":"sentence","text":"一句话。","sourceIds":[]}\n');await assert.rejects(()=>mixed.push('{"type":"lookup"}\n'));
});
test('short model citation aliases resolve to original versioned source IDs, including chart evidence',async()=>{
  const segments=[],id='company@5#budget';let request;
  const model=createSentenceAnswerer({api:'chat',key:'test',base:'https://example.test/v1',transport:async(url,options)=>{
    request=JSON.parse(options.body);return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({type:'sentence',text:'一月销售额10万元。',sourceIds:['S1'],board:{kind:'bar',unit:'万元',data:[{label:'一月',value:10,valueText:'10万元',sourceId:'S1',quote:'一月销售额10万元'}]}})+'\n{"type":"end"}'}}]});
  }});
  await model({question:'画个图',entries:[],sources:[{id,text:'一月销售额10万元'}],onSegment:s=>segments.push(s)});
  assert.equal(JSON.parse(request.messages[1].content).companySources[0].id,'S1');assert.equal(segments[0].sourceIds[0],id);assert.equal(segments[0].board.data[0].sourceId,id);
});

test('completed speech remains playable after the synthesis deadline, while cancellation still clears it',async()=>{
  const controller=new AbortController();
  const speech=prepareSpeech({synthesize:async(t,{onAudio})=>{await onAudio(Buffer.from([1,0,2,0]));}},{text:'已完成',signal:controller.signal,generationTimeoutMs:10});
  await speech.done;await new Promise(r=>setTimeout(r,30));
  const chunks=[];for await(const c of speech.audio())chunks.push(c);assert.deepEqual(Buffer.concat(chunks),Buffer.from([1,0,2,0]));
  controller.abort();await assert.rejects(()=>speech.audio().next());
});

test('valid speech beyond 25 seconds fits the bounded sentence buffer',async()=>{
  const pcm=Buffer.alloc(32000*26,1),speech=prepareSpeech({synthesize:async(t,{onAudio})=>onAudio(pcm)},{text:'完整句子'});
  await speech.done;let bytes=0;for await(const chunk of speech.audio())bytes+=chunk.length;assert.equal(bytes,pcm.length);
});

test('an explicit two-sentence request limits speech without removing conditions inside accepted sentences',async()=>{
  let request;const lines=['目前目标是验证真实使用，尚未完成验收。','两条业务主线并行，仍以本月计划为准。','额外展开不应该念出。'].map(text=>JSON.stringify({type:'sentence',text,sourceIds:[]})).join('\n')+'\n{"type":"end"}';
  const answer=createSentenceAnswerer({api:'chat',key:'test',base:'https://example.test/v1',transport:async(u,o)=>{request=JSON.parse(o.body);return Response.json({choices:[{finish_reason:'stop',message:{content:lines}}]});}});
  const segments=[];const result=await answer({question:'公司战略重点是什么？请用两句话回答。',entries:[],onSegment:s=>segments.push(s)});
  assert.equal(segments.length,2);assert.ok(segments[0].text.includes('尚未完成验收'));assert.equal(result.metrics.sentencesOmitted,1);assert.ok(request.messages[0].content.includes('最多2个sentence'));
});

test('a locked answer uses its accepted context; speech during reasoning and playback enters the next answer',async t=>{
  const generating=deferred(),releaseModel=deferred(),speaking=deferred(),releaseSpeech=deferred(),seen=[];
  const s=session(t,{deferSpeechDuringAnswer:true,validateAnswer:()=>assert.fail('new speech must not revalidate this turn'),
    answerer:async({entries,onSegment})=>{seen.push(entries);if(seen.length===1){generating.resolve();await releaseModel.promise;}await onSegment({text:'按提问时的讨论，周五交付。',sourceIds:[entries[0].id]});return {metrics:{}};},
    player:async({onStart})=>{onStart();if(seen.length===1){speaking.resolve();await releaseSpeech.promise;}return {kind:'player_ack'};}});
  const speech=text=>s.transcript({participantId:'human',text,startMs:0,endMs:1});
  const original=speech('周五交付');s.send({requestId:'first',text:'哪天交付'});await generating.promise;
  speech('改成周一交付');releaseModel.resolve();await speaking.promise;
  speech('周二只读演示');assert.equal(s.current.status,'playing');releaseSpeech.resolve();await s.current.done;
  assert.equal(s.current.status,'completed');assert.deepEqual(seen[0].map(e=>e.id),[original.id]);
  s.send({requestId:'second',text:'最新安排呢'});await s.current.done;assert.equal(seen[1].length,3);assert.match(seen[1][1].payload.text,/周一/);
});

test('GPT low accepts a gateway close only after complete records and finish stop',async()=>{
  const record='{"type":"sentence","text":"周五交付。","sourceIds":[]}\n{"type":"end"}';
  for(const completion of ['complete','missing-end','missing-stop','aborted','malformed-frame']){
    let request;const controller=new AbortController();const payload=completion==='missing-end'?record.split('\n')[0]+'\n':record;
    const bytes=new TextEncoder().encode('data: '+JSON.stringify({choices:[{delta:{content:payload}}]})+'\n\n'+(completion==='missing-stop'?'':'data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\n\n')+(completion==='malformed-frame'?'data: {broken}\n\n':''));
    const answer=createSentenceAnswerer({api:'chat',key:'test',base:'https://example.test/v1',transport:async(u,o)=>{request=JSON.parse(o.body);let sent=false;return new Response(new ReadableStream({pull(c){if(!sent){sent=true;c.enqueue(bytes);}else{if(completion==='aborted')controller.abort();c.error(new TypeError('terminated'));}}}),{headers:{'Content-Type':'text/event-stream'}});}});
    const run=()=>answer({question:'周几交付',entries:[],signal:controller.signal,onSegment:()=>{}});
    if(completion==='complete'){const result=await run();assert.equal(result.metrics.transportClosedAfterCompletion,true);assert.equal(request.model,'wangsu/gpt-6.1-sol');assert.equal(request.reasoning_effort,'low');assert.equal(request.stream,true);}
    else await assert.rejects(run,completion);
  }
});

test('GPT native Responses deltas stream sentences; incomplete and failed terminal events are rejected',async()=>{
  for(const status of ['completed','incomplete','failed','missing']){
    let request,url;const records='{"type":"sentence","text":"周五交付。","sourceIds":[]}\n{"type":"end"}';
    const events=[{type:'response.created',response:{status:'in_progress'}},{type:'response.reasoning_summary_text.delta',delta:'不应口述的内容'},...records.match(/.{1,9}/gs).map(delta=>({type:'response.output_text.delta',delta})),...(status==='missing'?[]:[{type:'response.'+status,response:{status,usage:{output_tokens:12}}}])];
    const transport=async(u,o)=>{url=u;request=JSON.parse(o.body);return new Response(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}});};
    const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',transport,mode:'high'}),segments=[];
    const run=()=>answer({question:'战略方案怎么取舍',entries:[],onSegment:s=>segments.push(s)});
    if(status==='completed'){const result=await run();assert.equal(result.metrics.responseCompleted,true);assert.equal(result.metrics.api,'responses');assert.equal(segments[0].text,'周五交付。');assert.equal(url.pathname,'/v1/responses');assert.equal(request.reasoning.effort,'high');assert.equal(result.metrics.reasoningEffort,'high');assert.equal(request.stream,true);assert.equal(request.store,false);}
    else await assert.rejects(run,status);
  }
});

test('a network failure retries once only before any sentence is emitted; spoken prefixes never replay',async()=>{
  for(const partial of [false,true]){
    let calls=0,emitted=0;
    const record='{"type":"sentence","text":"周五交付。","sourceIds":[]}\n';
    const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',transport:async()=>{
      calls++;if(calls===1){let sent=false;return new Response(new ReadableStream({pull(c){if(partial&&!sent){sent=true;c.enqueue(new TextEncoder().encode('data: '+JSON.stringify({type:'response.output_text.delta',delta:record})+'\n\n'));}else c.error(new TypeError('terminated',{cause:{code:'UND_ERR_SOCKET'}}));}}),{headers:{'Content-Type':'text/event-stream'}});}
      return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:record+'{"type":"end"}'}]}]});
    }});
    const run=()=>answer({question:'周几交付',entries:[],onSegment:()=>{emitted++;}});
    if(partial){await assert.rejects(run);assert.equal(calls,1);assert.equal(emitted,1);}
    else{const result=await run();assert.equal(calls,2);assert.equal(emitted,1);assert.equal(result.metrics.networkRetries,1);}
  }
});


test('stalled adapters terminate and release the next question across 40 fault cycles',async t=>{
  const never=()=>new Promise(()=>{});
  for(let i=0;i<40;i++){
    const stage=i%4;let bad=true,notices=0;
    const s=session(t,{answerTimeoutMs:25,noticeTimeoutMs:10,progressAfterMs:5,
      acknowledger:()=>bad&&stage===1?never():Promise.resolve(),
      progressNotifier:()=>never(),failureNotifier:()=>{notices++;return never();},
      answerer:async({onSegment})=>{if(bad&&stage===0)return never();await onSegment({text:'周五交付。',sourceIds:[]});if(bad&&stage===3)return never();return {metrics:{}};},
      player:()=>bad&&stage===2?never():Promise.resolve({kind:'player_ack'})});
    s.send({requestId:'bad',text:'测试'});await s.current.done;
    assert.ok(['failed','completed'].includes(s.current.status));
    if(stage!==1){assert.equal(s.current.status,'failed');assert.equal(notices,1);}
    bad=false;s.progressAfterMs=1000;s.send({requestId:'next',text:'下一问'});await s.current.done;
    assert.equal(s.current.status,'completed');
  }
});
test('late output from timed out model cannot speak in a newer job',async t=>{
  const late=deferred();let callback,plays=0;
  const s=session(t,{answerTimeoutMs:15,noticeTimeoutMs:5,answerer:async({onSegment})=>{callback=onSegment;await late.promise;return {metrics:{}};},player:async()=>{plays++;return {kind:'player_ack'};}});
  s.send({requestId:'old',text:'旧问题'});await s.current.done;assert.equal(s.current.status,'failed');
  await assert.rejects(()=>callback({text:'迟到答案',sourceIds:[]}));assert.equal(plays,0);late.resolve();
});
test('synthesis deadline releases audio iterator even when provider ignores abort',async()=>{
  const p=prepareSpeech({synthesize:()=>new Promise(()=>{})},{text:'卡住的合成',generationTimeoutMs:10});
  await assert.rejects(()=>p.audio().next());await assert.rejects(()=>p.done);
});

test('slow speech preparation leaves the progress cue free and still serializes actual speech',async t=>{
  const ready=deferred(),progress=deferred();const order=[];
  const s=session(t,{progressAfterMs:5,answerTimeoutMs:200,noticeTimeoutMs:100,
    answerer:async({onSegment})=>{await onSegment({text:'答案',sourceIds:[]});return {metrics:{}};},
    prepareSpeech:()=>({ready:ready.promise,metrics:{firstChunkMs:30},cancel(){}}),
    progressNotifier:async()=>{order.push('progress');progress.resolve();},
    player:async({onStart})=>{order.push('answer');onStart();return {kind:'player_ack'};}});
  s.send({requestId:'slow-tts',text:'问题'});await progress.promise;assert.deepEqual(order,['progress']);ready.resolve();await s.current.done;
  assert.deepEqual(order,['progress','answer']);assert.equal(s.current.status,'completed');
  assert.equal(s.events().find(e=>e.type==='answer.completed').payload.metrics.firstSpeechPreparation.firstChunkMs,30);
});
