// Meeting preparation and knowledge packing for the realtime voice.
// The realtime model accepts at most ~4K characters of external knowledge per answer,
// so everything here is about choosing the few paragraphs that matter.

import {selectBriefEntries,stamp} from './standing-brief.mjs';

export function terms(value){
  const set=new Set(),text=String(value).toLowerCase();
  for(const part of text.match(/[a-z0-9]{2,}|[\p{Script=Han}]+/gu)||[]){
    if(/^[a-z0-9]/.test(part))set.add(part);else for(let i=0;i<part.length-1;i++)set.add(part.slice(i,i+2));
  }
  return set;
}
const overlap=(a,b)=>{let n=0;for(const t of a)if(b.has(t))n++;return n;};

function chunks(text,size=320){
  const out=[],paragraphs=String(text).split(/\n{1,}/).map(p=>p.trim()).filter(Boolean);
  let buffer='';
  for(const p of paragraphs){
    if(buffer&&buffer.length+p.length>size){out.push(buffer);buffer='';}
    if(p.length>size){for(let i=0;i<p.length;i+=size)out.push(p.slice(i,i+size));}else buffer+=(buffer?'\n':'')+p;
  }
  if(buffer)out.push(buffer);return out;
}

// Pick the most relevant paragraphs across sources within a character budget.
// Where a source came from, spoken plainly so the model can tell the user.
export function sourceLabel(source){
  switch(source?.origin){
    case 'feishu_meeting_document':return '本场关联文档';
    case 'feishu_meeting_context':return '本场会议信息（主题、参会人、聊天）';
    case 'feishu_knowledge':return '飞书知识库';
    // Snapshots are progress written by an owner or their Agent, not ontology content (user, 10-20).
    default:return source?.classification==='unconfirmed_snapshot'?'快照（负责人记的进展，未确认）':'公司本体';
  }
}
// Company data read from world-02, whether ontology content or a snapshot: counts as evidence for the guard.
export const fromWorld=source=>['公司本体','快照（负责人记的进展，未确认）'].includes(sourceLabel(source));
export function selectSnippets(sources,question,{budget=2200,perSource=900}={}){
  const query=terms(question),candidates=[];
  sources.forEach((source,index)=>{
    const titleScore=overlap(query,terms(source.title||''));
    chunks(source.text||'').forEach((text,position)=>candidates.push({index,source,text,position,score:overlap(query,terms(text))*2+titleScore+(position===0?0.5:0)}));
  });
  candidates.sort((a,b)=>b.score-a.score||a.index-b.index||a.position-b.position);
  const used=new Map();let total=0;const picked=[];
  for(const c of candidates){
    if(c.score<=0&&picked.length>=2)break;
    const so=used.get(c.index)||0;if(so+c.text.length>perSource||total+c.text.length>budget)continue;
    used.set(c.index,so+c.text.length);total+=c.text.length;picked.push(c);
  }
  const grouped=new Map();
  for(const c of picked.sort((a,b)=>a.index-b.index||a.position-b.position)){
    const g=grouped.get(c.index)||{title:'【'+sourceLabel(c.source)+'】'+(c.source.title||'资料'),parts:[]};g.parts.push(c.text);grouped.set(c.index,g);
  }
  return [...grouped.values()].map(g=>({title:g.title,content:g.parts.join('\n…\n')}));
}

export function recentTranscriptText(entries,{chars=1400}={}){
  const lines=[];let total=0;
  for(const e of [...entries].reverse()){
    const who=e.payload?.participantName||e.speaker||'';const text=e.payload?.text??e.text;if(!text)continue;
    const line=(who?who+'：':'')+text;if(total+line.length>chars)break;total+=line.length;lines.unshift(line);
  }
  return lines.join('\n');
}

