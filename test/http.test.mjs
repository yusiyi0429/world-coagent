import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../server/main.mjs';

async function app(t,options={}){
  const value=createApp(options);await new Promise(resolve=>value.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+value.server.address().port;
  t.after(async()=>{await new Promise(resolve=>value.server.close(resolve));value.store.close();});
  return {...value,base};
}
const post=(body,extra={})=>({method:'POST',headers:{'Content-Type':'application/json',...extra},body:JSON.stringify(body)});

test('controller saves separate meetings and exports unconfirmed records without creating a bot',async t=>{
  const {base}=await app(t);
  const response=await fetch(base+'/api/meetings',post({title:'公开内容测试',meetingUrl:'https://meet.google.com/abc-defg-hij'}));
  assert.equal(response.status,201);const meeting=await response.json();
  const snapshot=await (await fetch(base+'/api/meetings/'+meeting.id)).json();
  assert.equal(snapshot.connection,'not_connected');
  const blocked=await fetch(base+'/api/meetings/'+meeting.id+'/question-start',post({participantId:'1'}));
  assert.equal(blocked.status,409);
  const exported=await(await fetch(base+'/api/meetings/'+meeting.id+'/export')).json();
  assert.equal(exported.reviewStatus,'unconfirmed');assert.equal(exported.events.length,1);
});

test('cross-origin writes and arbitrary meeting URLs are rejected',async t=>{
  const {base}=await app(t);
  assert.equal((await fetch(base+'/api/meetings',post({title:'test'},{Origin:'https://unrelated.example'}))).status,403);
  assert.equal((await fetch(base+'/api/meetings',post({meetingUrl:'https://unrelated.example'}))).status,400);
  assert.equal((await fetch(base+'/api/meetings',{method:'POST',body:'{}'})).status,415);
  assert.deepEqual((await(await fetch(base+'/api/meetings')).json()).meetings,[]);
});

test('context reset clears visible exports and rejects a question posted with the old context',async t=>{
  const {base,runtime}=await app(t);
  const m=await(await fetch(base+'/api/meetings',post({meetingUrl:'https://meet.google.com/abc-defg-hij'}))).json();
  const session=runtime.sessionFor(m.id);session.transcript({participantId:'1',text:'不应再使用的旧发言',startMs:1,endMs:2});
  const before=session.context.id;
  const reset=await fetch(base+'/api/meetings/'+m.id+'/context-reset',post({contextId:before}));assert.equal(reset.status,200);
  const cleared=await reset.json();assert.deepEqual(cleared.transcript,[]);assert.equal(cleared.current,null);
  const stale=await fetch(base+'/api/meetings/'+m.id+'/send',post({contextId:before,requestId:'stale',text:'旧提问'}));assert.equal(stale.status,409);
  const exported=await(await fetch(base+'/api/meetings/'+m.id+'/export')).text();assert.equal(exported.includes('不应再使用的旧发言'),false);
});

test('compact control snapshot omits obsolete transcript revisions but preserves cited text and current transcript',async t=>{
  const {base,runtime}=await app(t);const m=await(await fetch(base+'/api/meetings',post({meetingUrl:'https://meet.google.com/abc-defg-hij'}))).json();const session=runtime.sessionFor(m.id);
  let previous;
  for(let i=0;i<250;i++)previous=session.transcript({participantId:'1',text:'较长的实时转录'.repeat(40)+i,startMs:1,endMs:2,revisionOf:previous?.id,final:i===249});
  const cited=session.events().find(e=>e.type==='transcript.entry');session.append('answer.generated',{answerId:'a',text:'这是已引用过的回答',sourceIds:[cited.id]});
  const full=await(await fetch(base+'/api/meetings/'+m.id)).text(),compact=await(await fetch(base+'/api/meetings/'+m.id+'?view=control')).text(),j=JSON.parse(compact);
  assert.ok(compact.length<full.length/20);assert.equal(j.transcript.length,1);assert.equal(j.transcript[0].id,previous.id);
  assert.equal(j.events.find(e=>e.id===cited.id).payload.text,cited.payload.text);
  assert.equal(j.events.filter(e=>e.type==='transcript.entry').length,1);
  const exported=await(await fetch(base+'/api/meetings/'+m.id+'/export')).json();assert.equal(exported.events.filter(e=>e.type==='transcript.entry').length,250);
});

test('public binding requires authentication for records and exports',async t=>{
  const token='test-only-credential-at-least-32-characters';
  const {base}=await app(t,{localOnly:false,token});
  assert.equal((await fetch(base+'/api/meetings')).status,401);
  assert.equal((await fetch(base+'/api/login',post({token:'wrong'}))).status,401);
  const login=await fetch(base+'/api/login',post({token}));assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie');assert.match(cookie,/HttpOnly/);assert.match(cookie,/Secure/);assert.match(cookie,/SameSite=Strict/);
  assert.equal((await fetch(base+'/api/meetings',{headers:{cookie:cookie.split(';')[0]}})).status,200);
  assert.equal((await fetch(base+'/api/meetings')).status,401);
});
