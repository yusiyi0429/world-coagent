// Live probe of the Doubao realtime voice model for the fast-mouth path.
// Credentials come from the environment only:
//   VOLC_REALTIME_APP_ID + VOLC_REALTIME_ACCESS_KEY   (console App ID / Access Token)
//   or VOLC_REALTIME_API_KEY                          (new-console API key, if supported)
// Usage: node tools/probe-realtime.mjs [outDir]
// Questions are synthesized locally with macOS `say`; nothing company-internal is sent.
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {RealtimeDialog} from '../feishu-client/realtime-dialog.mjs';
import {sessionConfig,baseSystemRole,baseSpeakingStyle} from '../feishu-client/fast-slow.mjs';

const out=process.argv[2]||join('verification','fastslow-probe-'+new Date().toISOString().slice(0,10).replaceAll('-',''));
mkdirSync(out,{recursive:true});
const speaker=process.env.VOLC_REALTIME_SPEAKER||'zh_female_vv_jupiter_bigtts';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

function pcmFor(text,name){
  if(process.env.PROBE_AUDIO_DIR)return readFileSync(join(process.env.PROBE_AUDIO_DIR,name+'.pcm'));
  const aiff=join(out,name+'.aiff'),wav=join(out,name+'.wav');
  execFileSync('say',['-v','Tingting','-o',aiff,text]);
  execFileSync('afconvert',['-f','WAVE','-d','LEI16@16000','-c','1',aiff,wav]);
  const data=readFileSync(wav);const at=data.indexOf('data');return data.subarray(at+8);
}
function wav(pcm,rate){
  const h=Buffer.alloc(44);h.write('RIFF',0);h.writeUInt32LE(36+pcm.length,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);
  h.writeUInt32LE(rate,24);h.writeUInt32LE(rate*2,28);h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(pcm.length,40);return Buffer.concat([h,pcm]);
}

// PROVIDERS_FILE lets the probe run where the credentials live (server), without copying them.
const providers=process.env.PROVIDERS_FILE?JSON.parse(readFileSync(process.env.PROVIDERS_FILE,'utf8')):{};
const cred=k=>process.env[k]||providers[k];
const rt=new RealtimeDialog({appId:cred('VOLC_REALTIME_APP_ID'),accessKey:cred('VOLC_REALTIME_ACCESS_KEY'),apiKey:cred('VOLC_REALTIME_API_KEY')||cred('VOLC_SPEECH_API_KEY'),
  session:sessionConfig({speaker,systemRole:baseSystemRole,speakingStyle:baseSpeakingStyle,endSilenceMs:Number(process.env.END_SILENCE_MS)||1000})});
const log=[],t0=Date.now(),mark=(type,extra={})=>{const e={t:Date.now()-t0,type,...extra};log.push(e);console.log(JSON.stringify(e));};
let audio=[],phase='';
rt.on('asrInfo',()=>mark('asrInfo',{phase}));
rt.on('asr',p=>mark('asr',{phase,text:(p.results||[]).map(r=>r.text).join(''),interim:p.results?.[0]?.is_interim}));
rt.on('asrEnded',()=>{mark('asrEnded',{phase});rt.emit('probe:asrEnded');});
rt.on('sentenceStart',p=>mark('sentenceStart',{phase,tts_type:p.tts_type,text:p.text,reply_id:p.reply_id}));
let firstAudio=null;rt.on('audio',b=>{if(firstAudio===null){firstAudio=Date.now()-t0;mark('firstAudio',{phase,bytes:b.length});}audio.push(b);});
rt.on('ttsEnded',p=>{mark('ttsEnded',{phase,reply_id:p.reply_id});rt.emit('probe:ttsEnded');});
rt.on('chat',p=>mark('chat',{phase,content:p.content,reply_id:p.reply_id}));
rt.on('dialogError',p=>mark('dialogError',p));
rt.on('failed',e=>mark('failed',{message:e.message}));
const once=name=>new Promise(r=>rt.once(name,r));
const silence=Buffer.alloc(640);

