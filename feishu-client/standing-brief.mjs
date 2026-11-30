// Standing brief: a ~2000-character digest of the company ontology kept beside the realtime voice.
// Before the meeting it is built from the topic, participants and documents; during the meeting it is
// refreshed every few minutes from the latest discussion, and early when someone names an object that
// is not in it yet. Every line carries its source object, version and snapshot time, so the fast mouth
// can state ontology facts plainly and say where they come from.
import {terms} from './briefing.mjs';

// "TOKEN Hub" in speech is "TokenHub" in the ontology: compare names without case, spaces or separators.
const squash=v=>String(v||'').toLowerCase().replace(/[\s·._\-/&]+/g,'');
const named=(text,name)=>{const n=squash(name);return n.length>=3&&squash(text).includes(n);};
const overlap=(a,b)=>{let n=0;for(const t of a)if(b.has(t))n++;return n;};
const clip=(s,n)=>{const t=String(s||'').replace(/\s+/g,' ').trim();return t.length>n?t.slice(0,n-1)+'…':t;};
// Beijing time, spoken plainly: "10-19 20:34".
export const stamp=at=>{const d=new Date(new Date(at).getTime()+8*3600e3).toISOString();return d.slice(5,10)+' '+d.slice(11,16);};
const shortId=id=>String(id||'').slice(0,8);
const briefTypes=new Set(['Mission','PeriodGoal','ResponsibilityUnit']);
// Responsibility units are either battlefields (customer/market value) or capability domains (internal capability).
export const unitKind=kind=>kind==='battlefield'?'战场':'能力域';
const components=b=>(b?.blocks||[]).flatMap(x=>x.value?.components||x.components||[]);

// Objects named in a text (title match), skipping the ones already known. Short or generic titles need
// most of their terms to appear; "Agents" alone in a sentence does not pull in every Agents object.
export function mentionedObjects(catalog,text,known=new Set()){
  const said=terms(text),found=[];
  for(const item of catalog){
    if(known.has(item.object_id)||!item.title)continue;
    const own=terms(item.title);if(!own.size)continue;
    const hit=overlap(own,said);
    if(hit>=Math.min(4,own.size)&&hit/own.size>=0.5||item.object_type==='ResponsibilityUnit'&&named(text,item.title))found.push(item.object_id);
  }
  return found;
}

// Who is responsible, current lifecycle, the intended outcome and the latest unconfirmed snapshot.
export function entryFrom(object,{goalTitles=new Map(),units=new Map()}={}){
  const b=object.business||{},snap=object.records?.latest_state;
  const owner=(object.identity?.responsible?.principals||[]).map(p=>p.display_name).filter(Boolean).join('、');
  const comps=components(b);
  const goalId=(b.relations||[]).find(r=>r.field==='goal_ref')?.value?.object_id;
  const stateBlock=(snap?.blocks||[]).find(x=>x.id==='current_state');
  const progress=stateBlock?.value?.text||stateBlock?.text||'';
  const entries=(snap?.blocks||[]).find(x=>x.id==='progress')?.value?.components?.flatMap(c=>c.attributes?.entries||[])||[];
  const latestAt=entries.map(e=>e.at).filter(Boolean).sort().at(-1)||snap?.as_of||null;
  return {objectId:b.object_id,type:b.object_type,title:b.title||'',version:b.version,domainId:object.domain_id||b.domain_id||null,
    owner,status:object.records?.lifecycle?.display_name||'',goal:goalTitles.get(goalId)||'',unit:units.get(object.domain_id)?.title||'',unitKind:units.get(object.domain_id)?.kind||'',
    outcome:(comps.find(c=>c.type==='outcome')?.text||''),progress,progressAt:latestAt,snapshotId:snap?.object_id||null,snapshotVersion:snap?.version||null};
}

