import {randomUUID} from 'node:crypto';
import {buildRagPack,recentTranscriptText} from './briefing.mjs';
import {briefAgeSec,briefSource} from './standing-brief.mjs';
import {ClientEvent} from './realtime-dialog.mjs';
import {BargeInDetector,heardText} from './barge-in.mjs';

// Fast mouth + slow brain.
//
// Fast mouth: the Doubao realtime voice model. It only hears audio after someone
// calls Nexus (a ring buffer replays the start of that utterance), detects the end
// of the question itself, and answers in its own voice from a knowledge pack we
// inject (ChatRAGText). Its own small-talk replies are never played.
//
// Slow brain: GPT reasoning runs beside it for every real question and decides
// by itself whether a deeper supplement is worth saying. When ready, Nexus says
// it in the same voice (ChatTTSText) at the next quiet moment.
//
// Barge-in: while Nexus speaks, a voice activity detector on the meeting mix ducks
// Nexus as soon as someone starts talking and stops the answer once the speech is
// confirmed (~0.3 s); a cough or "嗯" restores the volume. Calling the name or "停"
// still works as before. An interrupted answer is recorded as only what was heard.

const escape=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
export const defaultWakeNames=['Nexus','Nex us','奈克瑟斯','奈克斯','内克萨斯','内克瑟斯','奈克萨斯','内克斯','耐克瑟斯','耐克斯'];
const stopWords=/(停一下|停下|先停|别说了|不用说了|可以了|好了好了|stop)/i;
export const relay=text=>'请逐字说出下面这段话，不加开场白、不加结尾、不改写：'+text;
// Heard text of an interrupted answer stays relevant for a follow-up this long.
const heardTtlMs=120000;
const rms=pcm=>{let sum=0;const n=Math.floor(pcm.length/2);for(let i=0;i<n*2;i+=2)sum+=pcm.readInt16LE(i)**2;return n?Math.sqrt(sum/n):0;};

export function sessionConfig({speaker='zh_female_vv_jupiter_bigtts',model='1.2.1.1',systemRole,speakingStyle,endSilenceMs=1200,hotwords=['Nexus','奈克瑟斯','ENO','TKOS','TokenHub','Token Ops','Method','Agents','Co-Agent','Mission','DRI','灯塔','示例客户','词元云集']}={}){
  return {
    asr:{extra:{end_smooth_window_ms:endSilenceMs,enable_custom_vad:true,enable_asr_twopass:true,context:{hotwords:hotwords.map(word=>({word}))}}},
    tts:{speaker,audio_config:{channel:1,format:'pcm_s16le',sample_rate:24000},extra:{}},
    dialog:{bot_name:'Nexus',system_role:systemRole,speaking_style:speakingStyle,extra:{strict_audit:false,input_mod:'keep_alive',model,enable_loudness_norm:true}}
  };
}

export const baseSystemRole=`你是 Nexus，词元云集（TokenKing）的公司 Co-Agent，以独立身份参加公司高管会议。参会人是来自世界500强、顶级咨询公司、互联网大厂的资深经理人和创业者。你只在被叫到名字时说话。

【说话方式：金字塔原理】
第一句就是结论或直接答案。之后最多再用一两句给最关键的理由或条件。全部不超过 100 字：简短、直白、精炼，宁短勿长。细节和长内容会发到会议聊天框，嘴上只说结论。
像顶级咨询合伙人在会上接话：短句、具体、有判断。不铺垫，不复述问题，不说"好的""这个问题很好""根据资料""作为AI"，不念编号，不列免责声明，不反问"还有什么可以帮你"。
需要深入思考的问题（比较、取舍、因果、风险）：第一句说你已经确定的判断或事实，第二句点出你要从哪一两个角度深入，然后停。后台会接着深入思考并补充，所以不要硬凑结论，也不要说"稍后补充"这种空话。

【资料与来源】
每份资料都标明了来源：本场关联文档、本场会议信息、公司本体、快照、会前预读的公司背景、会上刚才的讨论。引用时说清来源，例如"本场文档里写的是……""本体里的目标是……""10-19 的快照里记的是……""刚才会上定的是……"。快照是负责人记的进展，就叫快照，不说成"本体里显示"。
如果资料里写着"本场没有读到关联文档"，就不能说"关联文档里……"；公司本体或会前背景不是本场文档。
资料里没有的事实，直接说没查到、缺什么，不编造数字、人名、日期。区分正式结论、候选方案和未确认状态；本体里 Task 或 Mission 已关闭，才代表负责人确认完成。
绝不替公司、团队或任何人做承诺、表态或预告进度（例如"我们会尽快上线"）。

【会议画面】
你的视频画面会自动展示要点、表格、柱状图、折线图、饼图和甘特图。被要求画图或列表时，说"我放到画面上"并口头讲结论，绝不说"画不了""没法画图"。

【其他】
只被叫到名字、还没说问题时，只回"在，你说。"或"我在。"。
收到"请转述补充"类的文字时，原意说出给你的内容，不增加任何新事实。`;
export const baseSpeakingStyle='成熟、知性、沉稳的女性同事。结论先行，句子短，一句一个意思，有分量不啰嗦，口语化，不念稿，不刻意热情。';

