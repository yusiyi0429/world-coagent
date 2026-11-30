import {createHash} from 'node:crypto';
import {documentReference} from './meeting-documents.mjs';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text=(value,max=200)=>String(value??'').slice(0,max);
const words=value=>{const s=String(value).toLowerCase();return new Set([...(s.match(/[a-z0-9]{2,}/g)||[]),...[...s.matchAll(/(?=([\u3400-\u9fff]{2}))/g)].map(m=>m[1])]);};
export class MeetingMaterials {
  constructor({meetingId,meetingNo,reader,allowed=()=>false,clock=Date.now,onEvent=()=>{},maxDocuments=6}={}){
    Object.assign(this,{meetingId,meetingNo,reader,allowed,clock,onEvent,maxDocuments});
    this.epoch=0;this.documents=new Map();this.shares=new Map();this.chat=[];this.seen=new Set();this.failures=[];this.controller=new AbortController();this.running=0;this.observedAt=0;this.metadata=null;this.calendar=null;
  }
  check(meetingId,meetingNo=this.meetingNo){if(!this.meetingId||meetingId!==this.meetingId||meetingNo!==this.meetingNo)throw Error('Cross-meeting context rejected');}
  reset(){
    this.controller.abort();this.controller=new AbortController();this.epoch++;this.chat=[];this.seen.clear();this.shares.clear();this.failures=[];
    // Keep explicit calendar attachments; discard prior shared/chat history.
    for(const [key,doc] of this.documents){if(!doc.associations.has('calendar'))this.documents.delete(key);else{doc.associations=new Set(['calendar']);doc.source=null;doc.loadingToken=null;doc.status=['docx','wiki'].includes(doc.ref.kind)?'pending':'unsupported';}}
  }
  observe({meetingId,meetingNo,observedAt,meeting,calendar}){
    this.check(meetingId,meetingNo);
    if(!Number.isFinite(observedAt)||Math.abs(this.clock()-observedAt)>10000||meeting?.id!==meetingId||meeting?.meeting_no!==meetingNo)throw Error('Invalid meeting context snapshot');
    if(calendar&&calendar.meetingId!==meetingId)throw Error('Cross-meeting calendar rejected');
    const oldNames=new Map((this.metadata?.participants||[]).map(p=>[p.id,p.name]));this.observedAt=observedAt;
    const hostName=meeting.host_user?.name||(this.metadata?.host?.id===meeting.host_user?.id?this.metadata?.host?.name:'');
    this.metadata={topic:text(meeting.topic),startTime:meeting.start_time,status:meeting.status,host:{id:text(meeting.host_user?.id,100),name:text(hostName,100)},
      participantCount:meeting.participants?.length||0,participants:(meeting.participants||[]).slice(0,500).map(p=>({id:text(p.id,100),name:text(p.name||p.user_name||oldNames.get(p.id),100),status:p.status,host:Boolean(p.is_host),cohost:Boolean(p.is_cohost),external:p.is_external,joinedAt:p.first_join_time,leftAt:p.final_leave_time}))};
    if(meeting.status!==2){this.reset();this.documents.clear();this.calendar=null;return;}
    if(calendar){
      this.calendar={summary:text(calendar.summary),description:text(calendar.description,6000),status:text(calendar.status||'matched',80),eventId:text(calendar.eventId,160)};
      if(calendar.status==='matched'){
        const refs=[...String(calendar.description||'').matchAll(/https:\/\/[^\s<>"'\[\]()]+/g)].map(m=>documentReference(m[0])).filter(Boolean);
        if(calendar.meetingNote&&/^[A-Za-z0-9_-]{5,128}$/.test(calendar.meetingNote))refs.push({kind:'docx',token:calendar.meetingNote,title:'本场日程关联文档'});
        for(const attachment of (calendar.attachments||[]).slice(0,20))if(/^[A-Za-z0-9_-]{5,128}$/.test(attachment.file_token))refs.push({kind:'file',token:attachment.file_token,title:text(attachment.name)});
        const keys=new Set(refs.map(ref=>ref.kind+':'+ref.token));
        for(const [key,doc] of this.documents)if(doc.associations.has('calendar')&&!keys.has(key)){doc.associations.delete('calendar');if(!doc.associations.size)this.documents.delete(key);}
        for(const ref of refs)this.add(ref,'calendar');
      }
    }
    this.preload();
  }
  add(ref,association){
    const key=ref.kind+':'+ref.token;if(this.documents.has(key)){this.documents.get(key).associations.add(association);return;}
    if(this.documents.size>=this.maxDocuments){if(!this.failures.includes('document_limit'))this.failures.push('document_limit');return;}
    this.documents.set(key,{ref,associations:new Set([association]),status:['docx','wiki'].includes(ref.kind)?'pending':'unsupported',source:null});
  }
  ingest({meetingId,events,history=false}){
    this.check(meetingId);if(!Array.isArray(events)||events.length>100)throw Error('Invalid context events');
    const items=events.map(event=>({event,p:typeof event.payload==='string'?JSON.parse(event.payload):event.payload}));
    if(items.some(({p})=>p?.meeting?.id!==meetingId||p.meeting.meeting_no!==this.meetingNo))throw Error('Cross-meeting context event');
    for(const {event,p} of items){
      const signature=event.event_id||hash(event);if(this.seen.has(signature))continue;this.seen.add(signature);if(this.seen.size>5000)this.seen.delete(this.seen.values().next().value);
      if(p.activity_event_type==='magic_share_started')for(const item of p.magic_share_started_items||[]){
        const ref=documentReference(item.share_doc?.url);if(!ref||!item.share_id)continue;
        ref.title=text(item.share_doc?.title);const old=this.shares.get(item.share_id);
        if(old&&old.ref.token!==ref.token){this.failures.push('share_identity_conflict');continue;}
        this.shares.set(item.share_id,{ref,active:true});this.add(ref,'meeting_share');
      }
      if(p.activity_event_type==='magic_share_ended')for(const item of p.magic_share_ended_items||[]){const share=this.shares.get(item.share_id);if(share)share.active=false;}
      if(!history&&p.activity_event_type==='chat_received')for(const item of p.chat_received_items||[]){
        if(item.message_type===3||typeof item.content!=='string')continue;
        this.chat.push({text:text(item.content,1000),at:event.event_time,actor:text(item.sender?.user_name||item.operator?.user_name,100)});this.chat=this.chat.slice(-30);
      }
      if(p.activity_event_type==='document_context_changed')for(const item of p.document_context_changed_items||[]){
        const share=this.shares.get(item.share_id);if(!share?.active)continue;
        if(item.section_location)share.section=[...(item.section_location.parent_titles||[]),item.section_location.title].map(x=>text(x)).filter(Boolean).join(' > ');
      }
      if(p.activity_event_type==='transcript_received'&&this.metadata)for(const item of p.transcript_received_items||[]){
        const person=this.metadata.participants.find(p=>p.id===item.speaker?.id);if(person&&item.speaker.user_name)person.name=text(item.speaker.user_name,100);
      }
    }
    this.preload();
  }
  usable(){return this.allowed()&&this.metadata?.status===2&&this.clock()-this.observedAt<90000;}
  preload(){
    if(!this.usable())return;
    for(const doc of this.documents.values()){
      if(this.running>=2)break;if(doc.status!=='pending'&&!(doc.status==='unavailable'&&this.clock()>=doc.retryAt))continue;
      const epoch=this.epoch,signal=this.controller.signal,loadingToken=Symbol();doc.loadingToken=loadingToken;doc.status='loading';this.running++;
      void this.reader.read(doc.ref,{signal}).then(result=>{
        if(epoch!==this.epoch||signal.aborted||doc.loadingToken!==loadingToken||!this.usable()||![...this.documents.values()].includes(doc))return;
        doc.source={id:'meeting-doc:'+this.meetingId+':'+epoch+':'+doc.ref.kind+':'+doc.ref.token+':'+result.objectId+'@'+result.version+':'+String(result.contentDigest).slice(0,16),
          origin:'feishu_meeting_document',meetingInstanceId:this.meetingId,contextEpoch:epoch,documentId:result.objectId,documentVersion:result.version,
          title:result.title,text:result.text,contentDigest:result.contentDigest,classification:'recorded_content',sourceUrls:doc.ref.url?[doc.ref.url]:[],
          retrievedAt:new Date(this.clock()).toISOString(),coverageNote:result.truncated?'本场明确关联文档的正文节选，后续内容未提供。':'本场明确关联文档正文；文档内容不等于公司正式确认。'};doc.status='ready';
      }).catch(error=>{if(epoch===this.epoch&&!signal.aborted&&doc.loadingToken===loadingToken){doc.status=error.code==='MEETING_DOCUMENT_UNSUPPORTED'?'unsupported':'unavailable';doc.error=error.code||'MEETING_DOCUMENT_UNAVAILABLE';doc.retryAt=this.clock()+30000;}})
        .finally(()=>{this.running--;if(doc.loadingToken===loadingToken){doc.loadingToken=null;if(doc.status==='loading')doc.status='pending';}this.preload();});
    }
  }
  sources(question,{documents=true}={}){
    if(!this.usable())return [];
    const state=this.state(),metadata={...this.metadata,observedAt:this.observedAt,participants:this.metadata.participants.slice(0,24),calendar:this.calendar?{...this.calendar,description:this.calendar.description.slice(0,3000)}:null,chat:this.chat.slice(-8).map(c=>({...c,text:c.text.slice(0,300)})),shared:[...this.shares.values()].filter(s=>s.active).slice(0,6).map(s=>({title:s.ref.title,section:s.section})),coverage:{...state,suppliedDocuments:documents?Math.min(3,state.ready):0}};
    const source={id:'meeting-context:'+this.meetingId+':'+this.epoch+':'+hash(metadata).slice(0,20),origin:'feishu_meeting_context',meetingInstanceId:this.meetingId,contextEpoch:this.epoch,title:'本场会议上下文',classification:'meeting_context',text:JSON.stringify(metadata),coverageNote:'会议平台上下文快照；聊天是发言记录，不等于正式决定。'};
    const query=words(question),score=doc=>[...words(doc.source.title+' '+doc.source.text)].filter(w=>query.has(w)).length;
    const docs=documents?[...this.documents.values()].filter(d=>d.source&&d.status==='ready').sort((a,b)=>score(b)-score(a)).slice(0,3).map(d=>({...d.source,text:d.source.text.slice(0,6000),coverageNote:d.source.coverageNote+(d.source.text.length>6000?' 本题仅提供前6000字。':'')})):[];
    return [source,...docs];
  }
  async revalidate(sources,{signal}={}){
    if(!this.usable())return false;
    for(const source of sources){
      if(source.meetingInstanceId!==this.meetingId||source.contextEpoch!==this.epoch)return false;
      if(source.origin==='feishu_meeting_context')continue; // new chat is next-turn context, not an interruption
      const doc=[...this.documents.values()].find(d=>d.source?.id===source.id);if(!doc)return false;
      let valid;
      try{valid=await this.reader.validate(doc.ref,source,{signal});}
      catch(error){signal?.throwIfAborted();doc.source=null;doc.status='unavailable';doc.retryAt=this.clock()+30000;throw error;}
      if(!valid){doc.source=null;doc.status='pending';this.preload();return false;}
    }
    return this.usable();
  }
  state(){return {defaultPreRead:true,scope:'explicit_current_meeting_only',meetingInstanceId:this.meetingId,documentCount:this.documents.size,
    ready:[...this.documents.values()].filter(d=>d.status==='ready').length,pending:[...this.documents.values()].filter(d=>['pending','loading'].includes(d.status)).length,
    unavailable:[...this.documents.values()].filter(d=>['unavailable','unsupported'].includes(d.status)).map(d=>({title:d.ref.title||'会议关联文档',reason:d.error||d.status})),
    calendarStatus:this.calendar?.status||'not_received',chatCount:this.chat.length,coverageGaps:[...new Set(this.failures)],epoch:this.epoch};}
}
