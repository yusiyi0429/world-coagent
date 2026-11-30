import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {PulseMicrophone} from './audio.mjs';

// Real PulseAudio adapter with synthetic PCM; no ASR, model, or meeting involved.
const muted=()=>JSON.parse(execFileSync('pactl',['-f','json','list','sources'],{encoding:'utf8'})).find(source=>source.name==='NexusMicrophone')?.mute;
const tone=Buffer.alloc(16000);
for(let i=0;i<tone.length/2;i++)tone.writeInt16LE(Math.round(4000*Math.sin(2*Math.PI*440*i/16000)),i*2);
let microphone;
try{
  microphone=new PulseMicrophone({speech:{async synthesize(text,{signal,onAudio}){signal.throwIfAborted();await onAudio(tone);}}});
  const receipt=await microphone.play({text:'synthetic',signal:AbortSignal.timeout(5000)});
  assert.equal(receipt.samples,8000);assert.equal(muted(),true);

  const controller=new AbortController();
  microphone.speech={async synthesize(text,{signal,onAudio}){await onAudio(tone);controller.abort();signal.throwIfAborted();}};
  await assert.rejects(microphone.play({text:'synthetic',signal:controller.signal}));
  assert.equal(muted(),true);assert.equal(microphone.current,null);

  let started;
  const ready=new Promise(resolve=>{started=resolve;});
  microphone.speech={async synthesize(text,{signal}){started();await delay(30000,null,{signal});}};
  const pending=microphone.play({text:'synthetic',signal:AbortSignal.timeout(5000)});
  const rejected=assert.rejects(pending);
  await ready;await microphone.close();await rejected;
  assert.equal(muted(),true);assert.equal(microphone.current,null);
  console.log(JSON.stringify({ok:true,syntheticOnly:true,checks:['normal_playback_returns_muted','abort_returns_muted','close_cancels_pending_synthesis'],meetingJoined:false,listenerAudibility:'not_verified'}));
}finally{await microphone?.close();}