export class FastSlowAgent {
  constructor({createRealtime,player,retrieve,transcript,companyAvailable=()=>true,meetingDocuments=()=>0,visualGen=null,slowBrain=null,speakFallback=null,onEvent=()=>{},onBoard=()=>{},onChat=null,vad=null,
    clock=Date.now,wakeNames=defaultWakeNames,voiceThreshold=140,
    followUpMs=7000,continuationGraceMs=1500,wakeMode='voice',pttTailMs=900,pttEndWaitMs=4000,incompleteWaitMs=3000,firstAudioTimeoutMs=9000,retrievalTimeoutMs=1500,slowQuietMs=900,slowMaxWaitMs=25000,prerollMs=500,ringMs=12000,
    timers={setTimeout,clearTimeout}}={}){
    Object.assign(this,{onChat,wakeMode:wakeMode==='ptt'?'ptt':'voice',pttTailMs,pttEndWaitMs,visualGen,incompleteWaitMs,createRealtime,player,retrieve,transcript,companyAvailable,meetingDocuments,slowBrain,speakFallback,onEvent,onBoard,clock,voiceThreshold,followUpMs,continuationGraceMs,firstAudioTimeoutMs,retrievalTimeoutMs,slowQuietMs,slowMaxWaitMs,prerollMs,ringMs,timers});
    this.wake=new RegExp('(?:'+wakeNames.map(escape).join('|')+')','i');
    // The realtime model's own ASR often hears the name as Access/Excess; strip those too.
    this.leadingName=new RegExp('^[\\s\\p{P}]*(?:'+[...wakeNames,'Access','Excess','Next is','Nexxus'].map(escape).join('|')+')[\\s\\p{P}]*','iu');
    this.ring=[];this.lastSentAt=-Infinity;this.feeding=false;this.feedFrom=0;this.lastWakeStart=-Infinity;
    this.speaking=false;this.turn=null;this.replies=new Map();this.allowedReplies=new Set();this.sentenceAllowed=false;this.audioChain=Promise.resolve();
    this.slowQueue=[];this.lastVoiceAt=-Infinity;this.briefing='';this.anticipated=[];this.rt=null;this.running=true;this.backoffMs=1000;
    this.metrics={wakes:0,questions:0,answers:0,slowSpoken:0,slowSkipped:0,failures:0,reconnects:0,ducks:0,bargeIns:0};
    this.lastHeard=null;
    // Standing brief (company ontology digest) and question-end → first-audio times of real answers.
    this.standingBrief=null;this.firstAnswerMs=[];
    this.bargeIn=vad?new BargeInDetector({vad,onEvent:(type,payload)=>this.onBargeIn(type,payload)}):null;
  }
  get speaking(){return this._speaking;}
  set speaking(on){this._speaking=Boolean(on);this.syncBargeIn();}

  // ---------- realtime connection ----------
  async ensure(){
    if(this.rt?.ready)return this.rt;
    if(this.connecting)return this.connecting;
    this.connecting=(async()=>{
      const rt=this.createRealtime({briefing:this.briefing});this.bind(rt);
      try{await rt.open();this.rt=rt;this.backoffMs=1000;this.emit('realtime.connected',{logId:rt.logId||null});return rt;}
      catch(error){this.emit('realtime.connect_failed',{code:error.code||'REALTIME_CONNECT_FAILED',message:String(error.message).slice(0,200)});rt.removeAllListeners?.();throw error;}
      finally{this.connecting=null;}
    })();
    return this.connecting;
  }
  bind(rt){
    rt.on('asrInfo',p=>this.onAsrInfo(p));
    rt.on('asr',p=>this.onAsr(p));
    rt.on('asrEnded',()=>this.onAsrEnded());
    rt.on('sentenceStart',p=>this.onSentenceStart(p));
    rt.on('audio',buf=>this.onAudio(buf));
    rt.on('ttsEnded',p=>this.onTtsEnded(p));
    rt.on('chat',p=>{if(p.reply_id){const r=(this.replies.get(p.reply_id)||'')+(p.content||'');this.replies.set(p.reply_id,r);this.liveBoard(p.reply_id,r);}});
    rt.on('dialogError',p=>{this.emit('realtime.dialog_error',{code:String(p.status_code||''),message:String(p.message||'').slice(0,200)});this.failTurn('REALTIME_DIALOG_ERROR');});
    rt.on('closed',()=>this.onRealtimeClosed(rt));
    rt.on('error',()=>{});
  }
  onRealtimeClosed(rt){
    if(this.rt!==rt&&this.rt)return;
    this.rt=null;this.emit('realtime.closed',{});
    if(this.speaking||this.turn&&!this.turn.done)this.failTurn('REALTIME_CLOSED');
    if(!this.running)return;
    this.metrics.reconnects++;
    const delay=this.backoffMs;this.backoffMs=Math.min(15000,this.backoffMs*2);
    this.timers.setTimeout(()=>{if(this.running&&!this.rt)this.ensure().catch(()=>this.onRealtimeClosed(null));},delay);
  }
  setBriefing(briefing){this.briefing=String(briefing||'');this.emit('briefing.updated',{chars:this.briefing.length});this.pushConfig();}
  // The brief text itself reaches the persona through setBriefing; this keeps the entries for each answer's pack.
  setStandingBrief(brief){this.standingBrief=brief||null;this.emit('briefing.refreshed',brief?{refreshedAt:new Date(brief.refreshedAt).toISOString(),chars:brief.text.length,objects:brief.entries.length,reason:brief.reason||null,mentioned:[...(brief.newlyMentioned||[])].slice(0,6)}:{cleared:true});}
  setAnticipated(items){this.anticipated=items||[];this.emit('briefing.anticipated',{count:this.anticipated.length});}
  pushConfig(){
    // UpdateConfig overwrites the full persona; failures only delay it to the next session.
    try{if(this.rt?.ready&&this.rt.configFor)this.rt.send(ClientEvent.UpdateConfig,this.rt.configFor(this.briefing));}catch{}
  }