// The knowledge pack sent with ChatRAGText. Total stays under the 4K-character limit.
// A standing brief older than this no longer counts as ontology evidence on its own.
export const briefFreshSec=900;
export function buildRagPack({question,transcript='',sources=[],anticipated=[],companyAvailable=true,meetingDocuments=0,lastHeard=null,standingBrief=null,now=Date.now(),limit=3700}){
  const items=[];
  if(transcript)items.push({title:'【会上刚才的讨论】最新在最后',content:transcript.slice(-1400)});
  // Lines of the standing brief that bear on this question; company data only while access is open.
  const ageSec=standingBrief?.refreshedAt?Math.max(0,Math.round((now-standingBrief.refreshedAt)/1000)):null;
  const briefLines=companyAvailable&&ageSec!=null&&ageSec<=briefFreshSec?selectBriefEntries(standingBrief,question,{budget:1000}):[];
  const live=sources.some(fromWorld);
  // The model's own context holds the whole planned reply; tell it what was actually heard.
  if(lastHeard)items.push({title:'【你上一轮被打断】',content:('上一轮回答「'+String(lastHeard.question||'').slice(0,40)+'」时被打断，对方只听到：'+(lastHeard.heard?'「'+lastHeard.heard+'」':'（几乎没听到）')).slice(0,300)+'。没说出的部分对方没有听到，追问时不要当作已经说过。'});
  // No ontology snippet at all (closed, failed or nothing matched): the realtime model must not fill the gap.
  if(!live&&!briefLines.length)items.push({title:'【重要：本次没有公司本体资料】',content:'这次没有取到任何公司本体资料。不要说任何公司的数字、比例、金额、人名、负责人、日期或进展，也不要说"本体里显示/记录了……"。被问到公司事实时，直接说"我这里没查到本体里的相关数据"，可以请对方补充资料或稍后再问。'});
  if(briefLines.length)items.push({title:'【常驻简报·公司本体】'+stamp(standingBrief.refreshedAt)+' 刷新',content:briefLines.join('\n')+(live?'':'\n（这次实时检索没取到本体资料，只能说上面写明的内容，没写的说没查到。）')});
  items.push({title:'【资料说明】',content:meetingDocuments?'本场读到'+meetingDocuments+'份关联文档，标为【本场关联文档】；标为【公司本体】的是公司本体资料，标为【快照】的是负责人记的进展（叫快照，不要说成本体），都不是本场文档。':'本场没有读到关联文档。下面标为【公司本体】的内容来自公司本体，不是本场文档。'});
  const companyCoverage=sources.find(source=>source.contextKind==='company')?.coverageNote;
  if(companyCoverage)items.push({title:'【本次公司取材范围】',content:companyCoverage});
  const prepared=matchAnticipated(anticipated,question).slice(0,2);
  if(prepared.length)items.push({title:'【会前准备的观点】',content:prepared.map(p=>'问：'+p.question+'\n答：'+p.answer).join('\n\n').slice(0,900)});
  if(!companyAvailable)items.push({title:'资料说明',content:'公司本体资料当前未开放给本场会议，只能依据会议讨论回答；涉及公司事实时要说明暂时无法核对。'});
  let used=JSON.stringify(items).length;
  for(const snippet of selectSnippets(sources,question,{budget:Math.max(600,limit-used-200)})){
    const size=JSON.stringify(snippet).length;if(used+size>limit)break;items.push(snippet);used+=size;
  }
  if(!items.length)items.push({title:'资料说明',content:'没有找到与问题相关的资料。'});
  items.push({title:'回答方式',content:'只回答本次问题，先给结论，100字以内。'+(live||briefLines.length?'上面写明的事实直接、肯定地说，不用"可能""大概"，顺带点出出处：定义、负责人、状态说"本体里……"；进展说"10-19 的快照里记的是……"，快照就叫快照，不说成"本体里显示"，也不说成已确认完成。取舍、优先级这类判断要说成"我的判断是……"，依据只用上面写明的；资料里没有的东西（例如没出现的项目名）不要说它属于哪个目标或战场。':'')});
  return items;
}

export function matchAnticipated(anticipated,question){
  const query=terms(question);
  return anticipated.map(a=>({...a,score:overlap(query,terms(a.question))})).filter(a=>a.score>=3).sort((a,b)=>b.score-a.score);
}

// Compact briefing for the realtime model's persona (system_role has a ~4K limit with speaking_style).
// With a standing brief, the persona carries the meeting header (≤500) plus the brief (≤2000) and its rule.
export const briefRule='【用法】下面常驻简报里，单元、目标、Mission 的定义、负责人、状态来自公司本体；标着「快照」的进展是负责人记的，说的时候叫快照（如"10-19 的快照里记的是……"），不说成本体。问到里面写明的，直接肯定地回答并点出出处和时间；简报和实时资料都没有的，才说没查到，不编。';
export function buildBriefing({title='',participants=[],documents=[],company='',standing=''}={},{chars=standing?2700:1600}={}){
  const parts=[];
  if(title)parts.push('本场会议：'+title);
  if(participants.length)parts.push('参会人：'+participants.slice(0,16).join('、'));
  parts.push(documents.length?'本场关联文档：'+documents.slice(0,4).map(d=>d.title+(d.summary?'（'+d.summary.slice(0,(standing?80:200))+'）':'')).join('；'):'本场关联文档：没有读到。');
  if(standing)return (parts.join('\n').slice(0,500)+'\n'+briefRule+'\n'+standing).slice(0,chars);
  if(company)parts.push('会前从公司本体预读的背景（不是本场文档）：'+company.slice(0,700));
  return parts.join('\n').slice(0,chars);
}

export const anticipateInstructions=`你在为一场公司高管会议做会前准备。根据会议主题、参会人、关联材料和公司资料，预判会上最可能问到 Nexus 的 8 个问题，并为每个问题写出高质量的答案。
- 答案像顶级咨询合伙人的口头回答：先给明确判断，再给一两个关键依据，60到140字的中文口语。
- 只依据给定资料；资料没有的事实不要编造，可以写"资料里没有X，需要会上确认"。
- 问题覆盖：本场议题的核心事实、关键风险与冲突、优先级取舍、下一步该定的事。
只返回 JSON：{"items":[{"question":"","answer":""}]}`;

export function createAnticipator({key,base,model='wangsu/gpt-6.1-sol',effort='medium',transport=fetch,timeoutMs=150000}={}){
  if(!key||!base)return null;
  const endpoint=new URL(base.replace(/\/?$/,'/')+'responses');
  return async({briefing,sources=[],signal})=>{
    const input='【会议信息】\n'+briefing+'\n\n【资料】\n'+sources.map((s,i)=>`[${i+1}] ${s.title}\n${String(s.text||'').slice(0,5000)}`).join('\n\n');
    const response=await transport(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(timeoutMs),...(signal?[signal]:[])]),headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify({model,store:false,stream:false,reasoning:{effort},max_output_tokens:8000,instructions:anticipateInstructions,input:[{role:'user',content:input.slice(0,60000)}]})});
    if(!response.ok)throw Object.assign(Error('Anticipator HTTP '+response.status),{code:'ANTICIPATE_HTTP_'+response.status});
    const result=await response.json();
    const raw=(result.output||[]).filter(x=>x.type==='message').flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join('');
    const json=JSON.parse(raw.slice(raw.indexOf('{'),raw.lastIndexOf('}')+1));
    return (json.items||[]).filter(i=>typeof i.question==='string'&&typeof i.answer==='string').slice(0,10).map(i=>({question:i.question.slice(0,120),answer:i.answer.slice(0,400)}));
  };
}
