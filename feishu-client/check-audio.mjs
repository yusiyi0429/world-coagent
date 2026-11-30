import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';

// Synthetic loopback only; never captures the physical microphone or a meeting.
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const pulse=(...args)=>execFileSync('pactl',args,{encoding:'utf8',timeout:5000});
const captures=[];
const rms=data=>{if(!data.length)return 0;let sum=0;for(let i=0;i+1<data.length;i+=2)sum+=data.readInt16LE(i)**2;return Math.sqrt(sum/(data.length/2));};
const capture=device=>{const chunks=[];const child=spawn('parec',['--device='+device,'--raw','--format=s16le','--rate=16000','--channels=1'],{stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',chunk=>chunks.push(chunk));child.on('error',()=>{});captures.push(child);return ()=>Buffer.concat(chunks);};
try{
  const sources=JSON.parse(pulse('-f','json','list','sources'));
  assert.ok(sources.some(source=>source.name==='NexusMicrophone'));
  assert.ok(sources.some(source=>source.name==='MeetingAudio.monitor'));
  const receive=capture('MeetingAudio.monitor'),microphone=capture('NexusMicrophone');
  pulse('set-source-mute','NexusMicrophone','0');await delay(400);
  const tone=Buffer.alloc(16000*2);for(let i=0;i<16000;i++)tone.writeInt16LE(Math.round(5000*Math.sin(2*Math.PI*440*i/16000)),i*2);
  const sender=spawn('pacat',['--playback','--device=NexusMic','--raw','--format=s16le','--rate=16000','--channels=1','--latency-msec=50'],{stdio:['pipe','ignore','pipe']});
  sender.stdin.end(tone);await new Promise((resolve,reject)=>{sender.on('error',reject);sender.on('close',code=>code===0?resolve():reject(Error('Playback failed')));});await delay(250);
  const outputRms=rms(microphone()),crossRms=rms(receive());assert.ok(outputRms>500,'Virtual microphone did not receive the synthetic tone');assert.ok(crossRms<2,'Output audio leaked into the meeting receive bus');
  console.log(JSON.stringify({ok:true,syntheticOnly:true,virtualMicrophoneRms:Math.round(outputRms),receiveBusRms:Math.round(crossRms),isolated:true,meetingJoined:false}));
}finally{pulse('set-source-mute','NexusMicrophone','1');for(const child of captures)child.kill('SIGTERM');}