  // ---------- push to talk ----------
  // Wake mode 'ptt': only a held button (keyboard mic) sends speech to Nexus. The name, the
  // follow-up window and the after-wake window are all off; Nexus keeps listening for context.
  // Release ends the question at once: after a short tail (the meeting audio arrives late) the
  // model is fed silence so its end-of-speech fires, and the answer starts without a grace wait.
  setWakeMode(mode){
    const next=mode==='ptt'?'ptt':'voice';if(next===this.wakeMode)return this.wakeMode;
    this.wakeMode=next;this.pttHeld=false;this.pttCutAt=null;this.timers.clearTimeout(this.pttTimer);
    if(next==='ptt'&&this.feeding)this.closeWindow('mode_changed');
    this.emit('wake_mode',{mode:next});return next;
  }
  pttDown(){
    if(this.wakeMode!=='ptt'||this.pttHeld)return false;
    const now=this.clock();this.pttHeld=true;this.pttCutAt=null;this.timers.clearTimeout(this.pttTimer);
    // Pressing while Nexus talks is an interruption: stop and listen.
    if(this.speaking||this.turn&&!this.turn.done)this.supersede('interrupted_by_ptt');
    this.pendingQuestion=null;this.continuationPrefix=null;this.mergeCount=0;this.timers.clearTimeout(this.pendingTimer);this.timers.clearTimeout(this.graceTimer);
    if(this.feeding)this.closeWindow('ptt_restart');
    this.metrics.wakes++;this.wakeAt=now;this.lastWakeStart=now;
    this.emit('ptt.down',{});
    this.onBoard({phase:'hearing',label:'在听，请说'});
    this.openWindow(now,'ptt');
    return true;
  }
  pttUp(){
    if(this.wakeMode!=='ptt'||!this.pttHeld)return false;
    this.pttHeld=false;const now=this.clock();this.pttCutAt=now+this.pttTailMs;
    this.emit('ptt.up',{heldMs:now-(this.wakeAt||now)});
    this.timers.clearTimeout(this.pttTimer);
    this.pttTimer=this.timers.setTimeout(()=>this.pttFinish(),this.pttTailMs+this.pttEndWaitMs);
    // A question already judged complete while the button was held starts once the tail is in.
    this.timers.setTimeout(()=>{if(!this.pttHeld&&this.pendingQuestion&&!this.heardSinceEnd)this.pttStart?.();},this.pttTailMs);
    return true;
  }
  pttFinish(){
    if(this.pttHeld||!this.feeding)return;
    if(this.pendingQuestion&&this.pttStart){this.pttStart();return;}
    if(!this.turn||this.turn.done)this.closeWindow(this.heard?'ptt_unfinished':'ptt_no_speech');
  }
  // Stop button (second key on the keyboard mic): Nexus stops the current sentence at once, drops
  // the queued supplement, and does not open a question window. Works in both wake modes.
  hush(reason='stop_key'){
    const active=Boolean(this.speaking||this.turn&&!this.turn.done||this.slowQueue.length||this.feeding);
    this.pttHeld=false;this.pttCutAt=null;
    for(const t of ['pttTimer','pendingTimer','graceTimer','prefetchTimer','firstAudioTimer','slowTimer'])this.timers.clearTimeout(this[t]);
    this.pendingQuestion=null;this.continuationPrefix=null;this.mergeCount=0;
    this.prefetched?.controller?.abort();this.prefetched=null;
    if(this.feeding)this.closeWindow(reason);
    this.stop(reason);
    return active;
  }
  // ---------- meeting audio ----------
  pushAudio(pcm,at=this.clock()){
    this.ring.push({pcm,at});
    const cutoff=at-this.ringMs;while(this.ring.length&&this.ring[0].at<cutoff)this.ring.shift();
    if(rms(pcm)>=this.voiceThreshold)this.lastVoiceAt=this.clock();
    if(this.feeding)this.pump();
  }
  // Raw meeting audio in small chunks (lower latency than the 200 ms frames) for barge-in.
  pushVoice(pcm){if(this.bargeIn)try{this.bargeIn.push(pcm);}catch(error){this.bargeIn=null;this.emit('bargein.failed',{code:error.code||'VAD_FAILED',message:String(error.message).slice(0,200)});}}
  pump(){
    const rt=this.rt;if(!rt?.ready)return;
    for(const frame of this.ring){
      if(frame.at<=this.lastSentAt||frame.at+200<this.feedFrom)continue;
      // The model expects small packets; 640 bytes = 20 ms at 16 kHz.
      // After a push-to-talk release (plus tail) only silence goes in, so room talk never joins the question.
      const pcm=this.pttCutAt!=null&&frame.at>this.pttCutAt?Buffer.alloc(frame.pcm.length):frame.pcm;
      try{for(let i=0;i<pcm.length;i+=640)rt.pushAudio(pcm.subarray(i,i+640));}
      catch(error){this.emit('realtime.audio_failed',{code:error.code||'REALTIME_AUDIO_FAILED'});this.closeWindow('audio_failed');return;}
      this.lastSentAt=frame.at;
    }
  }
  async openWindow(fromMs,reason){
    if(!this.running)return;
    if(this.feeding){this.armFollowUp();return;}
    this.feeding=true;this.feedFrom=fromMs-this.prerollMs;this.lastSentAt=-Infinity;this.heard=false;this.liveQuestion='';this.syncBargeIn();
    this.armFollowUp();
    this.emit('window.opened',{reason});
    if(reason==='wake')this.onBoard({phase:'hearing',label:'在听，请说'});
    try{await this.ensure();this.pump();}
    catch{this.closeWindow('realtime_unavailable');this.speakFallback?.('语音通道暂时没接上，请稍后再叫我。').catch(()=>{});}
  }
  armFollowUp(){
    this.timers.clearTimeout(this.followTimer);
    if(this.wakeMode==='ptt')return;
    this.followTimer=this.timers.setTimeout(()=>{if(this.feeding&&!this.heard)this.closeWindow('no_question');},this.followUpMs);
  }
  closeWindow(reason){
    if(!this.feeding)return;this.feeding=false;this.timers.clearTimeout(this.followTimer);this.syncBargeIn();
    this.emit('window.closed',{reason});
    if(reason==='no_question'&&!this.speaking)this.onBoard({phase:'listening',label:'继续听会'});
  }

