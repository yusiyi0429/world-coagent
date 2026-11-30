import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
const execAsync=promisify(execFile);

// Streams 24 kHz s16le realtime-model audio into the virtual meeting microphone.
// The microphone source stays muted except while one utterance is playing.
// Barge-in (after auricle's playback worklet): duck() lowers the sink to about a quarter
// amplitude while someone may be cutting in, unduck() restores it, and abort() fades out
// over ~15 ms before cutting. Audio already handed to pacat is beyond our reach, so gain
// is applied on the NexusMic sink, which changes what is heard immediately.
export const DUCK_VOLUME='-12dB',FULL_VOLUME='0dB';
export class StreamPlayer {
  constructor({sink='NexusMic',source='NexusMicrophone',rate=24000,latencyMs=60,fadeMs=15,spawnImpl=spawn,exec=(cmd,args)=>execAsync(cmd,args,{timeout:5000}),clock=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
    Object.assign(this,{sink,source,rate,latencyMs,fadeMs,spawnImpl,exec,clock,sleep});this.current=null;this.ducked=false;this.volumeChain=Promise.resolve();this.stopping=null;
  }
  get active(){return Boolean(this.current);}
  async mute(on=true){await this.exec('pactl',['set-source-mute',this.source,on?'1':'0']);}
  // Volume changes run in order so a quick duck -> unduck can never land reversed.
  volume(level){
    const run=this.volumeChain.then(()=>this.exec('pactl',['set-sink-volume',this.sink,level])).catch(()=>{});
    this.volumeChain=run;return run;
  }
  duck(){if(!this.current||this.ducked)return Promise.resolve(false);this.ducked=true;return this.volume(DUCK_VOLUME).then(()=>true);}
  unduck(){if(!this.ducked)return Promise.resolve(false);this.ducked=false;return this.volume(FULL_VOLUME).then(()=>true);}
  begin(){
    if(this.current)return this.current;
    const child=this.spawnImpl('pacat',['--playback','--device='+this.sink,'--raw','--format=s16le','--rate='+this.rate,'--channels=1','--latency-msec='+this.latencyMs],{stdio:['pipe','ignore','pipe']});
    child.stdin.on('error',()=>{});child.stderr?.resume();
    const closed=new Promise(resolve=>child.once('close',resolve));
    const current={child,closed,opened:null,bytes:0,startedAt:null,playEndAt:0};this.current=current;
    child.once('error',()=>{if(this.current===current)this.current=null;});
    return current;
  }
  async write(pcm,onStart){
    const current=this.begin();
    if(!current.opened){
      current.opened=(async()=>{await this.stopping;await this.mute(false).catch(()=>{});})();
      await current.opened;current.startedAt=this.clock();current.playEndAt=current.startedAt+this.latencyMs;onStart?.();
    }else await current.opened;
    if(this.current!==current||current.child.stdin.destroyed)return;
    current.bytes+=pcm.length;
    // Playback clock: audio is heard back to back, after any gap where nothing was queued.
    current.playEndAt=Math.max(current.playEndAt,this.clock())+pcm.length/2/this.rate*1000;
    if(!current.child.stdin.write(pcm))await once(current.child.stdin,'drain').catch(()=>{});
  }
  // Samples of the current utterance that have actually come out of the speaker so far.
  playedSamples(current=this.current){
    if(!current?.startedAt)return 0;
    const queued=current.bytes/2,pendingMs=Math.max(0,current.playEndAt-this.clock());
    return Math.max(0,Math.min(queued,Math.round(queued-pendingMs*this.rate/1000)));
  }
  // Wait until queued audio has played, then mute. Returns the samples played.
  async end(){
    const current=this.current;if(!current)return 0;
    current.child.stdin.end();
    const playMs=current.bytes/(this.rate*2)*1000,elapsed=current.startedAt?this.clock()-current.startedAt:0;
    await Promise.race([current.closed,new Promise(r=>setTimeout(r,Math.max(0,playMs-elapsed)+1500))]);
    if(this.current===current)this.current=null;
    current.child.kill('SIGTERM');await this.mute(true).catch(()=>{});
    if(this.ducked){this.ducked=false;await this.volume(FULL_VOLUME);}
    return current.bytes/2;
  }
  // Hard stop with a short fade instead of a click. Returns the samples played before the cut.
  async abort({fadeMs=this.fadeMs}={}){
    const current=this.current;this.current=null;
    const played=this.playedSamples(current),fade=Boolean(current?.startedAt)&&fadeMs>0,wasDucked=this.ducked;this.ducked=false;
    const stop=(async()=>{
      if(fade)for(const level of ['-6dB','-14dB','-30dB']){await this.volume(level);await this.sleep(fadeMs/3);}
      current?.child.kill('SIGTERM');
      await this.mute(true).catch(()=>{});
      // Back to full volume behind the muted source, ready for the next utterance.
      if(fade||wasDucked)await this.volume(FULL_VOLUME);
    })().catch(()=>{});
    this.stopping=stop;
    await stop;
    if(this.stopping===stop)this.stopping=null;
    return played;
  }
}
