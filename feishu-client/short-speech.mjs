// Cache only a fixed list of public interaction cues. No company answer or
// private source text is cached here. Each playback gets its own cancellation.
export class ShortSpeech {
  constructor(speech,texts){this.speech=speech;this.allowed=new Set(texts);this.clips=new Map();}
  async load(text){
    if(!this.allowed.has(text))throw Error('Not a fixed interaction cue');
    if(!this.clips.has(text)){
      const loading=(async()=>{const chunks=[];let bytes=0;await this.speech.synthesize(text,{signal:AbortSignal.timeout(15000),onAudio:pcm=>{bytes+=pcm.length;if(bytes>32000*12)throw Error('Interaction cue too long');chunks.push(Buffer.from(pcm));}});if(!bytes)throw Error('Empty interaction cue');return Buffer.concat(chunks);})();
      this.clips.set(text,loading);loading.catch(()=>{if(this.clips.get(text)===loading)this.clips.delete(text);});
    }
    return this.clips.get(text);
  }
  async prepare(text,signal){
    signal?.throwIfAborted();
    const loading=this.load(text);let cancel;
    const aborted=signal?new Promise((_,reject)=>{cancel=()=>reject(signal.reason||Error('Cue cancelled'));signal.addEventListener('abort',cancel,{once:true});}):null;
    let pcm;try{pcm=await (aborted?Promise.race([loading,aborted]):loading);}finally{if(cancel)signal.removeEventListener('abort',cancel);}
    signal?.throwIfAborted();
    return {done:Promise.resolve(),cancel(){},async *audio(){signal?.throwIfAborted();yield pcm;}};
  }
}