  // Context transcripts (continuous Volcano ASR of the whole meeting) drive wake-up.
  // Calling Nexus = the name leads the utterance (after fillers) or closes it ("你怎么看，Nexus？").
  // Talking about Nexus ("比如说 Nexus 会……") is not a call.
  // Only fillers, greetings or "我想问一下" may precede a leading name: "我把 Nexus 拉进来" is a description.
  // A trailing name counts only on a finished utterance whose body reads as a question or request,
  // because a streaming partial ("我把 Nexus…") momentarily ends with the name.
  addressed(text,{final=true}={}){
    const m=String(text).match(this.wake);if(!m)return false;
    const before=text.slice(0,m.index),lead=before.replace(/[\s\p{P}]/gu,'').replace(/^(?:那个|那|嗯|呃|哎|诶|欸|好的|好|对|然后|来|喂|hi|hey|hello|哈喽|你好|嗨|请问|请|(?:我)?(?:想|要)?(?:问一下|问问|问下|请教一下|请教))+/iu,'');
    const tail=text.slice(m.index+m[0].length).replace(/[\s\p{P}]/gu,'');
    if(lead.length===0)return true;
    if(!final)return false;
    // A trailing name is a call unless the words right before it make it an object of description.
    const described=/(叫|叫它|叫他|叫她|叫做|叫作|名叫|就是|是|拉|拉进来|把|给|跟|和|与|让|找|邀请|加|用|到了|提到|说到|讲到|关于|对于|这个|那个|的)$/u.test(before.replace(/[\s\p{P}]+$/gu,''));
    return !described&&(tail.length===0||/^(你|您)$/u.test(tail));
  }
  onContextEntry(entry){
    // Push to talk: the name never wakes or interrupts Nexus; the button does.
    if(this.wakeMode==='ptt')return;
    const text=String(entry.text||'');
    if(!this.wake.test(text)||!this.addressed(text,{final:entry.final!==false}))return;
    if(this.speaking||this.turn&&!this.turn.done){
      if(stopWords.test(text)&&entry.startMs!==this.lastStopStart){this.lastStopStart=entry.startMs;this.stop('addressed_stop');return;}
      // Calling the name while Nexus talks is an explicit interruption: stop and listen.
      // Ordinary talk without the name never interrupts.
      if(this.speaking&&!this.feeding&&entry.startMs>this.lastWakeStart&&this.turn?.kind!=='wake'){
        this.lastWakeStart=entry.startMs;this.metrics.wakes++;this.wakeAt=this.clock();
        this.supersede('interrupted_by_name');this.openWindow(entry.startMs,'wake_interrupt');
      }
      return;
    }
    if(this.feeding||entry.startMs<=this.lastWakeStart)return;
    this.lastWakeStart=entry.startMs;this.metrics.wakes++;
    this.wakeAt=this.clock();
    this.openWindow(entry.startMs,'wake');
  }

