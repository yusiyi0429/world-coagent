import test from 'node:test';
import assert from 'node:assert/strict';
import {WorldReader} from '../server/world.mjs';
import {createSlowBrain} from '../feishu-client/slow-brain.mjs';
import {buildRagPack} from '../feishu-client/briefing.mjs';
const company='a0000000-0000-4000-8000-000000000006',snapshot='a0000000-0000-4000-8000-000000000007';
const fixture=()=>({business:{object_id:company,object_type:'Company',version:5,revision_id:'revision-5',title:'示例公司',blocks:[{id:'identity',components:[{id:'vision',text:'长期愿景尚待管理层确认。'}]}],formal:{lifecycle_status:'recorded'}},
  protocol:{contract_version:'tkos.world/0.3',record_origin:'imported'},records:{latest_state:{object_id:snapshot,version:1,unconfirmed:true,blocks:[{id:'state',text:'本月进展为Agent的未经确认判断。'}]}}});
function transport(object=fixture()){
  const calls=[];const fetcher=async(url,options)=>{
    calls.push({url,options});const u=new URL(url);
    if(u.searchParams.has('type'))return Response.json({items:u.searchParams.get('type')==='Company'?[{object_id:company,object_type:'Company',version:5,title:'示例公司'}]:[],next_cursor:null});
    return Response.json(object);
  };return {calls,fetcher};
}
test('native retrieval preserves source versions and unconfirmed state without promoting recorded content to human confirmation',async()=>{
  const {calls,fetcher}=transport();const reader=new WorldReader({token:'test-only',transport:fetcher});
  const sources=await reader.search('示例公司的长期愿景是什么？');
  assert.ok(sources.some(s=>s.id===company+'@5#identity/vision'&&s.classification==='recorded_content'));
  assert.ok(sources.some(s=>s.id===snapshot+'@1#state'&&s.classification==='unconfirmed_snapshot'));
  assert.ok(calls.every(c=>c.options.method==='GET'&&new URL(c.url).hostname==='world-02.example.com'));
  assert.equal(sources.some(s=>'token' in s),false);
});
test('changed object revision or replaced state snapshot fails source validation before speech',async()=>{
  const object=fixture(),{fetcher}=transport(object);const reader=new WorldReader({token:'test-only',transport:fetcher});
  const sources=await reader.search('长期愿景');assert.equal(await reader.revalidate(sources),true);
  object.business.version=6;assert.equal(await reader.revalidate(sources),false);
  object.business.version=5;object.records.latest_state.version=2;assert.equal(await reader.revalidate(sources),false);
});
test('403 stops retrieval without identity fallback or cached business facts',async()=>{
  let calls=0;const reader=new WorldReader({token:'test-only',transport:async()=>{calls++;return new Response('{}',{status:403});}});
  await assert.rejects(reader.search('公司资料'),error=>error.code==='WORLD_HTTP_403');assert.equal(reader.catalog,null);assert.equal(calls,6);
  await assert.rejects(reader.get('/v1/world/objects/../../secrets'));
});
test('missing credential cannot be replaced by the assistant identity',async()=>{
  let calls=0;const reader=new WorldReader({transport:async()=>{calls++;return Response.json({});}});
  await assert.rejects(reader.search('公司资料'),error=>error.code==='WORLD_CREDENTIAL_MISSING');assert.equal(calls,0);
});
test('legacy single-object context remains readable for previously stored source verification',async()=>{
  const base=transport();let markdown='公司十月目标：推动真实使用。快照未经确认。';
  const reader=new WorldReader({token:'test-only',includeContext:true,transport:async(url,options)=>{
    if(new URL(url).pathname.endsWith('/context')){assert.equal(options.method,'POST');assert.equal(JSON.parse(options.body).question,'公司十月目标');return Response.json({context_pack:{markdown},context_pack_id:'test-context'});}
    return base.fetcher(url,options);
  }});
  const context=await reader.context(company,'公司十月目标');assert.ok(context.markdown.includes('十月目标'));
  markdown='公司十月目标已经变更。';assert.equal((await reader.context(company,'公司十月目标')).markdown,markdown);
});

test('catalog reads independent types concurrently while retaining pagination and deterministic type order',async()=>{
  const starts=[],pending=[];
  const reader=new WorldReader({token:'test-only',transport:async url=>{
    const u=new URL(url),type=u.searchParams.get('type');starts.push(type);
    if(!u.searchParams.has('cursor'))await new Promise(resolve=>pending.push(resolve));
    return Response.json({items:[{object_type:type,title:type+(u.searchParams.has('cursor')?'-page2':'-page1')}],next_cursor:type==='Mission'&&!u.searchParams.has('cursor')?'next':null});
  }});
  const reading=reader.list();assert.equal(starts.length,6);pending.forEach(resolve=>resolve());
  const items=await reading;assert.deepEqual(items.map(i=>i.title),['Company-page1','ResponsibilityUnit-page1','LongTermGoal-page1','PeriodGoal-page1','Mission-page1','Mission-page2','Task-page1']);
});