// One spoken-ready line per object, with where it comes from.
// A battlefield or capability domain: its DRI and this month's goal (or that none is recorded).
function unitLine(u,{ids=true}={}){
  const parts=[unitKind(u.unitKind)+'「'+clip(u.title,30)+'」',u.owner?'DRI '+u.owner:'DRI 本体未写'];
  parts.push(u.goal?'10 月目标：'+clip(u.goal.replace(/^[^：:]*10\s*月[：:]\s*/,''),56)+'（'+(u.goalStatus||'状态未写')+'）':'本体里没有 10 月目标');
  const source='出处：ResponsibilityUnit '+shortId(u.objectId)+'@v'+u.version+(u.goalId?'；PeriodGoal '+shortId(u.goalId)+'@v'+u.goalVersion:'');
  return '- '+parts.join('｜')+(ids?'〔'+source+'〕':'');
}
// ids:false (the persona copy) keeps only the snapshot time: the voice never reads object ids, and the
// per-answer pack and events still carry them in full.
export function entryLine(e,{progressChars=160,outcomeChars=70,ids=true}={}){
  if(e.type==='ResponsibilityUnit')return unitLine(e,{ids});
  const kind=e.type==='Mission'?'Mission':e.type==='PeriodGoal'?'10 月目标':e.type==='ResponsibilityUnit'?'战场':e.type||'对象';
  const parts=[kind+'「'+clip(e.title,48)+'」'];
  if(e.owner)parts.push('负责人'+e.owner);
  if(e.status)parts.push(e.status);
  if(e.unit&&e.type==='Mission')parts.push(unitKind(e.unitKind)+e.unit);
  if(e.outcome&&outcomeChars)parts.push('要达成：'+clip(e.outcome,outcomeChars));
  if(e.progress&&progressChars)parts.push('快照里的进展（'+stamp(e.progressAt)+'，负责人记的，未确认）：'+clip(e.progress,progressChars));
  const source='出处：'+(e.type||'对象')+' '+shortId(e.objectId)+'@v'+e.version+(e.snapshotId?'；快照 '+shortId(e.snapshotId)+'@v'+e.snapshotVersion+' '+stamp(e.progressAt):'');
  return '- '+parts.join('｜')+(ids?'〔'+source+'〕':e.snapshotId?'〔快照 '+stamp(e.progressAt)+'〕':'');
}

// Rank by the meeting's focus: topic/documents/discussion terms, participants who own the object,
// and objects named in the recent discussion.
export function rankEntries(entries,{focus='',participants=[],mentioned=new Set(),mentionedDomains=new Set()}={}){
  const q=terms(focus),people=new Set(participants.filter(Boolean));
  return entries.map(e=>{
    let score=overlap(q,terms(e.title+' '+e.goal+' '+e.unit))*2+overlap(q,terms(e.outcome+' '+e.progress.slice(0,300)))*0.2;
    if(e.owner&&e.owner.split('、').some(n=>people.has(n)))score+=6;
    if(mentioned.has(e.objectId))score+=10;
    if(e.domainId&&mentionedDomains.has(e.domainId))score+=4;
    return {...e,score};
  }).sort((a,b)=>b.score-a.score||String(a.title).localeCompare(String(b.title)));
}

// Fit the brief into the budget: every Mission first gets a short line (owner, status, source), then the
// most relevant ones are upgraded with outcome and latest progress while the budget allows.
const richer=[{progressChars:170,outcomeChars:50},{progressChars:110,outcomeChars:0},{progressChars:60,outcomeChars:0}];
export function renderBrief({units=[],goals=[],missions=[],discussion=[],refreshedAt,budget=2000,detailed=4}){
  const head='常驻简报（world-02，'+stamp(refreshedAt)+' 刷新；单元、目标、Mission 的定义、负责人、状态来自本体；「快照」是负责人或其 Agent 记的进展，未确认，引用时叫快照，不叫本体）';
  // Goals whose unit is not in the catalog still get a line of their own.
  const goalLines=goals.map(g=>'- '+(g.unit&&!String(g.title).startsWith(g.unit)?g.unit+'：':'')+clip(g.title,60)+'（'+(g.status||'状态未写')+'）');
  const ordered=[...units.filter(u=>u.unitKind==='battlefield'),...units.filter(u=>u.unitKind!=='battlefield')];
  const top=[head,...discussion,...(ordered.length?['战场与能力域（DRI 对整个单元负责；Mission 负责人只对自己那条 Mission 负责）：',...ordered.map(u=>unitLine(u,{ids:false}))]:[]),...(goalLines.length?['本月目标：',...goalLines]:[]),'本月 Mission（按与本场相关程度排序）：'];
  const lines=[],included=[];let used=top.join('\n').length;
  for(const m of missions){const line=entryLine(m,{progressChars:0,outcomeChars:0,ids:false});if(used+line.length+1>budget)break;lines.push(line);included.push(m.objectId);used+=line.length+1;}
  // Grow detail level by level, so every top Mission gets some progress before the first gets a lot.
  for(const o of [...richer].reverse())for(let i=0;i<Math.min(detailed,lines.length);i++){
    const line=entryLine(missions[i],{...o,ids:false}),extra=line.length-lines[i].length;if(extra>0&&used+extra<=budget){lines[i]=line;used+=extra;}
  }
  const omitted=missions.length-included.length;
  if(omitted>0)lines.push('（另有 '+omitted+' 个 Mission 未放进简报，问到时按实时检索回答）');
  return {text:[...top,...lines].join('\n'),included};
}