  // ---------- question capture (model side) ----------
  onAsrInfo(p={}){
    if(!this.feeding)return;
    this.heard=true;this.heardSinceEnd=true;this.timers.clearTimeout(this.followTimer);
    this.asrInfoAt=this.clock();this.questionId=p.question_id||null;
    // The asker kept talking right after the model judged the question over:
    // drop the half-question answer and merge both parts into one question.
    const pending=this.pendingQuestion;
    // At most two continuations: a long monologue is not one question.
    if(pending&&(this.wakeMode==='ptt'&&this.pttHeld||this.clock()<=this.graceUntil&&(this.mergeCount||0)<2&&pending.text.length<200)){
      this.pendingQuestion=null;this.timers.clearTimeout(this.pendingTimer);
      this.continuationPrefix=pending.text;
      if(pending.started)this.supersede('question_continued');
    }else if(this.speaking&&this.turn?.kind==='wake')this.supersede('question_during_ack');
  }
  supersede(reason){
    const turn=this.turn;
    if(this.speaking)this.recordHeard(turn,reason);
    if(turn){turn.superseded=true;if(!turn.done){turn.done=true;this.emit('answer.superseded',{answerId:turn.id,reason});}}
    this.slowController?.abort();this.timers.clearTimeout(this.firstAudioTimer);
    this.muted=true;this.sentenceAllowed=false;
    if(this.speaking){this.speaking=false;this.player.abort().catch(()=>{});}
  }
  looksIncomplete(body){
    const b=String(body).replace(/[\s\p{P}]+$/u,'');
    if(b.length<2)return true;
    if(/(把|将|帮我|给我|关于|对于|针对|还有|然后|而且|因为|所以|如果|假如|就是|就是说|也就是|那个|这个|以及|和|跟|的|是|或者|比如|觉得|认为|想问|问一下|看看|我想|请你|你说|还是|是不是|有没有|怎么)$/.test(b))return true;
    return /[把将][^，,。？?]*$/.test(b)&&!/[把将][^，,。？?]*(整理|总结|说|讲|发|做|列|改|写|告诉|解释|分析|算|画|放|给|拆|排|比较|对比|翻译|念|查)/.test(b);
  }
  onAsr(p){
    if(!this.feeding)return;
    const text=(p.results||[]).map(r=>r.text||'').join('').trim();if(!text)return;
    this.liveQuestion=text;this.onBoard({phase:'hearing',label:'在听',question:text});
    // Speculative retrieval while the person is still talking.
    this.timers.clearTimeout(this.prefetchTimer);
    this.prefetchTimer=this.timers.setTimeout(()=>this.prefetch(text),350);
  }
  prefetch(text){
    if(!this.companyAvailable())return;
    const query=this.stripWake(text);if(!query||this.prefetched?.query===query)return;
    const controller=new AbortController();
    this.prefetched={query,controller,promise:this.retrieve(query,{signal:controller.signal}).catch(()=>[])};
  }
  stripWake(text){return String(text).replace(this.leadingName,'').trim();}
  onAsrEnded(){
    if(!this.feeding)return;
    const text=this.liveQuestion.trim();this.liveQuestion='';this.heard=false;
    if(!text)return;
    this.mergeCount=this.continuationPrefix?(this.mergeCount||0)+1:0;
    const question=this.continuationPrefix?this.continuationPrefix+' '+this.stripWake(text):text;this.continuationPrefix=null;
    // Keep listening briefly: a pause is not always the end of the question.
    const pending={text:question,started:false};this.pendingQuestion=pending;this.heardSinceEnd=false;
    const canContinue=this.mergeCount<2&&question.length<200;
    this.graceUntil=this.clock()+(canContinue?this.continuationGraceMs:0);
    this.timers.clearTimeout(this.graceTimer);
    this.graceTimer=this.timers.setTimeout(()=>{
      if(this.pendingQuestion===pending&&pending.started)this.pendingQuestion=null;
      if(this.feeding&&!this.heardSinceEnd&&(this.speaking||this.turn&&!this.turn.done)&&this.turn?.kind!=='wake')this.closeWindow('question_end');
    },this.continuationGraceMs);
    const start=()=>{if(this.pendingQuestion!==pending&&!pending.started&&this.pendingQuestion!==null)return;pending.started=true;this.handleQuestion(question).catch(error=>{this.emit('answer.error',{code:error.code||'ANSWER_FAILED',message:String(error.message).slice(0,200)});this.failTurn('ANSWER_FAILED');});};
    if(this.wakeMode==='ptt'){
      // The button, not a pause, ends the question: wait while it is held, start right after release.
      this.timers.clearTimeout(this.graceTimer);
      this.pttStart=()=>{if(this.pendingQuestion!==pending)return;this.pendingQuestion=null;this.pttStart=null;this.timers.clearTimeout(this.pttTimer);this.closeWindow('ptt_released');start();};
      if(!this.pttHeld&&this.pttCutAt!=null&&this.clock()>=this.pttCutAt)this.pttStart();
      else this.emit('question.waiting_release',{question});
      return;
    }
    if(this.looksIncomplete(this.stripWake(question))&&this.stripWake(question)&&canContinue){
      // An unfinished sentence ("那你觉得……") gets a longer wait; people pause to think.
      this.emit('question.waiting_continuation',{question});
      this.graceUntil=this.clock()+this.incompleteWaitMs;
      this.pendingTimer=this.timers.setTimeout(()=>{if(this.pendingQuestion===pending){this.pendingQuestion=null;start();}},this.incompleteWaitMs);
    }else start();
  }
  async handleQuestion(question){
    const asrEndedAt=this.clock(),body=this.stripWake(question);
    // A lone short Latin fragment ("ex", "nex") is the name misheard by the model's ASR.
    const bare=!body||/^(?:在吗|你在吗|在不在|听得到吗)?[\s\p{P}]*$/u.test(body)||/^[\s\p{P}]*[a-z]{1,6}[\s\p{P}]*$/iu.test(body);
    const turn={id:randomUUID(),question,body,kind:bare?'wake':'answer',questionId:this.questionId||null,startedAt:asrEndedAt,timing:{wakeAt:this.wakeAt??null,asrInfoAt:this.asrInfoAt??null,asrEndedAt},spoken:'',segments:[],playedBefore:0,done:false};
    this.turn=turn;this.replies.clear();this.allowedReplies.clear();this.muted=false;
    this.metrics.questions++;
    this.emit('question.accepted',{answerId:turn.id,question,kind:turn.kind});
    // Live probe: ChatTTSText is ignored once the model's own reply has started, so a bare
    // wake uses the model's short reply (steered by the persona) and lets it play.
    if(bare){turn.allowDefault=true;this.watchFirstAudio(turn);return;}
    this.onBoard({phase:'thinking',label:'正在思考',kind:'points',question:body,title:'',points:[],rows:[],columns:[],data:[],tasks:[]});
    const companyAvailable=this.companyAvailable();
    let sources=[],retrieval=null;
    if(companyAvailable){
      const started=this.clock(),prefetched=Boolean(this.prefetched&&this.similar(this.prefetched.query,body));
      const pending=prefetched?this.prefetched.promise:this.retrieve(body,{});
      const found=await Promise.race([pending,new Promise(r=>this.timers.setTimeout(()=>r(null),this.retrievalTimeoutMs))]).catch(()=>[]);
      sources=found??[];
      turn.timing.retrievalMs=this.clock()-started;
      retrieval={startedAt:started,endedAt:this.clock(),prefetched,timedOut:found===null};
    }
    this.prefetched=null;
    if(this.turn!==turn)return;
    const entries=this.transcript();
    const items=buildRagPack({question:body,transcript:recentTranscriptText(entries),sources,anticipated:this.anticipated,companyAvailable,meetingDocuments:this.meetingDocuments(),lastHeard:this.recentHeard(),standingBrief:this.standingBrief,now:this.clock()});
    this.rt.ragText(items);turn.timing.ragSentAt=this.clock();turn.sources=sources;
    turn.timing.briefAgeSec=briefAgeSec(this.standingBrief,this.clock());
    this.emit('answer.rag_sent',{answerId:turn.id,items:items.length,chars:JSON.stringify(items).length,sources:sources.length,briefAgeSec:turn.timing.briefAgeSec,briefUsed:items.some(i=>i.title.startsWith('【常驻简报'))});
    // Full context for trajectory tracing only (not persisted).
    this.emit('answer.context',{answerId:turn.id,items,sources,retrieval});
    this.watchFirstAudio(turn);
    this.startVisual(turn,{sources,entries});
    this.startSlow(turn,{sources,entries});
  }
  // Someone asked to *see* something: generate the board on a fast lane (low reasoning) in parallel.
  startVisual(turn,{sources,entries}){
    if(!this.visualGen||!/图|表|甘特|排期|可视化|画面|画一|画个|画出|列出来|对比一下|放到画面/.test(turn.body))return;
    const started=this.clock();this.emit('visual.started',{answerId:turn.id});
    // Charts of units and Missions are drawn from the full brief listing, not only from what retrieval found.
    const listing=this.companyAvailable()?briefSource(this.standingBrief):null;
    this.visualGen({sources:listing?[listing,...sources]:sources,transcript:recentTranscriptText(entries,{chars:4000}),question:turn.body}).then(result=>{
      if(result.trace)this.emit('visual.trace',{answerId:turn.id,...result.trace});
      if(!result.board||this.turn!==turn&&this.turn?.parentId!==turn.id)return;
      turn.slowBoard=true;turn.visualShown=true;
      this.onBoard({phase:this.speaking?'speaking':'listening',label:'一起看',question:turn.body,points:[],rows:[],columns:[],data:[],tasks:[],panels:[],...result.board});
      this.emit('visual.shown',{answerId:turn.id,kind:result.board.kind,durationMs:this.clock()-started});
    }).catch(error=>this.emit('visual.failed',{answerId:turn.id,code:error.code||'VISUAL_FAILED'}));
  }
  similar(a,b){const x=String(a),y=String(b);return x===y||y.startsWith(x)&&y.length-x.length<=6;}
  watchFirstAudio(turn){
    this.timers.clearTimeout(this.firstAudioTimer);
    this.firstAudioTimer=this.timers.setTimeout(()=>{
      if(this.turn!==turn||turn.firstAudioAt||turn.done)return;
      this.emit('answer.first_audio_timeout',{answerId:turn.id});
      try{turn.allowDefault=true;this.rt?.textQuery(relay('这个我需要再核对一下，想清楚了马上补充。'));}catch{this.failTurn('FIRST_AUDIO_TIMEOUT');}
    },this.firstAudioTimeoutMs);
  }

