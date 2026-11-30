const timestamp=value=>{
  const n=typeof value==='number'?value:/^\d{13}$/.test(value||'')?Number(value):Date.parse(value);
  if(!Number.isFinite(n))throw Error('Invalid caption timestamp');return n;
};

// One authenticated relay, scoped to one live meeting. OAuth stays on its owner’s machine.
export class NativeCaptions {
  constructor({loop,meetingNo,selfId,clock=Date.now,leaseMs=6000}={}){
    Object.assign(this,{loop,meetingNo,selfId,clock,leaseMs});this.connection=null;this.seen=new Map();this.metrics={received:0,duplicates:0,selfFiltered:0};
  }
  start({meetingId,meetingNo,startedAt=this.clock()}){
    if(meetingNo!==this.meetingNo||!/^\d{15,22}$/.test(meetingId)||!this.selfId||!Number.isFinite(startedAt)||Math.abs(startedAt-this.clock())>10000)throw Error('Unexpected native caption meeting');
    if(this.connection?.meetingId===meetingId)return this.state();
    if(this.connection?.meetingId!==meetingId)this.seen.clear();
    this.connection={meetingId,startedAt,lastPollAt:this.clock()};this.loop.setInputMode('feishu_native');
    return this.state();
  }
  ingest({meetingId,events}){
    const c=this.connection;if(!c||c.meetingId!==meetingId||!Array.isArray(events)||events.length>100)throw Error('Unexpected caption batch');
    const captions=[];
    for(const event of events){
      const p=typeof event.payload==='string'?JSON.parse(event.payload):event.payload;
      if(!p||p.meeting?.id!==meetingId||p.meeting?.meeting_no!==this.meetingNo)throw Error('Cross-meeting caption rejected');
      if(p.activity_event_type!=='transcript_received')continue;
      for(const item of p.transcript_received_items||[]){
        const startMs=timestamp(item.start_time_ms),endMs=timestamp(item.end_time_ms);
        if(typeof item.sentence_id!=='string'||!item.sentence_id||!item.speaker?.id||typeof item.text!=='string'||!item.text.trim()||item.text.length>20000||endMs<startMs)throw Error('Invalid native caption');
        captions.push({key:item.speaker.id+':'+item.sentence_id,participantId:item.speaker.id,participantName:item.speaker.user_name||'',text:item.text.trim(),startMs,endMs,final:true});
      }
    }
    // Following fallback, discard its overlap rather than asking the same speech twice.
    const recovering=this.loop.inputMode!=='feishu_native';
    if(recovering&&!this.loop.lowLatencyQuestions)c.startedAt=this.clock();
    if(recovering)this.loop.session.append('transcript.recovered',{source:'feishu_native',gapStartMs:c.lastPollAt,recoveredAt:this.clock(),backfill:'context_only'});
    this.loop.setInputMode('feishu_native');c.lastPollAt=this.clock();
    for(const item of captions.sort((a,b)=>a.startMs-b.startMs)){
      if(item.participantId===this.selfId){this.metrics.selfFiltered++;continue;}
      // Do not replay pre-relay history or duplicate the previous ASR input.
      if(item.endMs<c.startedAt||item.endMs>this.clock()+10000)continue;
      const previous=this.seen.get(item.key);
      if(previous?.text===item.text){this.metrics.duplicates++;continue;}
      const {key,...entry}=item;
      // Feishu's event API can publish live captions 10-20 seconds after speech.
      // The relay start boundary already excludes history; do not silently discard
      // a still-current named question merely because platform publication is slow.
      const event=this.loop.transcript({...entry,source:'feishu_native',revisionOf:previous?.id||null},this.loop.epoch,{contextOnly:this.clock()-item.endMs>60000});
      if(event.id){this.seen.set(key,{id:event.id,text:item.text});this.metrics.received++;this.metrics.lastCaptionLagMs=this.clock()-item.endMs;}
      if(this.seen.size>20000)this.seen.delete(this.seen.keys().next().value);
    }
    return this.state();
  }
  tick(){if(this.connection&&this.loop.inputMode==='feishu_native'&&this.clock()-this.connection.lastPollAt>this.leaseMs){this.loop.setInputMode('asr');this.loop.session.append('transcript.gap',{reason:'native_caption_relay_timeout',fallback:'asr'});}}
  stop(){this.connection=null;this.loop.setInputMode('asr');}
  state(){return {mode:this.loop.inputMode,meetingId:this.connection?.meetingId||null,lastPollAt:this.connection?.lastPollAt||null,...this.metrics};}
}

// Fast/slow mode: Feishu captions are context only (speaker names, better text); the realtime
// volc transcript keeps driving wake-up and questions, so it never waits 10-20 s for captions.
export function contextOnlyLoop(getSession){
  return {epoch:0,inputMode:'asr',lowLatencyQuestions:true,
    get session(){return getSession();},
    setInputMode(mode){this.inputMode=mode;},
    transcript(entry){return getSession().transcript(entry);}};
}