async function stream(pcm,{trailingMs=3000}={}){
  for(let i=0;i<pcm.length;i+=640){rt.pushAudio(pcm.subarray(i,i+640));await sleep(20);}
  for(let i=0;i<trailingMs/20;i++){rt.pushAudio(silence);await sleep(20);}
}
const results={};
async function run(name,fn){phase=name;firstAudio=null;audio=[];const start=Date.now();try{results[name]=await fn();}catch(e){results[name]={error:e.message};}
  writeFileSync(join(out,name+'-reply.wav'),wav(Buffer.concat(audio),24000));results[name]={...results[name],ms:Date.now()-start};}

try{
  const opened=Date.now();await rt.open();mark('sessionStarted',{ms:Date.now()-opened,logId:rt.logId,dialogId:rt.dialogId});
  const rag=[{title:'本场会议刚才的讨论',content:'林知远：白鹭方案定在周三验收，预算26万元，负责人何晴。青岚方案预算18万，延期到下月。'},{title:'十月目标',content:'十月公司目标：完成 M2 解码试点，覆盖三个战场。'}];
  // 1) Fact question with injected knowledge.
  await run('rag_fact',async()=>{
    const q=pcmFor('Nexus，白鹭方案谁负责，哪天验收？','q1');
    const ended=once('probe:asrEnded');const s=stream(q);await ended;const endAt=Date.now()-t0;rt.ragText(rag);mark('ragSent');
    await Promise.race([once('probe:ttsEnded'),sleep(15000)]);await s;
    const types=log.filter(e=>e.phase==='rag_fact'&&e.type==='sentenceStart').map(e=>e.tts_type);
    return {asrEndedToFirstAudioMs:firstAudio!==null?firstAudio-endAt:null,ttsTypes:types};
  });
  await sleep(1500);
  // 2) Analysis question: model should give a preliminary judgment.
  await run('rag_analysis',async()=>{
    const q=pcmFor('Nexus，白鹭和青岚这两个方案，资源有限的话该先保哪个？','q2');
    const ended=once('probe:asrEnded');const s=stream(q);await ended;const endAt=Date.now()-t0;rt.ragText(rag);
    await Promise.race([once('probe:ttsEnded'),sleep(20000)]);await s;
    return {asrEndedToFirstAudioMs:firstAudio!==null?firstAudio-endAt:null};
  });
  // 3) Bare wake → scripted acknowledgement.
  await sleep(1500);
  await run('bare_wake',async()=>{
    const q=pcmFor('Nexus。','q3');const ended=once('probe:asrEnded');const s=stream(q,{trailingMs:2000});await ended;const endAt=Date.now()-t0;rt.ttsText('在，你说。');
    await Promise.race([once('probe:ttsEnded'),sleep(8000)]);await s;
    return {asrEndedToFirstAudioMs:firstAudio!==null?firstAudio-endAt:null};
  });
  // 4) Slow-brain style: speak a supplement 6 s later with no new question.
  await sleep(6000);
  await run('late_supplement',async()=>{
    const sent=Date.now()-t0;
    try{rt.ttsText('补充一点：白鹭方案的关键风险在交付周期，建议先锁定负责人再定预算。');}catch(e){return {error:e.message};}
    await Promise.race([once('probe:ttsEnded'),sleep(10000)]);
    return {sendToFirstAudioMs:firstAudio!==null?firstAudio-sent:null,played:audio.length>0};
  });
}catch(e){mark('probe_failed',{message:e.message,code:e.code});results.failed={message:e.message,code:e.code};}
finally{
  await rt.close();
  writeFileSync(join(out,'probe.json'),JSON.stringify({at:new Date().toISOString(),speaker,results,log},null,2));
  console.log(JSON.stringify({results},null,2));
  setTimeout(()=>process.exit(0),500);
}