// What this meeting has talked about so far, from the merged transcript (Feishu captions with speaker
// names plus Volcano ASR, already reconciled by the session): ontology objects named and recent questions.
const asked=/[？?]\s*$|[吗呢么嘛][。！!，,]?\s*$|(怎么|为什么|为啥|是不是|能不能|有没有|多少|哪个|哪些|哪里|谁|什么时候|几号|进展到|卡在)/;
export function meetingQuestions(entries=[],{max=5,minChars=6,maxChars=60}={}){
  const out=[];
  for(const e of [...entries].reverse()){
    const p=e.payload||e;if(p.final===false)continue;
    // A Feishu/Volcano disagreement keeps only the Feishu text (named speaker, fuller sentence).
    const text=String(p.text||'').replace(/^\[同一时段转录存在差异[^\]]*\]\s*飞书：(.*?)；火山：.*$/s,'$1').trim();
    if(text.length<minChars||!asked.test(text))continue;
    if(out.some(q=>q.text===text))continue;
    out.unshift({who:p.participantName||'',text:clip(text,maxChars),at:Number.isFinite(p.endMs)&&p.endMs>1e12?p.endMs:null});
    if(out.length>=max)break;
  }
  return out;
}
export function discussionLines({mentioned=new Set(),catalog=[],questions=[],budget=420}={}){
  if(!mentioned.size&&!questions.length)return [];
  const kind=t=>t==='ResponsibilityUnit'?'战场':t==='PeriodGoal'?'目标':t;
  const topics=catalog.filter(i=>mentioned.has(i.object_id)).map(i=>kind(i.object_type)+'「'+clip(i.title,26)+'」');
  const lines=['本场到目前讨论过（来自会上转录，不是本体）：'];
  if(topics.length)lines.push('- 聊到：'+topics.slice(0,6).join('、'));
  if(questions.length)lines.push('- 提过的问题：'+questions.map(q=>(q.who?q.who+' ':'')+(q.at?stamp(q.at).slice(6)+' ':'')+'「'+q.text+'」').join('；'));
  let text=lines.join('\n');if(text.length>budget)text=text.slice(0,budget-1)+'…';
  return text.split('\n');
}

// Read the ontology and build the brief. Reuses objects fetched before when their version is unchanged
// and the snapshot is recent, so a refresh costs only the catalog read plus changed objects.
export async function buildStandingBrief({world,topic='',participants=[],documents=[],transcript='',entries=[],previous=null,clock=Date.now,budget=2000,objectTtlMs=240000,signal}={}){
  const catalog=await world.list(signal);
  const goalsRaw=catalog.filter(i=>i.object_type==='PeriodGoal'),missionsRaw=catalog.filter(i=>i.object_type==='Mission').slice(0,24);
  const unitsRaw=catalog.filter(i=>i.object_type==='ResponsibilityUnit').slice(0,20);
  const goalTitles=new Map(goalsRaw.map(i=>[i.object_id,i.title]));
  const cache=previous?.objects||new Map(),objects=new Map();
  await Promise.all([...missionsRaw,...unitsRaw].map(async item=>{
    const old=cache.get(item.object_id);
    if(old&&old.version===item.version&&clock()-old.at<objectTtlMs){objects.set(item.object_id,old);return;}
    try{const o=await world.get('/v1/world/objects/'+item.object_id,signal);objects.set(item.object_id,{version:item.version,at:clock(),object:{...o,domain_id:item.domain_id}});}
    catch(error){if(error?.name==='AbortError')throw error;if(old)objects.set(item.object_id,old);}
  }));
  const unitInfo=unitsRaw.map(item=>{const o=objects.get(item.object_id)?.object;
    const goal=goalsRaw.find(g=>g.domain_id===item.domain_id);
    return {objectId:item.object_id,type:'ResponsibilityUnit',title:item.title,version:item.version,domainId:item.domain_id,
      unitKind:o?.business?.attributes?.unit_kind||'',owner:(o?.identity?.responsible?.principals||[]).map(p=>p.display_name).filter(Boolean).join('、'),
      goal:goal?.title||'',goalStatus:goal?.lifecycle?.display_name||'',goalId:goal?.object_id||null,goalVersion:goal?.version||null,
      status:'',outcome:'',progress:'',progressAt:null,snapshotId:null,unit:item.title};});
  const unitNames=new Map(unitInfo.map(u=>[u.domainId,{title:u.title,kind:u.unitKind}]));
  const missions=missionsRaw.map(item=>objects.get(item.object_id)?entryFrom(objects.get(item.object_id).object,{goalTitles,units:unitNames})
    :{objectId:item.object_id,type:'Mission',title:item.title,version:item.version,domainId:item.domain_id,status:item.lifecycle?.display_name||'',owner:'',goal:'',unit:unitNames.get(item.domain_id)?.title||'',unitKind:unitNames.get(item.domain_id)?.kind||'',outcome:'',progress:'',progressAt:null,snapshotId:null});
  const goals=goalsRaw.filter(i=>!unitInfo.some(u=>u.domainId===i.domain_id)).map(i=>({objectId:i.object_id,type:'PeriodGoal',title:i.title,version:i.version,status:i.lifecycle?.display_name||'',unit:'',owner:'',goal:'',outcome:'',progress:'',progressAt:null,snapshotId:null}));
  const named=catalog.filter(i=>briefTypes.has(i.object_type));
  // Topics accumulate over the meeting: once named, an object stays in "聊到" and keeps its rank boost.
  const mentioned=new Set([...(previous?.mentioned||[]),...mentionedObjects(named,transcript)].filter(id=>named.some(i=>i.object_id===id)));
  const mentionedDomains=new Set(named.filter(i=>mentioned.has(i.object_id)&&i.object_type!=='Mission').map(i=>i.domain_id).filter(Boolean));
  const focus=[topic,...documents.map(d=>d.title||''),transcript].join(' ');
  const ranked=rankEntries(missions,{focus,participants,mentioned,mentionedDomains});
  const refreshedAt=clock();
  const discussion=discussionLines({mentioned,catalog:named,questions:meetingQuestions(entries)});
  const {text,included}=renderBrief({units:unitInfo,goals,missions:ranked,discussion,refreshedAt,budget});
  return {text,refreshedAt,entries:[...ranked.filter(m=>included.includes(m.objectId)),...unitInfo,...goals],all:[...unitInfo,...goals,...ranked],detailed:new Set(included.slice(0,4)),objects,catalog:named,mentioned:new Set(mentioned)};
}

