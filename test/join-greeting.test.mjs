import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const script=readFileSync(new URL('../feishu-client/camera/join-greeting.js',import.meta.url),'utf8');
function browser({deliver=true}={}){
  let now=20000,tick;const state={joined:false,chat:false,self:true,draft:'',messages:[],enters:0,opens:0,privateChat:false};
  const location={pathname:'/w'},dataset={};
  const editor={dataset:{},getClientRects:()=>state.chat?[{}]:[],get textContent(){return state.draft;},focus(){},dispatchEvent(event){if(event.type==='keydown'){state.enters++;if(deliver){state.messages.push(state.draft);state.draft='';}}}};
  const leave={getClientRects:()=>state.joined?[{}]:[],getAttribute:()=>null,querySelector:q=>q.includes('CallEndFilled')?{}:null};
  // Feishu omits aria-expanded completely when this control is closed.
  const toggle={getClientRects:()=>state.joined?[{}]:[],getAttribute:()=>state.chat?'true':null,querySelector:q=>q.includes('ChatOutlined')?{}:null,click(){state.chat=true;state.opens++;}};
  const document={readyState:'complete',title:'CoAgent 会议测试 - Feishu',documentElement:{dataset},body:{get innerText(){return (state.self?'Nexus (Me)':'Other (Me)')+'\n'+state.messages.join('\n')+'\n'+state.draft;}},
    querySelectorAll(selector){if(selector==='button'||selector==='button[aria-expanded]')return selector==='button'?[leave,toggle]:[toggle];editor.dataset.text=state.privateChat?'Send messages to someone':'Send messages to CoAgent 会议测试';return [editor];},
    execCommand(command,unused,text){assert.equal(command,'insertText');state.draft=text;return true;}};
  runInNewContext(script,{document,location,Date:class extends Date{static now(){return now;}},KeyboardEvent:class{constructor(type){this.type=type;}},setInterval:fn=>{tick=fn;}});
  return {state,dataset,location,step(ms=1000){now+=ms;tick();},join(){location.pathname='/w/meeting/100000004';state.joined=true;tick();},leave(){location.pathname='/w';state.joined=false;tick();}};
}
test('Nexus introduces itself once after successful admission, and again after leaving and rejoining',()=>{
  const b=browser();assert.equal(b.state.enters,0);b.join();assert.equal(b.state.opens,1);assert.equal(b.state.enters,0);
  b.step();b.step();assert.equal(b.dataset.nexusJoinGreeting,'sent');assert.match(b.state.messages[0],/面向公司所有人的协同伙伴 Co-Agent/);
  for(let i=0;i<20;i++)b.step();assert.equal(b.state.enters,1);
  b.state.joined=false;b.step();b.state.joined=true;b.step();assert.equal(b.state.enters,1); // toolbar re-render is not re-admission
  b.leave();b.join();b.step();assert.equal(b.state.enters,2);
});
test('lobby, another account, private chat and a manual draft cannot receive or be overwritten by an introduction',()=>{
  const b=browser();b.location.pathname='/w/meeting/100000004';b.step();assert.equal(b.state.opens,0);
  b.state.self=false;b.join();b.step();assert.equal(b.state.opens,0);assert.equal(b.state.enters,0);
  b.state.self=true;b.join();b.state.privateChat=true;b.step();assert.equal(b.state.enters,0);
  b.state.privateChat=false;b.state.draft='尚未发送的人工草稿';b.step();assert.equal(b.state.draft,'尚未发送的人工草稿');assert.equal(b.state.enters,0);
  b.state.draft='';b.step();b.step();assert.equal(b.state.enters,1);
});
test('uncertain delivery never repeats Enter; a delayed receipt may still confirm the original send',()=>{
  const b=browser({deliver:false});b.join();b.step();assert.equal(b.state.enters,1);
  for(let i=0;i<20;i++)b.step();assert.equal(b.dataset.nexusJoinGreeting,'delivery_unconfirmed');assert.equal(b.state.enters,1);
  b.state.messages.push(b.state.draft);b.state.draft='';b.step();assert.equal(b.dataset.nexusJoinGreeting,'sent');assert.equal(b.state.enters,1);
});