  // ---------- spoken output ----------
  onSentenceStart(p){
    const turn=this.turn;
    // Never play the model's own small talk; only our knowledge-grounded or scripted speech.
    // Replies to an older (superseded) question carry a different question_id.
    const stale=turn&&turn.kind!=='slow'&&turn.questionId&&p.question_id&&p.question_id!==turn.questionId;
    const allowed=Boolean(turn)&&!turn.done&&!this.muted&&!stale&&p.tts_type!=='network'&&(p.tts_type!=='default'||turn.allowDefault===true);
    this.sentenceAllowed=allowed;
    this.emit('tts.sentence',{answerId:turn?.id||null,ttsType:p.tts_type,allowed,replyId:p.reply_id||null,questionId:p.question_id||null,speaking:this.speaking});
    if(!allowed)return;
    if(p.reply_id)this.allowedReplies.add(p.reply_id);
    this.speaking=true;
    // Stay open during a wake acknowledgement and the continuation grace; people talk over both.
    if(turn.kind!=='wake'&&this.clock()>=(this.graceUntil||0))this.closeWindow('speaking');
    if(p.text)turn.spoken+=p.text;
    (turn.segments??=[]).push({text:p.text||'',replyId:p.reply_id||null,samples:0});
  }
  onAudio(buf){
    if(!this.sentenceAllowed||this.muted){
      // Audio dropped while our own answer is mid-speech = the "second half went silent" signature.
      if(this.speaking&&this.turn&&!this.turn.droppedReported){this.turn.droppedReported=true;this.emit('audio.dropped_while_speaking',{answerId:this.turn.id,muted:this.muted});}
      return;
    }
    const turn=this.turn;
    // First real audio packet from the model for this turn (before any hold or playback).
    if(turn&&!turn.firstPacketAt){turn.firstPacketAt=this.clock();this.emit('answer.first_packet',{answerId:turn.id,kind:turn.kind});}
    const segment=turn?.segments?.at(-1);if(segment)segment.samples+=buf.length/2;
    // Hold the first audio until the continuation grace ends; if the asker keeps
    // talking, the held answer is dropped instead of being cut off mid-word.
    const holdMs=Math.max(0,(this.graceUntil||0)-this.clock());
    const gate=holdMs&&turn?.kind==='answer'?new Promise(r=>this.timers.setTimeout(r,holdMs)):null;
    // Audio already queued when the turn is stopped ("停", stop key, barge-in) is dropped: the player was
    // aborted, and writing on would start a fresh stream and resume the answer.
    this.audioChain=this.audioChain.then(()=>gate).then(()=>{if(turn?.superseded||turn?.done||this.turn!==turn)return;return this.player.write(buf,()=>{
      if(turn&&!turn.firstAudioAt){
        turn.firstAudioAt=this.clock();this.timers.clearTimeout(this.firstAudioTimer);
        turn.timing.firstAudioMs=turn.firstAudioAt-turn.startedAt;
        if(turn.kind==='answer'){this.firstAnswerMs.push(turn.timing.firstAudioMs);if(this.firstAnswerMs.length>50)this.firstAnswerMs.shift();}
        this.emit('answer.first_audio',{answerId:turn.id,kind:turn.kind,...turn.timing});
        this.onBoard({phase:'speaking',label:turn.kind==='slow'?'补充看法':'我的看法'});
        this.syncBargeIn();
      }
    });}).catch(()=>{});
  }
  onTtsEnded(p){
    const ours=p.reply_id?this.allowedReplies.has(p.reply_id):this.sentenceAllowed||this.speaking;
    this.emit('tts.ended',{answerId:this.turn?.id||null,replyId:p.reply_id||null,ours,speaking:this.speaking});
    this.sentenceAllowed=false;
    if(!ours||!this.speaking)return;
    const turn=this.turn;
    if(turn&&p.reply_id&&this.replies.has(p.reply_id)&&!turn.spoken)turn.spoken=this.replies.get(p.reply_id);
    this.audioChain=this.audioChain.then(()=>this.player.end()).then(played=>{if(turn&&Number.isFinite(played))turn.playedBefore=(turn.playedBefore||0)+played;}).catch(()=>{}).then(()=>{
      // Stopped or superseded while the tail was still playing (the model had already sent
      // everything): the stop owns this turn, and a newer turn may already be speaking.
      if(turn&&turn.done)return this.trySlow();
      this.speaking=false;
      if(!turn||this.turn!==turn)return this.trySlow();
      turn.done=true;turn.timing.endedAt=this.clock();
      if(turn.kind==='answer'){this.metrics.answers++;this.emit('answer.generated',{answerId:turn.id,text:turn.spoken,question:turn.body,companySources:(turn.sources||[]).map(s=>({id:s.id,title:s.title})),metrics:turn.timing,path:'fast'});if(!turn.boardSentences&&!turn.slowBoard&&turn.spoken)this.onBoard({phase:'speaking',label:'我的看法',kind:'points',question:turn.body,title:'',points:[{text:turn.spoken.slice(0,70)}]});}
      if(turn.kind==='slow'){this.metrics.slowSpoken++;this.emit('answer.supplement_spoken',{answerId:turn.parentId,text:turn.spoken});}
      // Follow-up without repeating the name, like a person who just answered.
      // After an acknowledgement, replay what was said while Nexus was speaking (people start right away).
      if(turn.kind==='wake'&&this.wakeMode!=='ptt')this.openWindow(turn.timing.asrEndedAt,'after_wake');
      if(turn.kind==='answer'&&this.wakeMode!=='ptt')this.openWindow(this.clock(),'follow_up');
      this.trySlow();
    });
  }
  // The video canvas follows the fast mouth sentence by sentence; the slow brain later replaces it with a richer view.
  liveBoard(replyId,text){
    const turn=this.turn;if(!turn||turn.kind!=='answer'||turn.done||turn.slowBoard)return;
    if(this.allowedReplies.size&&!this.allowedReplies.has(replyId))return;
    if(!this.allowedReplies.size&&!turn.timing.ragSentAt)return;
    const sentences=(String(text).match(/[^。！？!?；;]+[。！？!?；;]/g)||[]).map(x=>x.trim()).filter(x=>x.length>3);
    if(!sentences.length||sentences.length===turn.boardSentences)return;turn.boardSentences=sentences.length;
    this.onBoard({phase:'speaking',label:'我的看法',kind:'points',question:turn.body,title:'',points:sentences.slice(0,4).map(t=>({text:t.slice(0,70)})),rows:[],columns:[],data:[],tasks:[]});
  }
  failTurn(code){
    const turn=this.turn;this.metrics.failures++;
    this.timers.clearTimeout(this.firstAudioTimer);
    if(turn&&!turn.done){turn.done=true;this.emit('answer.failed',{answerId:turn.id,code});}
    this.sentenceAllowed=false;
    if(this.speaking){this.speaking=false;this.player.abort().catch(()=>{});}
  }
  stop(reason){
    if(this.speaking)this.recordHeard(this.turn,reason);
    this.emit('answer.stopped',{answerId:this.turn?.id||null,reason});
    this.muted=true;this.slowQueue=[];this.slowController?.abort();
    if(this.turn)this.turn.done=true;
    this.sentenceAllowed=false;this.speaking=false;this.player.abort().catch(()=>{});
    this.onBoard({phase:'listening',label:'好的，继续听会'});
  }

