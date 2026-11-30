import {randomBytes} from 'node:crypto';
// LangSmith trajectory tracing for Nexus (Thread / Turn / Span), following the shared naming rules:
//   Thread = one meeting instance (thread_id, uuid7, carried by every run)
//   root   = one attempt of one question  turn:{logical_turn_id}#a{attempt}
//   agent:nexus-meeting > model:* / retrieve:* / tool:*
// Metadata uses only thread_id, logical_turn_id, attempt, scope, agent_role and ls_*.
// Tokens and latency are only what the services really returned; the first token is the first
// real audio packet from the realtime model, never an estimate.
//
// It is built from the agent's events, so the answer path never waits on it. Uploads run in the
// background with a short timeout, no retries and a small memory cap; after repeated failures it
// pauses and drops instead of piling up. No key, or LANGSMITH_TRACING != "true": nothing is loaded.

export function uuid7(now=Date.now()){
  const b=randomBytes(16),ms=BigInt(now);
  for(let i=0;i<6;i++)b[i]=Number((ms>>BigInt(8*(5-i)))&0xffn);
  b[6]=(b[6]&0x0f)|0x70;b[8]=(b[8]&0x3f)|0x80;
  const h=b.toString('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}

export function tracingConfig(env={}){
  const apiKey=String(env.LANGSMITH_API_KEY||'').trim();
  if(env.LANGSMITH_TRACING!=='true'||!apiKey)return null;
  const apiUrl=String(env.LANGSMITH_ENDPOINT||'https://api.smith.langchain.com').replace(/\/+$/,'');
  if(!/^https:\/\/([a-z0-9-]+\.)*smith\.langchain\.com$/.test(apiUrl))throw Error('Invalid LangSmith endpoint');
  return {apiKey,apiUrl,project:String(env.LANGSMITH_PROJECT||'nexus-meeting').slice(0,100)};
}

const FAST={name:'model:volcengine/doubao-realtime',provider:'volcengine',model:'doubao-realtime',role:'fast_mouth'};
export function modelRun(model){
  const id=String(model||'');
  if(/qwen/i.test(id))return {name:'model:aliyun/'+id.split('/').pop(),provider:'aliyun',model:id.split('/').pop(),role:'visual'};
  return {name:'model:tokenhub/'+id.split('/').pop(),provider:'tokenhub',model:id.split('/').pop(),role:'slow_brain'};
}
const WORLD='retrieve:world-02',MATERIALS='retrieve:meeting-materials',CHAT='tool:feishu-chat-post';
const retrieverFor=source=>String(source?.origin||'').startsWith('feishu_')?MATERIALS:WORLD;

// Bounded copies: long strings are cut, deep or wide structures are trimmed.
export function clip(value,max=50000,depth=0){
  if(typeof value==='string')return value.length>max?value.slice(0,max)+`…[+${value.length-max}]`:value;
  if(value==null||typeof value!=='object')return value;
  if(depth>6)return '[depth]';
  if(Array.isArray(value))return value.slice(0,60).map(v=>clip(v,max,depth+1));
  return Object.fromEntries(Object.entries(value).slice(0,60).map(([k,v])=>[k,clip(v,max,depth+1)]));
}
// Responses API and chat-completions usage → LangSmith usage_metadata; null when the service sent none.
export function usageMetadata(u){
  if(!u||typeof u!=='object')return null;
  const input=u.input_tokens??u.prompt_tokens,output=u.output_tokens??u.completion_tokens;
  if(!Number.isFinite(input)&&!Number.isFinite(output))return null;
  const out={input_tokens:input??0,output_tokens:output??0,total_tokens:u.total_tokens??((input??0)+(output??0))};
  const cached=u.input_tokens_details?.cached_tokens??u.prompt_tokens_details?.cached_tokens;
  const reasoning=u.output_tokens_details?.reasoning_tokens??u.completion_tokens_details?.reasoning_tokens;
  if(Number.isFinite(cached))out.input_token_details={cache_read:cached};
  if(Number.isFinite(reasoning))out.output_token_details={reasoning};
  return out;
}

export class TurnTracer {
  constructor({client,RunTree,project,clock=Date.now,timers={setTimeout,clearTimeout},maxOpenTurns=12,turnTimeoutMs=240000,pauseAfterFailures=3,pauseMs=60000,retryWindowMs=30000}){
    Object.assign(this,{client,RunTree,project,clock,timers,maxOpenTurns,turnTimeoutMs,pauseAfterFailures,pauseMs,retryWindowMs});
    this.turns=new Map();this.childTurns=new Map();this.threadId=uuid7(clock());this.retry=null;
    this.stats={turns:0,runs:0,dropped:0,failures:0,consecutiveFailures:0,pausedUntil:0,lastError:null};
  }
  // ---------- network health (used by the wrapped fetch) ----------
  paused(){return this.clock()<this.stats.pausedUntil;}
  sent(ok,error){
    if(ok){this.stats.consecutiveFailures=0;return;}
    this.stats.failures++;this.stats.consecutiveFailures++;this.stats.lastError=String(error||'').slice(0,120);
    if(this.stats.consecutiveFailures>=this.pauseAfterFailures){this.stats.pausedUntil=this.clock()+this.pauseMs;this.stats.consecutiveFailures=0;}
  }
  newThread(){this.threadId=uuid7(this.clock());this.retry=null;return this.threadId;}

  // ---------- runs ----------
  meta(t,role,extra={}){return {thread_id:t.threadId,logical_turn_id:t.logicalId,attempt:t.attempt,scope:'meeting',agent_role:role,...extra};}
  run(parent,t,{name,type='chain',role,inputs={},ls={},start}){
    const config={name,run_type:type,inputs:clip(inputs),start_time:start??this.clock(),metadata:this.meta(t,role,ls),project_name:this.project,client:this.client,tracingEnabled:true};
    const run=parent?parent.createChild(config):new this.RunTree({...config,id:uuid7(config.start_time)});
    this.stats.runs++;return run;
  }
  post(run){run.posted=true;try{run.postRun().catch(()=>{});}catch{}}
  // Runs posted at start get an update; spans created locally (model calls) are sent once, complete,
  // because LangSmith drops an update for a run it never received.
  async finish(run,outputs,error){
    if(!run||run.ended)return;run.ended=true;
    try{await run.end(clip(outputs||{}),error?String(error).slice(0,300):undefined,this.clock());if(run.posted)await run.patchRun().catch(()=>{});else this.post(run);}catch{}
  }
  // A leaf span is sent once, complete.
  leaf(parent,t,spec,outputs,error,end){
    try{const run=this.run(parent,t,spec);run.end(clip(outputs||{}),error?String(error).slice(0,300):undefined,end??this.clock()).then(()=>this.post(run)).catch(()=>{});return run;}catch{return null;}
  }

  onEvent(type,p={}){try{this.handle(type,p);}catch{}}
  turnOf(id){return this.turns.get(id)||this.turns.get(this.childTurns.get(id));}
  handle(type,p){
    if(type==='question.accepted')return this.start(p);
    const t=this.turnOf(p.answerId);if(!t)return;
    const child=this.childTurns.has(p.answerId);
    switch(type){
      case 'answer.context':{
        const r=p.retrieval;
        if(r&&r.startedAt!=null){
          const groups=new Map([[WORLD,[]],[MATERIALS,[]]]);for(const s of p.sources||[])groups.get(retrieverFor(s)).push(s);
          for(const [name,docs] of groups){
            this.leaf(t.agent,t,{name,type:'retriever',role:'retriever',inputs:{query:t.question},start:r.startedAt},
              {documents:docs.map(s=>({page_content:String(s.text||'').slice(0,4000),metadata:{id:s.id,title:s.title,origin:s.origin}})),prefetched:Boolean(r.prefetched),timed_out:Boolean(r.timedOut)},null,r.endedAt);
          }
        }
        t.fast=this.run(t.agent,t,{name:FAST.name,type:'llm',role:FAST.role,inputs:{question:t.question,rag_items:p.items||[]},ls:{ls_provider:FAST.provider,ls_model_name:FAST.model,ls_model_type:'chat'}});
        return;
      }
      case 'answer.first_packet':{
        const run=child?t.supplement:t.fast;
        if(run&&!run.firstPacket){run.firstPacket=true;run.addEvent({name:'new_token',time:new Date(this.clock()).toISOString()});}
        return;
      }
      case 'answer.generated':
        if(child)return;
        t.answer=p.text;t.interrupted=Boolean(p.interrupted);
        this.finish(t.fast,{text:p.text,...(p.interrupted?{interrupted:true,full_text:p.fullText,reason:p.reason}:{})});t.fastDone=true;return this.maybeEnd(t);
      case 'answer.failed':
        if(child){this.finish(t.supplement,{},p.code);t.slowDone=true;return this.maybeEnd(t);}
        t.error=p.code;this.finish(t.fast,{},p.code);t.fastDone=true;return this.maybeEnd(t);
      case 'answer.superseded':
        if(child){this.finish(t.supplement,{superseded:p.reason});t.slowDone=true;return this.maybeEnd(t);}
        t.superseded=p.reason;if(p.reason==='question_continued')this.retry={logicalId:t.logicalId,attempt:t.attempt,at:this.clock()};
        return this.end(t,{superseded:p.reason});
      case 'answer.stopped':return this.end(t,{stopped:p.reason});
      case 'slow.started':t.slowDone=false;t.slowStart=this.clock();return;
      case 'slow.trace':t.slowTrace=p;return;
      case 'slow.finished':case 'slow.failed':{
        const spec=modelRun(t.slowTrace?.model||p.model?.model);
        const tr=t.slowTrace||{},usage=usageMetadata(tr.usage);
        const outputs=type==='slow.finished'?{...(tr.output||{supplement:p.supplement}),...(usage?{usage_metadata:usage}:{})}:{};
        this.leaf(t.agent,t,{name:spec.name,type:'llm',role:spec.role,start:t.slowStart,inputs:{instructions:tr.instructions,input:tr.input,effort:tr.effort},ls:{ls_provider:spec.provider,ls_model_name:spec.model,ls_model_type:'chat'}},outputs,type==='slow.failed'?p.code:null);
        t.slowOutput=tr.output;t.slowRecorded=true;
        if(type==='slow.failed'||!p.supplement)t.slowDone=true;
        // The chat post for this answer is emitted right after; let it land before the turn closes.
        return queueMicrotask(()=>this.maybeEnd(t));
      }
      case 'chat.posted':case 'chat.failed':
        this.leaf(t.agent,t,{name:CHAT,type:'tool',role:'tool',inputs:{text:t.slowOutput?.chat||'',question:t.question}},type==='chat.posted'?{ok:true,chars:p.chars}:{},type==='chat.failed'?p.code:null);return;
      case 'supplement.started':
        this.childTurns.set(p.turnId,t.answerId);
        t.supplement=this.run(t.agent,t,{name:FAST.name,type:'llm',role:FAST.role,inputs:{supplement:p.text},ls:{ls_provider:FAST.provider,ls_model_name:FAST.model,ls_model_type:'chat'}});return;
      case 'answer.supplement_spoken':
        t.supplementText=p.text;
        if(t.supplement)this.finish(t.supplement,{text:p.text,...(p.interrupted?{interrupted:true,full_text:p.fullText}:{}),...(p.fallback?{fallback_tts:true}:{})});
        t.slowDone=true;return this.maybeEnd(t);
      case 'slow.dropped':t.slowDone=true;t.slowDropped=p.reason;return this.maybeEnd(t);
      case 'visual.started':t.visualStart=this.clock();t.visualOpen=true;return;
      case 'visual.trace':case 'visual.failed':{
        if(!t.visualOpen)return;
        const tr=type==='visual.trace'?p:{},spec=modelRun(tr.model||'qwen'),usage=usageMetadata(tr.usage);
        this.leaf(t.agent,t,{name:spec.name,type:'llm',role:spec.role,start:t.visualStart,inputs:{instructions:tr.instructions,input:tr.input},ls:{ls_provider:spec.provider,ls_model_name:spec.model,ls_model_type:'chat'}},
          type==='visual.trace'?{board:tr.board??null,...(usage?{usage_metadata:usage}:{})}:{},type==='visual.failed'?p.code:null);
        t.visualOpen=false;return this.maybeEnd(t);
      }
    }
  }
  start(p){
    if(p.kind==='wake')return;
    if(this.paused()){this.stats.dropped++;return;}
    while(this.turns.size>=this.maxOpenTurns)this.end(this.turns.values().next().value,{closed:'too_many_open_turns'});
    const now=this.clock(),again=this.retry&&now-this.retry.at<=this.retryWindowMs;
    const t={answerId:p.answerId,question:p.question,threadId:this.threadId,logicalId:again?this.retry.logicalId:uuid7(now),attempt:again?this.retry.attempt+1:1,fastDone:false,slowDone:true,visualOpen:false};
    this.retry=null;
    t.root=this.run(null,t,{name:`turn:${t.logicalId}#a${t.attempt}`,role:'meeting_coagent',inputs:{question:p.question}});
    t.agent=this.run(t.root,t,{name:'agent:nexus-meeting',role:'meeting_coagent',inputs:{question:p.question}});
    this.post(t.root);this.post(t.agent);
    t.timer=this.timers.setTimeout(()=>this.end(t,{closed:'timeout'}),this.turnTimeoutMs);t.timer?.unref?.();
    this.turns.set(p.answerId,t);this.stats.turns++;
  }
  maybeEnd(t){if(t.fastDone&&t.slowDone&&!t.visualOpen)this.end(t);}
  end(t,extra={}){
    if(!t||!this.turns.has(t.answerId))return;
    this.turns.delete(t.answerId);this.timers.clearTimeout(t.timer);
    for(const [k,v] of this.childTurns)if(v===t.answerId)this.childTurns.delete(k);
    const open=[t.fast,t.supplement].filter(r=>r&&!r.ended);
    for(const r of open)this.finish(r,extra);
    // A slow brain still thinking when the turn closes was cancelled with it; keep its time on the trace.
    if(t.slowStart!=null&&!t.slowRecorded){const spec=modelRun('gpt-6.1-sol');this.leaf(t.agent,t,{name:spec.name,type:'llm',role:spec.role,start:t.slowStart,inputs:{},ls:{ls_provider:spec.provider,ls_model_name:spec.model,ls_model_type:'chat'}},{cancelled:true,...extra});}
    const outputs={answer:t.answer??'',...(t.interrupted?{interrupted:true}:{}),...(t.supplementText?{supplement:t.supplementText}:{}),...(t.slowDropped?{supplement_dropped:t.slowDropped}:{}),...extra};
    const error=t.error||null;
    this.finish(t.agent,outputs,error).then(()=>this.finish(t.root,outputs,error));
  }
  state(){return {enabled:true,project:this.project,threadId:this.threadId,openTurns:this.turns.size,turns:this.stats.turns,runs:this.stats.runs,dropped:this.stats.dropped,failures:this.stats.failures,paused:this.paused(),lastError:this.stats.lastError};}
  async close(ms=2000){
    for(const t of [...this.turns.values()])this.end(t,{closed:'shutdown'});
    await Promise.race([this.client.awaitPendingTraceBatches?.().catch(()=>{}),new Promise(r=>{const x=setTimeout(r,ms);x.unref?.();})]);
  }
}

// Returns null when tracing is off. Loads the langsmith package only when it is on.
export async function createTracer(env,{fetch:baseFetch=fetch,timeoutMs=5000,maxQueueBytes=8*1024*1024,load=()=>import('langsmith'),...options}={}){
  const config=tracingConfig(env);if(!config)return null;
  const {Client,RunTree}=await load();
  let tracer;
  // Every upload goes through here: bounded time, health accounting, and an immediate drop while paused.
  const guarded=async(url,init={})=>{
    if(tracer?.paused())throw Object.assign(Error('LangSmith paused after failures'),{status:503});
    try{
      const response=await baseFetch(url,{...init,signal:init.signal?AbortSignal.any([init.signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs)});
      tracer?.sent(response.ok||response.status===409,'HTTP '+response.status);return response;
    }catch(error){tracer?.sent(false,error?.cause?.code||error?.name||error?.message);throw error;}
  };
  const client=new Client({apiUrl:config.apiUrl,apiKey:config.apiKey,timeout_ms:timeoutMs,autoBatchTracing:true,maxIngestMemoryBytes:maxQueueBytes,
    callerOptions:{maxRetries:0,maxConcurrency:2,maxQueueSizeBytes:maxQueueBytes},traceBatchConcurrency:2,blockOnRootRunFinalization:false,omitTracedRuntimeInfo:true,fetchImplementation:guarded});
  tracer=new TurnTracer({client,RunTree,project:config.project,...options});
  return tracer;
}
