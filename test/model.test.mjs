import test from 'node:test';
import assert from 'node:assert/strict';
import {meetingContext,createAnswerer} from '../server/model.mjs';
const entry=(id,text,at,extra={})=>({id,seq:at,payload:{text,startMs:at,endMs:at+10,participantName:'甲',final:true,...extra}});

test('recent discussion and older relevant commitments reach the model; replaced and partial text do not',async()=>{
  const entries=[entry('old-commitment','灯塔接口是试用的前提，周四先做只读演示',1),entry('old-date','接口周三交付',2),
    ...Array.from({length:150},(_,i)=>entry('daily-'+i,'普通议题'+i,100+i)),
    entry('new-date','更正，接口改到周五',1000,{revisionOf:'old-date'}),entry('partial','未完成的草稿',1100,{final:false})];
  const context=meetingContext(entries,'灯塔接口周四怎么试用？');
  assert.equal(context.recent.at(-1).sourceId,'new-date');assert.ok(context.earlier.some(e=>e.sourceId==='old-commitment'));
  assert.equal([...context.recent,...context.earlier].some(e=>['partial','old-date'].includes(e.sourceId)),false);
  let request;
  const answerer=createAnswerer({key:'test-only',base:'https://model.example.test/v1',transport:async(url,options)=>{request=JSON.parse(options.body);return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({text:'周四先做只读演示，完整接口周五再接。',sourceIds:['old-commitment','new-date']})},finish_reason:'stop'}]}),{headers:{'Content-Type':'application/json'}});}});
  const result=await answerer({question:'灯塔接口周四怎么试用？',entries,history:[]});const body=JSON.parse(request.messages[1].content);
  assert.ok(body.meetingTranscript.some(e=>e.sourceId==='new-date'));assert.ok(body.earlierMeetingTranscript.some(e=>e.sourceId==='old-commitment'));
  assert.deepEqual(result.sourceIds,['old-commitment','new-date']);assert.ok(body.contextCoverage.omitted>0);
});

test('TokenHub GPT 6.1 uses the nonstreaming completion contract for answers and validation',async()=>{
  const requests=[];
  const answerer=createAnswerer({key:'test-only',base:'https://model.example.test/v1',model:'wangsu/gpt-6.1-sol',transport:async(url,options)=>{
    const body=JSON.parse(options.body);requests.push(body);
    const result=requests.length===1?{text:'周四先做只读演示。',sourceIds:[]}:{safe:true};
    return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(result)},finish_reason:'stop'}]}),{headers:{'Content-Type':'application/json'}});
  }});
  assert.equal((await answerer({question:'周四怎么办？',entries:[]})).metrics.model,'wangsu/gpt-6.1-sol');
  assert.equal(await answerer.validate({text:'只读演示',entries:[]}),true);
  for(const body of requests){assert.equal(body.stream,false);assert.equal(body.reasoning_effort,'medium');assert.ok(body.max_completion_tokens>0);
    assert.equal('max_tokens' in body,false);assert.equal('enable_thinking' in body,false);assert.equal('stream_options' in body,false);}
});