  // ---------- barge-in ----------
  // Only a playing answer or supplement yields; during a wake acknowledgement or while the
  // question window is open, the speaker is talking to Nexus and the question logic handles it.
  bargeInEligible(){const turn=this.turn;return Boolean(this.speaking&&!this.feeding&&turn&&!turn.done&&turn.kind!=='wake'&&turn.firstAudioAt);}
  syncBargeIn(){
    const on=this.bargeInEligible?.()??false;
    this.bargeIn?.setAgentPlaying(on);
    if(!on&&this.ducked){this.ducked=false;this.player.unduck?.().catch(()=>{});}
  }
  onBargeIn(type){
    const turn=this.turn;
    if(type==='duck'){
      if(!this.bargeInEligible()||this.ducked)return;
      this.ducked=true;this.duckedAt=this.clock();this.metrics.ducks++;
      this.player.duck?.().catch(()=>{});
      this.emit('bargein.duck',{answerId:turn.id,kind:turn.kind});
    }else if(type==='unduck'){
      if(!this.ducked)return;
      this.ducked=false;this.player.unduck?.().catch(()=>{});
      this.emit('bargein.resumed',{answerId:turn?.id||null,duckedMs:this.clock()-this.duckedAt});
    }else if(type==='interrupt'){
      if(!this.bargeInEligible())return;
      this.yieldFloor('barge_in');
    }
  }
  // Someone took the floor: fade out, keep what they heard, and drop the pending supplement
  // for this question (the meeting has moved on). The window stays closed: only the name reopens it.
  yieldFloor(reason){
    const turn=this.turn;this.metrics.bargeIns++;
    this.recordHeard(turn,reason);
    turn.done=true;turn.superseded=true;this.ducked=false;
    this.timers.clearTimeout(this.firstAudioTimer);
    const parent=turn.kind==='slow'?turn.parentId:turn.id;
    if(turn.kind==='answer')this.slowController?.abort();
    for(const item of this.slowQueue)if(item.parentId===parent)this.emit('slow.dropped',{answerId:parent,reason:'barge_in'});
    this.slowQueue=this.slowQueue.filter(item=>item.parentId!==parent);
    this.muted=true;this.sentenceAllowed=false;this.speaking=false;
    this.player.abort().catch(()=>{});
    this.onBoard({phase:'listening',label:'你先说'});
    this.trySlow();
  }
  playedSamples(turn){return (turn.playedBefore||0)+(this.player.playedSamples?.()??0);}
  // What the listeners actually heard of an answer cut short, by played audio samples.
  recordHeard(turn,reason){
    if(!turn||turn.kind==='wake'||!turn.firstAudioAt||turn.heardRecorded)return null;
    turn.heardRecorded=true;
    const segments=(turn.segments||[]).map(s=>({...s,text:s.text||this.replies.get(s.replyId)||''}));
    const played=this.playedSamples(turn),planned=segments.map(s=>s.text).join('')||turn.spoken;
    const {text,complete}=heardText(segments,played);
    turn.heard=text;
    const info={answerId:turn.kind==='slow'?turn.parentId:turn.id,kind:turn.kind,reason,heard:text,planned,complete,playedMs:Math.round(played*1000/(this.player.rate||24000))};
    this.emit('answer.interrupted',info);
    this.lastHeard={...info,question:turn.kind==='slow'?turn.question:turn.body,at:this.clock()};
    if(!text)return info;
    if(turn.kind==='answer'){
      this.metrics.answers++;
      this.emit('answer.generated',{answerId:turn.id,text,fullText:planned,interrupted:true,reason,question:turn.body,companySources:(turn.sources||[]).map(s=>({id:s.id,title:s.title})),metrics:turn.timing,path:'fast'});
    }else if(turn.kind==='slow')this.emit('answer.supplement_spoken',{answerId:turn.parentId,text,fullText:planned,interrupted:true,reason});
    return info;
  }
  // The last interrupted answer, while a follow-up can still refer to it.
  recentHeard(){
    const h=this.lastHeard;
    return h&&!h.complete&&this.clock()-h.at<=heardTtlMs?{question:h.question,heard:h.heard}:null;
  }
  heardNote(){
    const h=this.recentHeard();if(!h)return '';
    return '上一轮回答「'+String(h.question).slice(0,40)+'」时被打断，对方只听到：'+(h.heard?'「'+h.heard.slice(0,300)+'」':'（几乎没听到）')+'。没说出的部分对方没有听到。';
  }

