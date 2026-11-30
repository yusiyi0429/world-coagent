import test from 'node:test';
import assert from 'node:assert/strict';
import {createAnswerer} from '../server/model.mjs';
import {createMeetingKeyPrompts} from '../feishu-client/key-prompts.mjs';
import {MeetingBoard} from '../feishu-client/board.mjs';

const entry={id:'meeting-turn-one',seq:1,payload:{final:true,startMs:Date.parse('2026-11-02T08:00:00Z'),
  text:'接口交付还卡在跨团队输入，这个会影响本周排期。'}};
const source={id:'actual-company-source@3',contextKind:'company',title:'跨人接口依赖',retrievedAt:'2026-11-02T08:01:00Z',
  text:'截至2026-11-02T07:55:00Z，于甲的接口交付依赖刘乙的字段说明；该说明仍待负责人确认。'};
const proposal={text:'接口排期依赖尚未确认的字段说明，需要双方先对齐输入和日期。',meetingSourceId:entry.id,
  evidence:[{sourceId:source.id,quote:source.text}]};

function setup({prompt=proposal}={}){
  let now=100000,modelCalls=0,reads=0,revalidations=0;
  const state={allowed:true,busy:false,meetingId:'synthetic-current-meeting',audienceVersion:1,entries:[entry]};
  const board=new MeetingBoard(),shown=[];
  const model=createAnswerer({key:'synthetic-key',base:'http://localhost/',transport:async(_url,options)=>{
    modelCalls++;const input=JSON.parse(JSON.parse(options.body).messages.at(-1).content);
    assert.equal(input.meetingTranscript[0].sourceId,entry.id);
    assert.ok(JSON.stringify(input.companySources).includes('刘乙'));
    assert.ok(JSON.stringify(input.companySources).includes('2026-11-02T07:55:00Z'));
    return Response.json({choices:[{message:{content:JSON.stringify({prompt})}}]});
  }});
  const options={snapshot:()=>state,clock:()=>now,retrieve:async()=>{reads++;return[source];},
    revalidate:async()=>{revalidations++;return true;},decide:args=>model.keyPrompt(args),
    present:value=>{if(value){shown.push(value);board.set({label:'议题提示',points:[{text:value.text}]});}}};
  return{state,options,board,shown,tick:createMeetingKeyPrompts(options),later(){now+=60000;},
    counts:()=>({modelCalls,reads,revalidations})};
}

test('an unaddressed meeting blocker can produce one short sourced prompt through the existing tick',async()=>{
  const c=setup();assert.ok(!entry.payload.text.includes('Nexus'));
  assert.equal((await c.tick()).status,'shown');
  assert.equal(c.board.value.points[0].text,proposal.text);
  assert.equal(c.shown[0].evidence[0].sourceId,source.id);
  assert.equal(c.shown[0].evidence[0].retrievedAt,source.retrievedAt);
  assert.deepEqual(c.counts(),{modelCalls:1,reads:1,revalidations:1});
  assert.equal((await c.tick()).status,'idle');
  c.state.entries=[entry,{...entry,id:'new-meeting-turn'}];
  assert.equal((await c.tick()).status,'idle'); // No new model call within one minute.
  c.later();assert.equal((await c.tick()).status,'duplicate');assert.equal(c.shown.length,1);
});

test('disabled or busy meetings do not read or call a model; ordinary discussion stays quiet',async()=>{
  const c=setup({prompt:null});c.state.allowed=false;
  assert.equal((await c.tick()).status,'disabled');
  c.state.allowed=true;c.state.busy=true;assert.equal((await c.tick()).status,'idle');
  assert.equal(c.counts().reads,0);
  c.state.busy=false;assert.equal((await c.tick()).status,'quiet');assert.equal(c.shown.length,0);
});

test('a critical prompt without exact company evidence or a real meeting source is suppressed',async()=>{
  for(const prompt of [{...proposal,evidence:[{sourceId:source.id,quote:'An invented statement with no source.'}]},
    {...proposal,meetingSourceId:'invented-turn'},{...proposal,evidence:[]}]){
    const c=setup({prompt});assert.equal((await c.tick()).status,'quiet');assert.equal(c.shown.length,0);
  }
});

test('stale facts, changed audience, moved discussion and an active answer prevent display',async()=>{
  for(const change of ['source','audience','discussion','busy']){
    const c=setup();c.options.revalidate=async()=>{
      if(change==='audience')c.state.audienceVersion++;
      if(change==='discussion')c.state.entries=[{...entry,id:'corrected-turn'}];
      if(change==='busy')c.state.busy=true;
      return change!=='source';
    };
    const tick=createMeetingKeyPrompts(c.options);
    assert.equal((await tick()).status,change==='source'?'source_changed':'context_changed');
    assert.equal(c.shown.length,0);
  }
});
