import test from 'node:test';
import assert from 'node:assert/strict';
import {createDecisionModel,decisionModel,explicitlyWaiting} from '../feishu-client/decision-model.mjs';
import {createSentenceAnswerer} from '../server/sentence-stream.mjs';

const health={status:'ok',model:decisionModel,kind:'instant',prompt_attention:'bidirectional',engine:{name:'llamacpp',prompt_attention:'bidirectional (server)'}};
const result=(probabilities)=>({model:decisionModel,answers:{decision:{type:'choice',choice:Object.entries(probabilities).sort((a,b)=>b[1]-a[1])[0][0],probabilities}}});
const output=text=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]});
function fixture(probabilities){
  const calls=[];
  return {calls,client:createDecisionModel({base:'http://127.0.0.1:18490',transport:async(url,o)=>{calls.push({url:String(url),...o});return Response.json(o.method==='GET'?health:result(probabilities));}})};
}

test('direct wait controls override a high model score, without sending a request',async()=>{
  const {client,calls}=fixture({complete:0.999,incomplete:0.001});
  for(const question of ['我还没把问题讲完，等我一下。','我还没把问题讲完等我一下','我还没说完。','先别回答。','请等我一下。','请把两个方案比较一下，我还没有说完。','稍等一下。']){
    assert.equal(explicitlyWaiting(question),true,question);
    assert.equal((await client.end({question})).complete,false,question);
  }
  assert.equal(calls.length,0);
});
test('quoted or discussed wait phrases do not block a real question, and a later resume clears a wait',async()=>{
  const {client}=fixture({complete:0.99,incomplete:0.01});
  for(const question of ['“我还没说完”是什么意思？','请解释他说的「等我一下」。','先别回答这句话是什么意思？','我还没讲完。好了，现在可以回答了。','请说明方案。']){
    assert.equal(explicitlyWaiting(question),false,question);
    assert.equal((await client.end({question})).complete,true,question);
  }
});
test('end decisions keep the fixed confidence gate and send no tool or answer-generation request',async()=>{
  const {client,calls}=fixture({complete:0.8,incomplete:0.2});
  assert.equal((await client.end({question:'比较两个方案。'})).complete,false);
  const body=JSON.parse(calls[1].body);
  assert.equal(body.state.question,'比较两个方案。');assert.equal(body.think_mode,'never');assert.equal(body.none_check,false);assert.equal(body.tools,undefined);
  assert.deepEqual(Object.keys(body.questions.decision.criteria),['complete','incomplete']);
});
test('a causal or wrong-sized engine is rejected before any question is sent',async()=>{
  for(const invalid of [{...health,model:'StartLux-Decision-v1.1-0.8B-Instant'},{...health,prompt_attention:'causal'},{...health,engine:{prompt_attention:'causal (not the trained reading)'}}]){
    let calls=0;const client=createDecisionModel({base:'http://127.0.0.1:18490',transport:async()=>{calls++;return Response.json(invalid);}});
    await assert.rejects(()=>client.end({question:'请回答。'}),{code:'DECISION_MODEL_UNVERIFIED'});assert.equal(calls,1);
  }
});
test('missing, invalid or non-normalized probabilities fail instead of guessing complete or low',async()=>{
  for(const probabilities of [{complete:0.99},{complete:2,incomplete:-1},{complete:'0.99',incomplete:0.01},{complete:0.99,incomplete:0.99}]){
    const {client}=fixture(probabilities);
    await assert.rejects(()=>client.end({question:'请回答。'}),{code:'DECISION_OUTPUT_INVALID'});
  }
});
test('routing uses context rather than question keywords; uncertain facts stay high',async()=>{
  for(const [probabilities,effort] of [[{fact:0.98,reasoning:0.01,uncertain:0.01},'low'],[{fact:0.05,reasoning:0.94,uncertain:0.01},'high'],[{fact:0.85,reasoning:0.1,uncertain:0.05},'high']]){
    const {client,calls}=fixture(probabilities),question='这事谁负责？';
    const r=await client.route({question,entries:[{id:'t',seq:1,payload:{text:'两组职责重叠，需要新分工。',final:true,startMs:1,participantName:'甲'}}],sources:[]});
    assert.equal(r.effort,effort);assert.equal(r.routeSource,'startlux_4b');assert.equal(JSON.parse(calls[1].body).state.question,question);
    assert.match(JSON.parse(calls[1].body).state.meetingContext[0].text,/职责重叠/);
  }
});
test('a cancelled queued request never sends its question and cancellation returns promptly',async()=>{
  let release,posts=0;const client=createDecisionModel({base:'http://127.0.0.1:18490',transport:async(url,o)=>{
    if(o.method==='GET')return Response.json(health);posts++;await new Promise(r=>release=r);return Response.json(result({complete:0.99,incomplete:0.01}));
  }});
  const first=client.end({question:'第一个问题。'});await new Promise(r=>setImmediate(r));
  const c=new AbortController(),second=client.end({question:'不能提交的问题。',signal:c.signal});c.abort();
  await assert.rejects(second,{name:'AbortError'});release();await first;await new Promise(r=>setImmediate(r));assert.equal(posts,1);
});
test('a failed service is bypassed briefly instead of adding a timeout to every turn, then rechecked',async()=>{
  let now=100000,calls=0,offline=true;
  const client=createDecisionModel({base:'http://127.0.0.1:18490',now:()=>now,transport:async(url,o)=>{
    calls++;if(offline)return new Response('',{status:503});
    return Response.json(o.method==='GET'?health:result({complete:.99,incomplete:.01}));
  }});
  await assert.rejects(()=>client.end({question:'请回答。'}),{code:'DECISION_HTTP_503'});
  await assert.rejects(()=>client.end({question:'请继续。'}),{code:'DECISION_CIRCUIT_OPEN'});assert.equal(calls,1);
  assert.equal(client.state().retryAfterMs,10000);
  now+=10001;offline=false;assert.equal((await client.end({question:'请回答。'})).complete,true);assert.equal(calls,3);assert.equal(client.state().healthy,true);
});
test('the external classifier selects effort before one GPT request; only GPT generates the answer',async()=>{
  for(const effort of ['low','high']){
    const requests=[],spoken=[];
    const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',reasoningRouter:async()=>({effort,reason:'semantic_reasoning',routeSource:'startlux_4b',routeMs:100}),transport:async(url,o)=>{requests.push(JSON.parse(o.body));return output('{"type":"sentence","text":"经过核对的正式回答。","sourceIds":[]}\n{"type":"end"}');}});
    const r=await answer({question:'请依据已有材料判断。',entries:[],onSegment:s=>spoken.push(s.text)});
    assert.equal(requests.length,1);assert.equal(requests[0].model,'wangsu/gpt-6.1-sol');assert.equal(requests[0].reasoning.effort,effort);assert.equal(requests[0].stream,true);assert.equal(r.metrics.router.source,'startlux_4b');assert.deepEqual(spoken,['经过核对的正式回答。']);
  }
});
test('an unavailable or invalid classifier falls back to the existing semantic route, never a blind high request',async()=>{
  for(const route of [async()=>{throw Error('offline');},async()=>({effort:'wrong',routeSource:'startlux_4b'})]){
    const requests=[],fallback=[];
    const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',reasoningRouter:route,transport:async(url,o)=>{requests.push(JSON.parse(o.body));return output('{"type":"route","task":"fact","confidence":"high"}\n{"type":"sentence","text":"已有记录。","sourceIds":[]}\n{"type":"end"}');}});
    await answer({question:'查已有记录。',entries:[],onSegment:()=>{},onReasoningFallback:value=>fallback.push(value)});
    assert.equal(requests.length,1);assert.equal(requests[0].reasoning.effort,'low');assert.equal(fallback.length,1);
  }
});
test('a GPT stream failure after speech never calls the classifier again or replays the answer',async()=>{
  let routes=0,calls=0,spoken=0;
  const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',reasoningRouter:async()=>{routes++;return {effort:'high',routeSource:'startlux_4b'};},transport:async()=>{
    calls++;let sent=false;return new Response(new ReadableStream({pull(c){if(!sent){sent=true;c.enqueue(new TextEncoder().encode('data: '+JSON.stringify({type:'response.output_text.delta',delta:'{"type":"sentence","text":"第一句。","sourceIds":[]}\n'})+'\n\n'));}else c.error(new TypeError('terminated',{cause:{code:'UND_ERR_SOCKET'}}));}}),{headers:{'Content-Type':'text/event-stream'}});
  }});
  await assert.rejects(()=>answer({question:'分析问题。',entries:[],onSegment:()=>spoken++}));assert.equal(routes,1);assert.equal(calls,1);assert.equal(spoken,1);
});
test('cancelling classification cannot start GPT or the fallback route',async()=>{
  const c=new AbortController();let started,calls=0;
  const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',reasoningRouter:async({signal})=>{started=true;return new Promise((r,j)=>signal.addEventListener('abort',()=>j(signal.reason),{once:true}));},transport:async()=>{calls++;throw Error('not allowed');}});
  const job=answer({question:'分析问题。',entries:[],signal:c.signal,onSegment:()=>{}});assert.equal(started,true);c.abort();await assert.rejects(job,{name:'AbortError'});assert.equal(calls,0);
});
