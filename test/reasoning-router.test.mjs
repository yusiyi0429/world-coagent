import test from 'node:test';
import assert from 'node:assert/strict';
import {createSentenceAnswerer} from '../server/sentence-stream.mjs';
const records=(route,text='已记录为甲负责。')=>JSON.stringify({type:'route',...route})+'\n'+(text?JSON.stringify({type:'sentence',text,sourceIds:[]})+'\n':'')+'{"type":"end"}\n';
const response=text=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]});

test('facts are routed and answered in one low request using the actual context, without a classifier round trip',async()=>{
  const requests=[],decisions=[],spoken=[];
  const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',transport:async(url,o)=>{requests.push(JSON.parse(o.body));return response(records({task:'fact',confidence:'high'}));}});
  const result=await answer({question:'刚才比较方案的结论是什么？',entries:[],sources:[{id:'record',title:'已有结论',text:'已经比较完成，选甲。'}],onReasoningSelected:s=>decisions.push(s),onSegment:s=>spoken.push(s)});
  assert.equal(requests.length,1);assert.equal(requests[0].reasoning.effort,'low');assert.equal(JSON.parse(requests[0].input[0].content).companySources[0].text,'已经比较完成，选甲。');assert.equal(result.metrics.reasoningSelection,'semantic_fact_lookup');assert.equal(decisions[0].effort,'low');assert.equal(spoken.length,1);
});
test('the same question can upgrade for unresolved conflicts; low-stage content never reaches speech',async()=>{
  for(const task of ['reasoning','uncertain']){
    const efforts=[],spoken=[],decisions=[];let lowAborted=false;
    const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',transport:async(url,o)=>{const req=JSON.parse(o.body);efforts.push(req.reasoning.effort);if(efforts.length===1){o.signal.addEventListener('abort',()=>lowAborted=true,{once:true});return response(records({task,confidence:'high'},'这句低档草稿不应播出。'));}return response('{"type":"sentence","text":"需要先明确职责边界。","sourceIds":[]}\n{"type":"end"}');}});
    const result=await answer({question:'这事谁负责？',entries:[],onReasoningSelected:s=>decisions.push(s),onSegment:s=>spoken.push(s.text)});
    assert.deepEqual(efforts,['low','high']);assert.deepEqual(spoken,['需要先明确职责边界。']);assert.equal(lowAborted,true);assert.equal(result.metrics.reasoningEffort,'high');assert.equal(decisions.length,1);
  }
});
test('a malformed or missing route fails clearly without a blind high request',async()=>{
  for(const invalid of ['{"type":"sentence","text":"不应播出。","sourceIds":[]}\n{"type":"end"}',records({task:'wrong',confidence:'high'})]){
    let calls=0;const spoken=[];const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',transport:async()=>response(++calls===1?invalid:'{"type":"sentence","text":"经核对的回答。","sourceIds":[]}\n{"type":"end"}')});
    await assert.rejects(()=>answer({question:'结合上下文判断',entries:[],onSegment:s=>spoken.push(s.text)}),{code:'MODEL_ROUTE_INVALID'});assert.equal(calls,1);assert.deepEqual(spoken,[]);
  }
});
test('cancellation during semantic routing never starts a high fallback',async()=>{
  const c=new AbortController();let calls=0;
  const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',transport:async(url,o)=>{calls++;return new Promise((r,j)=>o.signal.addEventListener('abort',()=>j(o.signal.reason),{once:true}));}});
  const job=answer({question:'分析冲突',entries:[],signal:c.signal,onSegment:()=>assert.fail('no speech')});c.abort();await assert.rejects(job,{name:'AbortError'});assert.equal(calls,1);
});
test('a factual answer that already emitted a sentence cannot switch models or replay after a broken stream',async()=>{
  let calls=0,spoken=0;const record=records({task:'fact',confidence:'high'}).replace('{"type":"end"}\n','');
  const answer=createSentenceAnswerer({key:'test',base:'https://example.test/v1',mode:'auto',transport:async()=>{calls++;let sent=false;return new Response(new ReadableStream({pull(c){if(!sent){sent=true;c.enqueue(new TextEncoder().encode('data: '+JSON.stringify({type:'response.output_text.delta',delta:record})+'\n\n'));}else c.error(new TypeError('terminated',{cause:{code:'UND_ERR_SOCKET'}}));}}),{headers:{'Content-Type':'text/event-stream'}});}});
  await assert.rejects(()=>answer({question:'查已有结论',entries:[],onSegment:()=>spoken++}));assert.equal(calls,1);assert.equal(spoken,1);
});
