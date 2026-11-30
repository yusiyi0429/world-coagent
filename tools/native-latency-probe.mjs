// Read-only paired polling. OAuth remains in the local CLI store. No transcript
// text or speaker identity is written; request counts are not speech samples.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,appendFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,dirname} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {NativeEventCursor} from '../feishu-client/native-cursor.mjs';
const exec=promisify(execFile),[meetingId,meetingNo,output,cyclesArg='50',periodArg='6000']=process.argv.slice(2);
const cycles=Number(cyclesArg);
const periodMs=Number(periodArg);if(!Number.isFinite(periodMs)||periodMs<6000||periodMs>30000)throw Error('Observation period must be 6000..30000ms; production polling remains separate');
if(!/^\d{15,22}$/.test(meetingId||'')||!/^\d{9}$/.test(meetingNo||'')||!output||!Number.isInteger(cycles)||cycles<1||cycles>600)throw Error('Usage: native-latency-probe.mjs meeting_id meeting_no output.jsonl [1..600 cycles]');
const path=resolve(output),startedAt=Date.now(),cursor=new NativeEventCursor(meetingId,startedAt);
await mkdir(dirname(path),{recursive:true});await writeFile(path,'',{mode:0o600,flag:'wx'});
const hash=x=>createHash('sha256').update(String(x)).digest('hex').slice(0,20);
const time=x=>{if(/^\d+$/.test(String(x)))return Number(x)*(String(x).length===10?1000:1);return Date.parse(x);};
const cli=async(args)=>{const{stdout}=await exec('lark-cli',args,{timeout:10000,maxBuffer:3*1024*1024});const j=JSON.parse(stdout);if(!j.ok)throw Error('CLI rejected');return j.data;};
const requireActive=async()=>{const d=await cli(['vc','+meeting-list-active','--as','user']);if(!(d.meetings||[]).some(m=>String(m.meeting_id)===meetingId&&String(m.meeting_no)===meetingNo))throw Error('Requested meeting is no longer active');};
await requireActive();const seen={cursor:new Set(),window:new Set()};let failures=0,totalRequests=0,newCaptions=0,stopped='cycles_complete';
for(let i=0;i<cycles;i++){
  const tick=Date.now();
  if(i%20===0){try{await requireActive();}catch{stopped='meeting_not_active';break;}}
  const results=await Promise.all(['cursor','window'].map(async strategy=>{
    const params=strategy==='cursor'?cursor.params():{meeting_id:meetingId,page_size:100,user_id_type:'open_id',start_time:String(Math.floor(Date.now()/1000)-120)};
    const requestAt=Date.now();totalRequests++;
    try{
      const d=await cli(['api','GET','/open-apis/vc/v1/bots/events','--as','user','--params',JSON.stringify(params)]),receivedAt=Date.now();
      if(strategy==='cursor')cursor.accept(d);
      const captions=[];
      for(const event of d.events||[]){const p=typeof event.payload==='string'?JSON.parse(event.payload):event.payload;if(p?.meeting?.id!==meetingId||p?.meeting?.meeting_no!==meetingNo)throw Error('Cross-meeting response');
        if(p.activity_event_type!=='transcript_received')continue;
        for(const c of p.transcript_received_items||[]){const endMs=time(c.end_time_ms),key=hash(c.speaker?.id+':'+c.sentence_id+':'+c.text);if(seen[strategy].has(key))continue;seen[strategy].add(key);
          captions.push({key,endMs,startMs:time(c.start_time_ms),eventAt:time(event.event_time),receivedAt,lagMs:receivedAt-endMs,eligible:endMs>=startedAt,chars:String(c.text||'').length});}
      }
      return {strategy,index:i,requestAt,receivedAt,requestMs:receivedAt-requestAt,events:d.events?.length||0,hasMore:Boolean(d.has_more),captions};
    }catch(error){let upstream;try{upstream=JSON.parse(error.stderr)?.error;}catch{}return {strategy,index:i,requestAt,receivedAt:Date.now(),failed:true,error:upstream?{code:upstream.code,type:upstream.type,message:String(upstream.message||'').slice(0,200)}:{message:String(error.message||'').split('\n')[0].slice(0,100)}};}
  }));
  for(const r of results){await appendFile(path,JSON.stringify(r)+'\n');newCaptions+=r.captions?.filter(x=>x.eligible).length||0;}
  failures=results.some(x=>x.failed)?failures+1:0;
  if(failures>=3){stopped='repeated_failure';break;}
  if(i%30===0)console.log(JSON.stringify({index:i,totalRequests,observedCaptionRevisions:newCaptions,elapsedMs:Date.now()-startedAt}));
  await delay(Math.max(0,periodMs-(Date.now()-tick)));
}
const summary={startedAt,finishedAt:Date.now(),meetingNo,totalRequests,observedCaptionRevisions:newCaptions,stopped};
await writeFile(path+'.summary.json',JSON.stringify(summary,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(summary));