const scope='a0000000-0000-4000-8000-000000000008',other='a0000000-0000-4000-8000-000000000009';
function companyPack(materials,next_cursor=null){return {interface_version:'tkos.world-company-context/0.1',scope:{scope_id:scope},observed_at:'2026-11-02T02:00:00Z',context_pack:{markdown:'获准公司的跨人资料',materials},retrieval:{scanned_headers:materials.length,next_cursor},gaps:[]};}
function material(object_id,title,responsible,text){return {ref:object_id+'@1',object_id,version:1,revision_id:'revision-'+object_id,title,responsible:{principals:[{display_name:responsible}]},lifecycle:{status:'in_progress'},formal:{lifecycle_status:'draft'},blocks:[{ref:object_id+'@1#definition',text}]};}

test('meeting retrieval reads cross-person company pages without a month or trial-Task filter and rechecks actual content',async()=>{
  const alice=material(company,'客户端上线','Alice','等另一责任单元的接口'),bob=material(other,'十月接口联调','Bob','等待业务口径决定');
  alice.relations=[{field:'depends_on',value:[{ref:other+'@1',object_id:other}]}];bob.latest_state={as_of:'2026-11-01T01:00:00Z',blocks:[{id:'blockers',text:'等待业务口径决定'}]};
  bob.events=[{ref:'event:source-one',occurred_at:'2026-11-01T00:00:00Z',content:{text:'Bob报告了口径阻塞'}}];
  const calls=[];const reader=new WorldReader({token:'test-only',includeContext:true,transport:async(url,options)=>{
    const request=JSON.parse(options.body);calls.push({url,method:options.method,request});
    return Response.json(request.cursor?companyPack([bob]):companyPack([alice],'next-company-page'));
  }});
  const sources=await reader.search('Alice为什么上不了线？');
  assert.equal(sources.length,2);assert.ok(sources.some(s=>s.text.includes('Bob')&&s.text.includes('等待业务口径决定')&&s.text.includes('2026-11-01T00:00:00Z')));
  assert.ok(sources.some(s=>s.text.includes('depends_on')&&s.text.includes(other+'@1')));
  assert.ok(sources.every(s=>s.coverageNote.includes('未经确认')&&s.coverageNote.includes('原因推断与未知须标明')));
  assert.ok(calls.every(c=>c.method==='POST'&&new URL(c.url).pathname==='/v1/world/company-context'&&!('period' in c.request)&&!('target_ref' in c.request)));
  assert.equal(await reader.revalidate(sources),true);
  bob.events[0].content.text='原口径阻塞已经更正';assert.equal(await reader.revalidate(sources),false);
});

test('company pages stop on permission failure and cannot be merged across companies',async()=>{
  const alice=material(company,'客户端上线','Alice','真实进展');let calls=0;
  const reader=new WorldReader({token:'test-only',includeContext:true,transport:async()=>{
    calls++;return calls===1?Response.json(companyPack([alice],'next')):new Response('{}',{status:403});
  }});
  await assert.rejects(reader.search('跨人痛点'),e=>e.code==='WORLD_COMPANY_CONTEXT_HTTP_403');assert.equal(calls,2);
  calls=0;reader.transport=async()=>Response.json(++calls===1?companyPack([alice],'next'):{...companyPack([alice]),scope:{scope_id:other}});
  await assert.rejects(reader.search('跨人痛点'),/公司范围已变化/);
});

test('meeting material caps are explicit instead of implying that every company object reached the model',async()=>{
  const materials=Array.from({length:23},(_,i)=>material('a0000000-0000-4000-8000-0000000000'+String(i).padStart(2,'0'),'任务'+i,'成员'+i,'现有进展'));
  const pack=companyPack(materials);pack.gaps=[{reason:'event_limit'}];
  const reader=new WorldReader({token:'test-only',includeContext:true,transport:async()=>Response.json(pack)});
  const sources=await reader.search('任务进展');assert.equal(sources.length,20);
  assert.ok(sources.every(s=>s.coverageNote.includes('20/23')&&s.coverageNote.includes('其余正文未进入')&&s.coverageNote.includes('event_limit')));
});

test('actual meeting model input receives other peoples evidence and coverage limits before analysis',async()=>{
  const alice=material(company,'客户端上线','Alice','依赖Bob的接口'),bob=material(other,'接口联调','Bob','等待业务口径决定');
  bob.events=[{ref:'event:source-two',occurred_at:'2026-11-01T00:00:00Z',content:{text:'业务口径未定'}}];
  const pack=companyPack([alice,bob]);pack.gaps=[{reason:'event_limit'}];
  const reader=new WorldReader({token:'test-only',includeContext:true,transport:async()=>Response.json(pack)});
  const sources=await reader.search('Alice的痛点依赖谁？');let received;
  const brain=createSlowBrain({key:'test-only',base:'https://example.invalid/v1',transport:async(url,options)=>{
    received=JSON.parse(options.body);
    return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({supplement:true,speech:'口径决定是待核的共同卡点。',chat:'',board:null})}]}]});
  }});
  await brain({question:'Alice的痛点依赖谁？',sources});
  const input=received.input[0].content;
  assert.ok(input.includes('Alice')&&input.includes('Bob')&&input.includes('event:source-two')&&input.includes('2026-11-01T00:00:00Z'));
  assert.ok(input.includes('event_limit')&&input.includes('未经确认')&&received.instructions.includes('原因推断、冲突与未知明确标注'));
  const realtime=buildRagPack({question:'Alice的痛点依赖谁？',sources});
  assert.ok(realtime.some(item=>item.title==='【本次公司取材范围】'&&item.content.includes('event_limit')));
});