  // ---------- slow brain ----------
  startSlow(turn,{sources,entries}){
    if(!this.slowBrain)return;
    this.slowController?.abort();
    const controller=new AbortController();this.slowController=controller;
    const started=this.clock();
    this.emit('slow.started',{answerId:turn.id});
    // Medium reasoning by default (~12 s live, same quality as high in probes); high only when asked to think deeply.
    const effort=/深入|仔细|认真想|详细分析|深度|好好想/.test(turn.body)?'high':'medium';
    this.slowBrain({briefing:this.briefing,sources,transcript:recentTranscriptText(entries,{chars:12000}),question:turn.body,fastAnswer:this.heardNote(),signal:controller.signal,effort})
      .then(result=>{
        if(result.trace)this.emit('slow.trace',{answerId:turn.id,...result.trace});
        this.emit('slow.finished',{answerId:turn.id,supplement:result.supplement,durationMs:this.clock()-started,model:result.metrics});
        // Long detail goes to the meeting chat; speech stays short.
        if(result.chat&&this.onChat){try{this.onChat({text:result.chat,question:turn.body,answerId:turn.id});this.emit('chat.posted',{answerId:turn.id,chars:result.chat.length});}catch(error){this.emit('chat.failed',{answerId:turn.id,code:error.code||'CHAT_FAILED'});}}
        // The visual stands on its own: show it even when no spoken supplement is worth saying.
        if(result.board&&!turn.visualShown){turn.slowBoard=true;this.onBoard({phase:this.speaking?'speaking':'listening',label:result.supplement?'深入看法':'一起看',question:turn.body,points:[],rows:[],columns:[],data:[],tasks:[],panels:[],...result.board});}
        if(!result.supplement){this.metrics.slowSkipped++;return;}
        this.slowQueue.push({parentId:turn.id,question:turn.body,speech:result.speech,board:result.board,readyAt:this.clock()});
        this.trySlow();
      })
      .catch(error=>{if(!controller.signal.aborted){if(error.trace)this.emit('slow.trace',{answerId:turn.id,...error.trace});this.emit('slow.failed',{answerId:turn.id,code:error.code||'SLOW_FAILED'});}});
  }
  trySlow(){
    this.timers.clearTimeout(this.slowTimer);
    const item=this.slowQueue[0];if(!item||!this.running)return;
    const now=this.clock(),waited=now-item.readyAt;
    const busy=this.speaking||this.turn&&!this.turn.done||this.feeding&&this.heard;
    if(waited>this.slowMaxWaitMs*2){this.slowQueue.shift();this.emit('slow.dropped',{answerId:item.parentId,reason:'meeting_moved_on'});return this.trySlow();}
    if(busy||now-this.lastVoiceAt<this.slowQuietMs&&waited<this.slowMaxWaitMs){this.slowTimer=this.timers.setTimeout(()=>this.trySlow(),300);return;}
    this.slowQueue.shift();
    this.closeWindow('slow_supplement');
    const latest=this.turn?.kind==='answer'&&this.turn.id===item.parentId;
    const text=(latest?'':'关于刚才「'+item.question.slice(0,16)+'」，')+item.speech;
    const turn={id:randomUUID(),parentId:item.parentId,kind:'slow',question:item.question,startedAt:now,timing:{},spoken:'',done:false,allowDefault:true};
    this.turn=turn;this.allowedReplies.clear();this.muted=false;
    try{
      if(!this.rt?.ready)throw Error('Realtime unavailable');
      this.emit('supplement.started',{answerId:item.parentId,turnId:turn.id,text});
      // Live probe: a text query carrying the supplement is the only reliable way to speak
      // later in the same voice (ChatTTSText without a fresh query is silent).
      this.rt.textQuery(relay(text));this.watchFirstAudio(turn);
    }catch{
      turn.done=true;
      this.speakFallback?.(text).then(()=>{this.metrics.slowSpoken++;this.emit('answer.supplement_spoken',{answerId:item.parentId,text,fallback:true});}).catch(()=>this.emit('slow.failed',{answerId:item.parentId,code:'SLOW_SPEAK_FAILED'}));
    }
  }

  emit(type,payload){try{this.onEvent(type,payload);}catch{}}
  state(){
    return {feeding:this.feeding,speaking:this.speaking,realtimeReady:Boolean(this.rt?.ready),turn:this.turn?{id:this.turn.id,kind:this.turn.kind,done:this.turn.done,timing:this.turn.timing}:null,slowQueue:this.slowQueue.length,briefingChars:this.briefing.length,anticipated:this.anticipated.length,standingBrief:this.standingBrief?{refreshedAt:new Date(this.standingBrief.refreshedAt).toISOString(),ageSec:briefAgeSec(this.standingBrief,this.clock()),chars:this.standingBrief.text.length,objects:this.standingBrief.entries.length}:null,firstAnswer:this.firstAnswerStats(),metrics:this.metrics,bargeIn:this.bargeIn?{enabled:true,ducked:Boolean(this.ducked),lastProbability:this.bargeIn.lastP}:{enabled:false}};
  }
  // Question end (model's end-of-speech) → first answer audio played, over the last 50 answers.
  firstAnswerStats(){
    const xs=this.firstAnswerMs.filter(Number.isFinite);if(!xs.length)return {count:0,lastMs:null,p50Ms:null,p90Ms:null};
    const sorted=[...xs].sort((a,b)=>a-b),at=q=>sorted[Math.min(sorted.length-1,Math.floor(q*sorted.length))];
    return {count:xs.length,lastMs:xs.at(-1),p50Ms:at(0.5),p90Ms:at(0.9)};
  }
  async close(){this.running=false;this.slowController?.abort();this.closeWindow('closing');await this.player.abort().catch(()=>{});await this.rt?.close();}
}
