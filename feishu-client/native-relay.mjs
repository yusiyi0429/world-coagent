// Read as Nexus from its isolated local authorization. Only target meeting data
// cross SSH; the operator's CLI login is never a fallback.
import {RelayTransport,relayBackoff} from './relay-transport.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {NativeEventCursor} from './native-cursor.mjs';
import {appendFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {collectMeetingContext,collectSharedHistory} from './meeting-context-collector.mjs';
import {createNexusMeetingCli} from './meeting-identity.mjs';
const [meetingId,meetingNo]=process.argv.slice(2);
if(!/^\d{15,22}$/.test(meetingId||'')||!/^\d{9,12}$/.test(meetingNo||''))throw Error('Usage: node native-relay.mjs <meeting_id> <meeting_no>');
const cli=createNexusMeetingCli();
const requireActive=async()=>{
  const data=await cli(['vc','+meeting-list-active','--as','user']);
  if(!(data.meetings||[]).some(m=>String(m.meeting_id??m.id)===meetingId&&String(m.meeting_no??m.meeting_number)===meetingNo)){const details=await cli(['vc','meeting','get','--as','user','--meeting-id',meetingId]);if(details.meeting?.status===3)throw Object.assign(Error('Meeting ended'),{code:'MEETING_ENDED'});throw Error('Nexus temporarily absent from meeting');}
};
const transport=new RelayTransport({paths:['/native-start','/native-events','/native-stop','/meeting-context','/meeting-context-events'],onEvent:e=>console.log(JSON.stringify({...e,at:Date.now(),role:'native'}))});
const send=(path,body={})=>transport.send(path,body);
let closing=false;for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{closing=true;});
let verifiedAt=0,failures=0,ready=false;
let contextJob=null,lastContextAt=0,historyDone=false;
const cursor=new NativeEventCursor(meetingId);
let metricsFile=process.env.NEXUS_NATIVE_METRICS_FILE;const metricsStartedAt=Date.now(),metricsSeen=new Set();
if(metricsFile)await writeFile(metricsFile,JSON.stringify({type:'metrics.started',startedAt:metricsStartedAt,meetingNo})+'\n',{mode:0o600,flag:'wx'});
const timestamp=value=>/^\d+$/.test(String(value))?Number(value)*(String(value).length===10?1000:1):Date.parse(value);
try{
  while(!closing){
    const started=Date.now();
    if(ready&&!contextJob&&Date.now()-lastContextAt>60000){
      lastContextAt=Date.now();
      contextJob=(async()=>{
        const context=await collectMeetingContext({meetingId,meetingNo,cli});if(closing)return;
        await send('/meeting-context',context);
        if(!historyDone){await collectSharedHistory({meetingId,cli,onBatch:body=>closing?Promise.resolve():send('/meeting-context-events',body),onGap:code=>console.error(JSON.stringify({type:'meeting_context.partial',code}))});historyDone=true;}
        console.log(JSON.stringify({type:'meeting_context.updated',calendarStatus:context.calendar.status}));
      })().catch(()=>{console.error(JSON.stringify({type:'meeting_context.unavailable'}));}).finally(()=>{contextJob=null;});
    }
    try{
      if(Date.now()-verifiedAt>10000){await requireActive();verifiedAt=Date.now();}
      await send('/native-start',{meetingId,meetingNo});
      if(!ready){ready=true;console.log(JSON.stringify({type:'native_relay.ready',meetingNo,sourceIdentity:'nexus_dedicated_user'}));}
      const params=cursor.params(),pollStarted=Date.now();
      const data=await cli(['api','GET','/open-apis/vc/v1/bots/events','--as','user','--params',JSON.stringify(params)]);
      const receivedAt=Date.now();
      // Advance only after delivery is acknowledged. Failed delivery retries the
      // same cursor and the receiver deduplicates sentence IDs and revisions.
      await send('/native-events',{meetingId,events:data.events||[]});if(failures)console.log(JSON.stringify({type:'native_relay.recovered',at:Date.now(),failures}));failures=0;
      cursor.accept(data);
      if(metricsFile&&Date.now()-metricsStartedAt<30*60000){
        const captions=[];
        for(const event of data.events||[]){const p=typeof event.payload==='string'?JSON.parse(event.payload):event.payload;
          if(p?.meeting?.id!==meetingId||p.activity_event_type!=='transcript_received')continue;
          for(const c of p.transcript_received_items||[]){const key=createHash('sha256').update(c.speaker?.id+':'+c.sentence_id+':'+c.text).digest('hex').slice(0,20);if(metricsSeen.has(key))continue;metricsSeen.add(key);const endMs=timestamp(c.end_time_ms);
            captions.push({key,startMs:timestamp(c.start_time_ms),endMs,eventAt:timestamp(event.event_time),receivedAt,lagMs:receivedAt-endMs,eligible:endMs>=metricsStartedAt,chars:String(c.text||'').length});}
        }
        try{await appendFile(metricsFile,JSON.stringify({type:'poll',started,receivedAt,apiMs:receivedAt-pollStarted,forwardMs:Date.now()-receivedAt,events:data.events?.length||0,hasMore:Boolean(data.has_more),captions})+'\n');}catch{metricsFile=null;}
      }
      if(data.events.length)console.log(JSON.stringify({type:'native_relay.batch',receivedAt,apiMs:receivedAt-pollStarted,forwardMs:Date.now()-receivedAt,events:data.events.length}));
    }catch(error){let code;try{code=JSON.parse(error.stderr)?.error?.code;}catch{}console.error(JSON.stringify({type:'native_relay.poll_failed',count:++failures,code}));if(error.code==='MEETING_ENDED')break;}
    await delay(failures?relayBackoff(failures):Math.max(700,1000-(Date.now()-started)));
  }
}finally{try{await send('/native-stop');}catch{}transport.close();}
