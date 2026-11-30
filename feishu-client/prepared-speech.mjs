import {abortable} from '../server/abortable.mjs';
// At most two sentence preparations are held by the session. No microphone is opened here.
export function prepareSpeech(speech,{text,signal,maxBytes=32000*60,generationTimeoutMs=30000}={}){
  const controller=new AbortController(),combined=AbortSignal.any([controller.signal,...(signal?[signal]:[])]);
  // Limit synthesis, not the lifetime of successfully prepared audio waiting its turn.
  const generation=AbortSignal.any([combined,AbortSignal.timeout(generationTimeoutMs)]);
  const chunks=[],started=Date.now(),metrics={};let bytes=0,ended=false,error,wake,resolveReady,rejectReady;
  const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});ready.catch(()=>{});
  const notify=()=>{wake?.();wake=null;};
  const done=abortable(()=>speech.synthesize(text,{signal:generation,onAudio:pcm=>{
    generation.throwIfAborted();metrics.firstChunkMs??=Date.now()-started;resolveReady();bytes+=pcm.length;if(bytes>maxBytes)throw Object.assign(Error('Sentence audio exceeds buffer limit'),{code:'SPEECH_BUFFER_LIMIT'});chunks.push(Buffer.from(pcm));notify();
  }}),generation).then(value=>{ended=true;metrics.completedMs=Date.now()-started;if(!bytes)rejectReady(Error('No speech audio'));notify();return value;},failure=>{error=failure;rejectReady(failure);ended=true;notify();throw failure;});
  done.catch(()=>{});
  return {done,ready,metrics,cancel:()=>{controller.abort();notify();},async *audio(){
    while(true){combined.throwIfAborted();if(chunks.length){yield chunks.shift();continue;}if(error)throw error;if(ended)return;
      await new Promise(resolve=>{wake=resolve;const abort=()=>{combined.removeEventListener('abort',abort);notify();};combined.addEventListener('abort',abort,{once:true});const previous=wake;wake=()=>{combined.removeEventListener('abort',abort);previous();};});
    }
  }};
}
