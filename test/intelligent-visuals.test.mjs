import test from 'node:test';import assert from 'node:assert/strict';
import {arithmetic,computedGrid} from '../feishu-client/computed-visual.mjs';
import {openUIStream} from '../feishu-client/openui-visual.mjs';
import {groundedVisual} from '../feishu-client/visuals.mjs';
import {MeetingBoard} from '../feishu-client/board.mjs';
import {createSentenceAnswerer,SentenceRecords} from '../server/sentence-stream.mjs';
import {MeetingStore} from '../server/store.mjs';import {MeetingSession} from '../server/session.mjs';
import {explicitMathTable} from '../feishu-client/math-request.mjs';
const grid={kind:'grid',title:'九九乘法表',expression:'x*y',x:{start:1,step:1,count:9},y:{start:1,step:1,count:9},triangle:true};
test('all 45 multiplication cells are calculated; arbitrary arithmetic grids are not a memorized picture',()=>{
 const result=groundedVisual(grid,{text:'九九乘法表。'});assert.equal(result.title,'九九乘法表');let count=0;
 result.values.forEach((row,r)=>row.forEach((value,c)=>{assert.equal(value,c>r?null:(r+1)*(c+1));if(value!==null)count++;}));assert.equal(count,45);
 assert.equal(computedGrid({...grid,triangle:false}).values.flat().length,81);
 assert.equal(computedGrid({...grid,expression:'(x+y)*2',triangle:false}).values[8][8],36);
 assert.equal(arithmetic('x^2 + y/2')(3,4),11);
});
test('calculation rejects code, unbounded axes, division by zero and unsafe results',()=>{
 for(const patch of [{expression:'process.exit()'},{expression:'globalThis["x"]'},{expression:'1/(x-x)'},{expression:'x^99'},{x:{start:1,step:1,count:100000}},{expression:'1e100'}])assert.equal(computedGrid({...grid,...patch}),null);
});
test('an explicit mathematical table uses the fast tool; company questions and ambiguous requests still use GPT',()=>{
 for(const q of ['画一个九九乘法表出来。','给我一张1到9的加法表，完整矩阵显示，不用读全部格子。','请展示2到12的乘法表'])assert.equal(explicitMathTable(q)?.board.kind,'grid',q);
 for(const q of ['把公司销售额做成乘法表','九九乘法表对我们战略有什么启发？','那你渲染一个','画一个1到90的加法表','为什么九九乘法表只到9'])assert.equal(explicitMathTable(q),null,q);
});
test('OpenUI resolves forward references progressively using the real open source parser',()=>{
 const ui=openUIStream();assert.equal(ui.push('root = Scene("对照", [a,b])'),null);
 const first=ui.push('a = Grid("九九乘法表","x*y",[1,1,9],[1,1,9],true)');assert.equal(first.kind,'grid');
 const next=ui.push('b = Points("说明",[{text:"看乘法规律。"}])');assert.equal(next.kind,'scene');assert.equal(next.panels.length,2);
 assert.equal(groundedVisual(next,{text:'九九乘法表。看乘法规律。'}).panels[0].values[8][8],81);
 assert.equal(openUIStream().push('root = ArbitraryHtml("<script>bad</script>")'),null);
});
test('composite panels retain numerical evidence checks, and cross-source table cells are verified separately',()=>{
 const entries=[{id:'a',text:'甲负责接口。'},{id:'b',text:'交付时间是周五。'}],context={entries,sourceIds:['a','b'],text:'安排如下。'};
 const table={kind:'table',columns:['负责人','交付'],rows:[{cells:[{text:'甲',sourceId:'a',quote:'甲负责接口。'},{text:'周五',sourceId:'b',quote:'交付时间是周五。'}]}]};
 assert.deepEqual(groundedVisual(table,context).rows,[['甲','周五']]);
 table.rows[0].cells[1].text='周四';assert.equal(groundedVisual(table,context),null);
 assert.equal(groundedVisual({kind:'scene',panels:[grid,table]},context),null);
 const rows=Array.from({length:9},()=>({cells:['甲'],sourceId:'a',quote:'甲负责接口。'}));assert.equal(groundedVisual({kind:'table',columns:['人'],rows},context).rows.length,9);
});
test('a single spoken sentence can stream a full visual afterwards; aliases resolve inside OpenUI props',async()=>{
 const speech=[],visuals=[],records=[{type:'sentence',text:'甲负责接口。',sourceIds:['T1']},{type:'ui',sourceIds:['T1'],code:'root = Table("负责人",["人"],[{cells:["甲"],sourceId:"T1",quote:"甲负责接口。"}])'},{type:'end'}];
 const answer=createSentenceAnswerer({api:'chat',key:'test',base:'https://example.test/v1',transport:async()=>Response.json({choices:[{finish_reason:'stop',message:{content:records.map(r=>JSON.stringify(r)).join('\n')}}]})});
 await answer({question:'画表，只用一句话',entries:[{id:'original-id',seq:1,payload:{text:'甲负责接口。',final:true,startMs:0,endMs:1}}],onSegment:s=>speech.push(s),onVisual:v=>visuals.push(v)});
 assert.equal(speech.length,1);assert.equal(visuals.length,1);assert.equal(visuals[0].board.rows[0].sourceId,'original-id');assert.deepEqual(visuals[0].sourceIds,['original-id']);
});
test('visuals pass the same current source gate as speech and do not create extra audio',async t=>{
 for(const changed of [false,true]){
  const store=new MeetingStore(),meeting=store.create();t.after(()=>store.close());let plays=0;
  const s=new MeetingSession(store,meeting.id,{streamAnswers:true,deferSpeechDuringAnswer:true,
   answerer:async({onSegment,onVisual})=>{await onSegment({text:'看这张表。',sourceIds:[]});await onVisual({type:'visual',sourceIds:['doc'],board:{kind:'table',columns:['状态'],rows:[{cells:['进行中'],sourceId:'doc',quote:'进行中'}]},externalSources:[{id:'doc',text:'进行中'}]});return {metrics:{}};},
   validateSources:async()=>!changed,segmentBoard:(s,c)=>groundedVisual(s.board,{...c,text:s.text,sourceIds:s.sourceIds}),
   player:async({onStart})=>{plays++;onStart();return {kind:'player_ack'};}});
  s.send({requestId:'ui-'+changed,text:'画表'});await s.current.done;
  assert.ok(plays<=1);if(!changed)assert.equal(plays,1);const visuals=s.events().filter(e=>e.type==='answer.visual');assert.equal(visuals.length,changed?0:1);
  if(!changed)assert.equal(s.events().find(e=>e.type==='answer.generated').payload.board.kind,'table');else assert.equal(s.current.status,'stopped');
 }
});
test('unverified visuals and stale queued callbacks never enter the camera; clearing removes composite data',()=>{
 const board=new MeetingBoard();const visual=groundedVisual({kind:'scene',panels:[grid,grid]},{text:'九九乘法表'});
 board.event({type:'answer.visual',payload:{board:visual}});assert.equal(board.value.kind,'scene');
 assert.deepEqual(board.snapshot({clearAnswer:true}).panels,[]);
 board.event({type:'context.reset',payload:{}});assert.equal(board.value.kind,'points');assert.equal(board.value.panels,undefined);
});
test('visual records cannot come before a spoken answer or after end',async()=>{
 const parser=new SentenceRecords(()=>{},{onVisual:()=>{}});
 await assert.rejects(()=>parser.push(JSON.stringify({type:'ui',sourceIds:[],code:'root = Grid("x","x*y",[1,1,9],[1,1,9],true)'})+'\n'));
});
