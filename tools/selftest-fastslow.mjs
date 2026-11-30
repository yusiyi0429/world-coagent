// Runs inside the Nexus container. Injects meeting audio, records Nexus's microphone,
// and reports per-question timing from the recording and the event store.
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,createWriteStream} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
const steps=JSON.parse(process.argv[2]);const dir='/tmp/st';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const token=readFileSync('/data/control-token','utf8').trim();
const post=(path,body)=>fetch('http://127.0.0.1:14682'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)}).then(r=>r.json()).catch(e=>({error:e.message}));
const approve=()=>post('/company-approval',{enabled:true,meetingNo:process.env.NEXUS_MEETING_NO,verifiedAudience:'林知远,Nexus'});
const t0=Date.now();
const rec=spawn('parec',['--device=NexusMic.monitor','--raw','--format=s16le','--rate=16000','--channels=1','--latency-msec=50']);
const chunks=[];let recStart=null;rec.stdout.on('data',d=>{recStart??=Date.now();chunks.push(d);});
const play=file=>new Promise((res,rej)=>{const p=spawn('pacat',['--playback','--device=MeetingAudio','--raw','--format=s16le','--rate=16000','--channels=1',dir+'/'+file]);p.on('close',c=>c===0?res():rej(Error('pacat '+c)));});
const marks=[],states=[];let last='';
const poll=setInterval(async()=>{try{const r=await fetch('http://127.0.0.1:14682/state',{headers:{Authorization:'Bearer '+token}});const st=(await r.json()).agent;const k=JSON.stringify([st.feeding,st.speaking,st.turn?.kind,st.turn?.done]);if(k!==last){last=k;states.push({t:Date.now()-t0,feeding:st.feeding,speaking:st.speaking,turn:st.turn?.kind,done:st.turn?.done});}}catch{}},120);
console.error(JSON.stringify(await approve()));
for(const s of steps){
  if(s.approve)console.error('approve',JSON.stringify(await approve()));
  if(s.play){const start=Date.now();await play(s.play);marks.push({label:s.label||s.play,start:start-t0,end:Date.now()-t0});}
  if(s.wait)await sleep(s.wait);
}
clearInterval(poll);rec.kill();await sleep(300);
const pcm=Buffer.concat(chunks);writeFileSync(dir+'/nexus-out.pcm',pcm);
// Speech segments in Nexus's output (20 ms windows, RMS gate).
const segs=[];let on=null,quiet=0;const win=640,base=(recStart??t0)-t0;
for(let i=0;i+win<=pcm.length;i+=win){let sum=0;for(let j=i;j<i+win;j+=2)sum+=pcm.readInt16LE(j)**2;const loud=Math.sqrt(sum/(win/2))>300,t=base+i/32;
  if(loud){if(on===null)on=t;quiet=0;}else if(on!==null&&++quiet>25){segs.push({start:Math.round(on),end:Math.round(t-500)});on=null;quiet=0;}}
if(on!==null)segs.push({start:Math.round(on),end:Math.round(base+pcm.length/32)});
const db=new DatabaseSync('/data/feishu-meetings.sqlite',{readOnly:true});
const events=db.prepare("SELECT type,at,payload FROM events WHERE at>=? AND (type LIKE 'fastslow.%' OR type='transcript.entry') ORDER BY seq").all(t0).map(e=>({type:e.type,t:e.at-t0,p:JSON.parse(e.payload)}));
const compact=events.filter(e=>e.type!=='transcript.entry').map(e=>({t:e.t,type:e.type.replace('fastslow.',''),...Object.fromEntries(Object.entries(e.p).filter(([k])=>['question','kind','text','code','reason','supplement','durationMs','firstAudioMs','retrievalMs','sources','chars'].includes(k)))}));
const transcripts=events.filter(e=>e.type==='transcript.entry'&&e.p.final).map(e=>({t:e.t,src:e.p.source,text:e.p.text}));
console.log(JSON.stringify({states,marks,nexusSpeech:segs,events:compact,transcripts},null,1));
