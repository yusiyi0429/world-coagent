import {createHash} from 'node:crypto';
const idPattern=/^[a-f0-9-]{36}$/;
const digest=value=>createHash('sha256').update(value).digest('hex');
function words(value){return new Set([...(value.toLowerCase().match(/[a-z0-9]{2,}/g)||[]),...[...value.matchAll(/(?=([\u3400-\u9fff]{2}))/g)].map(m=>m[1])]);}
const score=(query,value)=>{const known=words(value);return [...words(query)].filter(x=>known.has(x)).length;};
export class WorldReader {
  constructor({token,transport=fetch,clock=Date.now,includeContext=false}={}){this.token=token;this.transport=transport;this.clock=clock;this.catalog=null;this.includeContext=includeContext;}
  get ready(){return Boolean(this.token);}
  async get(path,signal){
    if(!this.token)throw Object.assign(Error('本体读取凭据未配置'),{code:'WORLD_CREDENTIAL_MISSING'});
    if(!/^\/v1\/world\/objects(?:\?[A-Za-z0-9%&_=.-]+|\/[a-f0-9-]{36}(?:\/events)?)?$/.test(path))throw Error('本体读取路径不允许');
    const response=await this.transport('https://world-02.example.com'+path,{method:'GET',redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(15000),...(signal?[signal]:[])]),headers:{Authorization:'Bearer '+this.token}});
    if(!response.ok)throw Object.assign(Error('本体读取失败'),{code:'WORLD_HTTP_'+response.status,status:response.status});
    const data=await response.json();return data.data||data;
  }
  async list(signal){
    if(this.catalog&&this.clock()-this.catalog.at<30000)return this.catalog.items;
    const period=new Date(this.clock()+8*3600000).toISOString().slice(0,7);
    const groups=await Promise.all(['Company','ResponsibilityUnit','LongTermGoal','PeriodGoal','Mission','Task'].map(async type=>{
      const items=[];
      let cursor=null;
      for(let page=0;page<10;page++){
        const query=new URLSearchParams({type,limit:'100',...(['PeriodGoal','Mission','Task'].includes(type)?{period}:{}),...(cursor?{cursor}:{})});
        const result=await this.get('/v1/world/objects?'+query,signal);
        if(!Array.isArray(result.items))throw Error('本体清单格式不符');items.push(...result.items);cursor=result.next_cursor;if(!cursor)break;
        if(page===9)throw Object.assign(Error('本体清单超过读取上限'),{code:'WORLD_CATALOG_TOO_LARGE'});
      }
      return items;
    }));
    const items=groups.flat();
    this.catalog={at:this.clock(),items};return items;
  }
  async context(objectId,question,signal){
    if(!this.token||!idPattern.test(objectId))throw Error('Invalid ontology context request');
    const response=await this.transport('https://world-02.example.com/v1/world/objects/'+objectId+'/context',{method:'POST',redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(15000),...(signal?[signal]:[])]),headers:{Authorization:'Bearer '+this.token,'Content-Type':'application/json'},body:JSON.stringify({question,budget:{max_chars:12000,max_events_per_object:3},recent_days:30})});
    if(!response.ok)throw Object.assign(Error('本体上下文读取失败'),{code:'WORLD_CONTEXT_HTTP_'+response.status});
    const data=await response.json(),result=data.data||data,markdown=result.context_pack?.markdown||result.markdown;
    if(typeof markdown!=='string'||!markdown.trim()||markdown.length>80000)throw Error('本体上下文格式不符');
    return {...result,markdown};
  }
  async companyContext(request,signal){
    if(!this.token)throw Object.assign(Error('本体读取凭据未配置'),{code:'WORLD_CREDENTIAL_MISSING'});
    if(typeof request.question!=='string'||!request.question.trim()||request.question.length>2000)throw Error('请给出2000字以内的具体公司问题');
    const response=await this.transport('https://world-02.example.com/v1/world/company-context',{method:'POST',redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(25000),...(signal?[signal]:[])]),headers:{Authorization:'Bearer '+this.token,'Content-Type':'application/json'},body:JSON.stringify(request)});
    if(!response.ok)throw Object.assign(Error('公司全局资料读取失败'),{code:'WORLD_COMPANY_CONTEXT_HTTP_'+response.status});
    const raw=await response.json(),result=raw.data||raw;
    if(result.interface_version!=='tkos.world-company-context/0.1'||!idPattern.test(result.scope?.scope_id||'')||!Array.isArray(result.context_pack?.materials)||typeof result.context_pack.markdown!=='string'||result.context_pack.markdown.length>200000||!Number.isInteger(result.retrieval?.scanned_headers)||!(result.retrieval.next_cursor===null||typeof result.retrieval.next_cursor==='string'&&result.retrieval.next_cursor.length<=4096)||!Array.isArray(result.gaps))throw Error('公司全局资料格式不符');
    return result;
  }
  async companySources(question,signal){
    const request={question,object_limit:100,max_chars:60000,recent_days:30,max_events_per_object:5};
    const candidates=[],gaps=[];let cursor=null,scopeId=null,scanned=0,pages=0;
    do{
      const query={...request,...(cursor?{cursor}:{})},pack=await this.companyContext(query,signal);
      if(scopeId&&pack.scope.scope_id!==scopeId)throw Error('本体公司范围已变化，停止读取');
      scopeId=pack.scope.scope_id;scanned+=pack.retrieval.scanned_headers;pages++;gaps.push(...pack.gaps);
      for(const material of pack.context_pack.materials){
        if(!idPattern.test(material.object_id)||!Number.isInteger(material.version)||typeof material.revision_id!=='string'||material.ref!==material.object_id+'@'+material.version)throw Error('公司材料对象或版本无法核验');
        const contentDigest=digest(JSON.stringify(material));
        candidates.push({id:material.ref+'#company-context/'+contentDigest.slice(0,16),objectId:material.object_id,objectVersion:material.version,revisionId:material.revision_id,
          title:material.title,origin:'world_context',contextKind:'company',classification:'recorded_context',text:JSON.stringify(material),contentDigest,
          contextQuestion:question,companyRequest:query,scopeId,retrievedAt:pack.observed_at,contractVersion:'tkos.world/0.3',lifecycle:material.lifecycle,formal:material.formal,responsible:material.responsible});
      }
      cursor=pack.retrieval.next_cursor;
      if(cursor&&pages===10)throw Object.assign(Error('公司全局资料超过读取上限，尚未读完整'),{code:'WORLD_COMPANY_CONTEXT_TOO_LARGE'});
    }while(cursor);
    candidates.sort((a,b)=>score(question,b.text+' '+b.title)-score(question,a.text+' '+a.title));
    const selected=[];let chars=0;
    for(const source of candidates){
      if(selected.length===20||chars+source.text.length>60000)continue;
      selected.push(source);chars+=source.text.length;
    }
    const coverage='公司范围取材：'+pages+'页、扫描'+scanned+'个对象头，本次提供'+selected.length+'/'+candidates.length+'项正文；事件限最近30天每对象最新5条。'+
      (selected.length<candidates.length?'其余正文未进入本次模型材料。':'')+(gaps.length?'已知缺口：'+[...new Set(gaps.map(g=>g.reason))].join('、')+'。':'')+
      '不含未读取的外部资料。快照按as_of解释且未经确认；原因推断与未知须标明，未列出不等于没有工作。';
    return selected.map(source=>({...source,coverageNote:coverage}));
  }
  async search(question,{signal}={}){
    if(this.includeContext)return this.companySources(question,signal);
    const catalog=await this.list(signal);
    const requestedType=/Mission|使命/i.test(question)?'Mission':/Task|任务/i.test(question)?'Task':/长期目标|LTO/i.test(question)?'LongTermGoal':/本月目标|月度目标|PeriodGoal/i.test(question)?'PeriodGoal':null;
    const headers=requestedType?catalog.filter(item=>item.object_type===requestedType):[];
    const headerSources=headers.slice(0,40).map(item=>({id:item.object_id+'@'+item.version+'#object-header',objectId:item.object_id,objectVersion:item.version,revisionId:item.revision_id,
      title:item.title,text:item.title+'；当前生命周期：'+JSON.stringify(item.lifecycle),classification:'object_header',retrievedAt:new Date(this.clock()).toISOString(),
      contractVersion:item.contract_version,coverageNote:'该类型共'+headers.length+'项，本次列出前'+Math.min(40,headers.length)+'项；对象头不包含完整计划。'}));
    const ranked=catalog.map(item=>({item,score:score(question,item.title||'')})).sort((a,b)=>b.score-a.score);
    const company=catalog.find(i=>i.object_type==='Company');
    const selected=[...(company?[company]:[]),...ranked.filter(r=>r.item.object_id!==company?.object_id&&r.score>0).slice(0,4).map(r=>r.item)];
    const groups=await Promise.all(selected.map(async item=>{
      const sources=[];
      if(!idPattern.test(item.object_id))throw Error('本体对象编号无效');
      const object=await this.get('/v1/world/objects/'+item.object_id,signal),b=object.business;
      if(!b||b.object_id!==item.object_id||!Number.isInteger(b.version)||!['tkos.world/0.2','tkos.world/0.3'].includes(object.protocol?.contract_version))throw Error('本体对象或版本无法核验');
      const metadata={objectId:b.object_id,objectVersion:b.version,revisionId:b.revision_id,title:b.title,
        retrievedAt:new Date(this.clock()).toISOString(),contractVersion:object.protocol.contract_version,
        recordOrigin:object.protocol.record_origin||null,lifecycle:object.records?.lifecycle||null,
        formal:b.formal||null,planConfirmation:b.plan_confirmation||null,pendingChange:b.pending_change||null,
        responsible:object.identity?.responsible||null};
      const candidates=[];
      const collect=(blocks,prefix,label,version)=>{
        for(const block of blocks||[]){
          const components=block.components||block.value?.components||[];
          if(block.text||block.value?.text)candidates.push({...metadata,id:prefix+'#'+block.id,text:block.text||block.value.text,classification:label,blockName:block.display_name||block.id,sourceVersion:version});
          for(const component of components)if(component.text)candidates.push({...metadata,id:prefix+'#'+block.id+'/'+component.id,text:component.text,classification:label,blockName:block.display_name||block.id,sourceVersion:version});
        }
      };
      collect(b.blocks,b.object_id+'@'+b.version,b.candidate?'candidate':'recorded_content',b.version);
      const snapshot=object.records?.latest_state;
      if(snapshot?.object_id&&snapshot.version)collect(snapshot.blocks,snapshot.object_id+'@'+snapshot.version,'unconfirmed_snapshot',snapshot.version);
      candidates.sort((a,b)=>score(question,b.text)-score(question,a.text));
      sources.push(...candidates.slice(0,5).map(s=>({...s,text:s.text.slice(0,5000),truncated:s.text.length>5000})));
      return sources;
    }));
    return [...headerSources,...groups.flat().slice(0,20)];
  }
  async revalidate(sources,{signal}={}){
    const company=sources.filter(s=>s.contextKind==='company'),packs=new Map();
    for(const source of company){
      const key=JSON.stringify(source.companyRequest);
      if(!packs.has(key))packs.set(key,await this.companyContext(source.companyRequest,signal));
      const pack=packs.get(key),material=pack.context_pack.materials.find(item=>item.ref===source.objectId+'@'+source.objectVersion);
      if(pack.scope.scope_id!==source.scopeId||!material||digest(JSON.stringify(material))!==source.contentDigest)return false;
    }
    sources=sources.filter(s=>s.contextKind!=='company');
    const ids=[...new Set(sources.map(s=>s.objectId))];
    if(ids.some(id=>!idPattern.test(id)))return false;
    const results=await Promise.all(ids.map(async id=>{
      const expected=sources.filter(s=>s.objectId===id),contexts=expected.filter(s=>s.origin==='world_context');
      const [current,...packs]=await Promise.all([this.get('/v1/world/objects/'+id,signal),...contexts.map(source=>this.context(id,source.contextQuestion,signal))]);
      if(expected.some(s=>current.business?.version!==s.objectVersion||current.business?.revision_id!==s.revisionId))return false;
      for(const source of expected.filter(s=>s.classification==='unconfirmed_snapshot')){
        const snapshot=current.records?.latest_state;
        if(!snapshot||!source.id.startsWith(snapshot.object_id+'@'+snapshot.version+'#'))return false;
      }
      if(contexts.some((source,i)=>digest(packs[i].markdown)!==source.contentDigest))return false;
      return true;
    }));
    return results.every(Boolean);
  }
}