// Someone named a battlefield, goal or Mission the brief does not cover in detail yet: refresh early.
export function needsEarlyRefresh(brief,transcript){
  if(!brief?.catalog)return [];
  const known=new Set([...brief.mentioned,...brief.detailed]);
  return mentionedObjects(brief.catalog,transcript,known);
}

const broadQuestion=/公司|本月|这个月|十月|10\s*月|最重要|重点|所有|全部|每个|每件|各个|哪些|战场|能力域|domain|battlefield|负责人|谁负责|DRI|整体|进展/i;
// The few brief lines that bear on this question, for the per-answer knowledge pack.
export function selectBriefEntries(brief,question,{budget=1000,max=3}={}){
  if(!brief?.entries?.length)return [];
  const q=terms(question);
  const scored=brief.entries.map(e=>({e,score:overlap(q,terms(e.title+' '+e.owner+' '+e.goal+' '+e.unit))*2+overlap(q,terms(e.outcome+' '+e.progress))*0.3
      +(named(question,e.title)?6:0)+(e.type!=='ResponsibilityUnit'&&named(question,e.unit)?2:0)}))
    .filter(x=>x.score>=2).sort((a,b)=>b.score-a.score).slice(0,max);
  // A company-wide question ("这个月最重要的事""每个战场谁负责") matches no single object: give the unit overview.
  if(!scored.length&&broadQuestion.test(question)){
    const units=brief.entries.filter(e=>e.type==='ResponsibilityUnit'),out=[];let used=0;
    for(const u of [...units.filter(u=>u.unitKind==='battlefield'),...units.filter(u=>u.unitKind!=='battlefield')]){const line=entryLine(u);if(used+line.length>budget)break;out.push(line);used+=line.length;}
    return out;
  }
  const out=[];let used=0;
  for(const {e} of scored){const line=entryLine(e,{progressChars:260,outcomeChars:90});if(used+line.length>budget)continue;out.push(line);used+=line.length;}
  return out;
}

// Seconds since the brief was last refreshed (null before the first one).
export const briefAgeSec=(brief,now=Date.now())=>brief?.refreshedAt?Math.max(0,Math.round((now-brief.refreshedAt)/1000)):null;

// Every unit and every Mission of the month as one source, for tables and charts drawn from the brief
// ("各战场有几个 Mission"): the persona copy may leave Missions out for length, this never does.
export function briefSource(brief){
  if(!brief?.all?.length)return null;
  const lines=brief.all.map(e=>entryLine(e,{progressChars:e.type==='Mission'?80:0,outcomeChars:0}));
  return {id:'standing-brief:'+brief.refreshedAt,origin:'world_context',classification:'standing_brief',title:'常驻简报全量清单（公司本体，'+stamp(brief.refreshedAt)+' 刷新）',
    text:'本月全部战场、能力域与 Mission（Mission 共 '+brief.all.filter(e=>e.type==='Mission').length+' 个；没有列出的就是本体里没有）：\n'+lines.join('\n')};
}
