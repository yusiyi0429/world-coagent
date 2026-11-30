import {randomBytes,timingSafeEqual} from 'node:crypto';
import {WebSocketServer,WebSocket} from 'ws';
import {SpeechClient,ParticipantAsr} from './speech.mjs';
import {createAnswerer} from './model.mjs';
import {WorldReader} from './world.mjs';

const BOT_NAME='Co-Agent · 会议 Demo';
const RECEIPTS=['收到，我先查一下资料。','收到，我想一下。'];
const secret=()=>randomBytes(32).toString('hex');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export class MeetingRuntime {
  constructor({env=process.env,transport=fetch}={}){
    this.env=env;this.transport=transport;this.connections=new Map();this.joining=new Set();this.receiptAudio=new Map();this.receiptWarmups=new Map();
    this.speech=new SpeechClient({key:env.VOLC_SPEECH_API_KEY,ttsResource:env.VOLC_TTS_RESOURCE_ID,asrResource:env.VOLC_ASR_RESOURCE_ID,speaker:env.VOLC_TTS_SPEAKER});
    this.answerer=createAnswerer({key:env.MEETING_MODEL_API_KEY,base:env.MEETING_MODEL_BASE_URL,model:env.MEETING_MODEL,reasoningEffort:env.MEETING_REASONING_EFFORT});
    this.world=new WorldReader({token:env.MEETING_WORLD_READ_TOKEN,includeContext:true});
    this.publicBase=env.PUBLIC_API_BASE_URL?.replace(/\/$/,'');
    if(this.publicBase){const url=new URL(this.publicBase);if(url.protocol!=='https:'||url.search||url.hash||url.username||url.password)throw Error('公网入口必须为独立 HTTPS 地址或路径');}
    this.ready=Boolean(this.publicBase&&env.RECALL_API_KEY&&this.speech.ready);
    if(env.RECALL_REGION&&env.RECALL_REGION!=='ap-northeast-1')throw Error('本 Demo 仅使用已确认的东京区');
    this.recallBase='https://ap-northeast-1.recall.ai';
  }
  state(id){
    const item=this.connections.get(id),session=item?.session||this.sessionFor?.(id);
    const available=Boolean(this.world.ready&&this.worldMeetingAllowed(session));
    return {connection:item?.closed||item?.disconnected?'disconnected':item?.inputConnected?'listening':item?'joining':'not_connected',botId:item?.botId||null,
      playerConnected:Boolean(item?.player?.readyState===WebSocket.OPEN),audioInputConnected:Boolean(item?.inputConnected),
      participants:item?[...item.participants.values()].filter(p=>p.name!==BOT_NAME):[],lastIssue:item?.lastIssue||null,
      canJoin:this.ready&&!item,canLeave:Boolean(item?.botId&&!item.closed),
      companyAccessAvailable:available,companyAccessEnabled:this.worldAllowed(item),
      companyAccessUnavailableReason:available?null:!this.world.ready?'公司本体读取服务尚未配置。':'请先填写 Google Meet 会议链接。',
      companyAccessRequested:available&&Boolean(item?item.companyPreference&&!item.companyPaused:this.companyPreference(session)),companyAccessPaused:Boolean(item?.companyPaused),
      capabilities:{answering:Boolean(this.answerer&&item?.inputConnected&&item?.player?.readyState===WebSocket.OPEN&&!item.closed),meetingAudio:Boolean(item?.inputConnected),ontology:this.world.ready}};
  }
  recover(session){
    if(this.connections.has(session.id))return;
    let botId=null;
    for(const event of session.events()){
      if(event.type==='meeting.bot_created')botId=event.payload.botId;
      if(event.type==='meeting.left')botId=null;
    }
    if(botId)this.connections.set(session.id,{session,botId,disconnected:true,closed:false,expires:0,participants:new Map(),streams:new Map(),companyPreference:this.companyPreference(session),companyUsed:false,companyPaused:false,lastIssue:'服务曾重启，旧参会状态待核对；请先退出该机器人'});
  }
  adapters(id){
    return {answerer:this.answerer?async options=>{
      const item=this.connections.get(id);const approved=item?.approvedAudience;
      let sources=[];const retrievalStarted=Date.now();
      if(this.worldAllowed(item)){
        item.companyUsed=true;options.onStage?.('retrieving');
        try{sources=await this.world.search(options.question,{signal:options.signal});}
        catch(error){if(item)item.lastIssue='公司本体读取失败，未改用其他身份或旧缓存';throw error;}
      }
      options.onStage?.('reasoning');
      const result=await this.answerer({...options,sources});
      if(sources.length&&(!this.worldAllowed(item)||item.approvedAudience!==approved))throw Error('参会范围已变化');
      return {...result,externalSources:sources,metrics:{...result.metrics,retrievalMs:Date.now()-retrievalStarted-(result.metrics?.durationMs||0)}};
    }:null,validateAnswer:this.answerer?.validate,
      validateSources:(sources,options)=>this.worldAllowed(this.connections.get(id))?this.world.revalidate(sources,options):Promise.resolve(false),
      acknowledger:async options=>this.play(id,{...options,answerId:options.answerId+'-ack',text:this.worldAllowed(this.connections.get(id))?RECEIPTS[0]:RECEIPTS[1],timeoutMs:12000,cacheReceipt:true}),
      player:async options=>this.play(id,options),runtimeState:()=>this.state(id),onEvent:event=>this.updateBoard(id,event)};
  }
  warmReceipt(text){
    if(!RECEIPTS.includes(text)||this.receiptAudio.has(text)||this.receiptWarmups.has(text))return;
    const work=(async()=>{const chunks=[];let bytes=0;
      try{await this.speech.synthesize(text,{signal:AbortSignal.timeout(10000),onAudio:pcm=>{bytes+=pcm.length;if(bytes>320000)throw Error('提示语过长');chunks.push(Buffer.from(pcm));}});
        if(bytes&&bytes%2===0&&!this.closing)this.receiptAudio.set(text,Buffer.concat(chunks));
      }catch{/* A failed warmup never blocks joining or answering. */}
      finally{this.receiptWarmups.delete(text);}
    })();this.receiptWarmups.set(text,work);
  }
  updateBoard(id,event){
    const item=this.connections.get(id);if(!item||item.closed)return;
    const p=event.payload;let board;
    if(event.type==='question.opened')board={phase:'listening',label:'正在听你的问题',text:''};
    if(event.type==='answer.started')board={phase:'reasoning',label:'已收到问题',text:''};
    if(event.type==='answer.stage')board={phase:p.stage,label:p.stage==='retrieving'?'正在查公司资料':'正在思考',text:''};
    if(event.type==='answer.generated')board={phase:'speaking',label:'正在回答',text:p.text};
    if(event.type==='answer.completed')board={phase:'listening',label:'回答完毕 · 继续听会',text:item.board?.text||''};
    if(event.type==='answer.stopped')board={phase:'stopped',label:['context_changed_before_playback','critical_context_changed'].includes(p.reason)?'讨论有更新 · 回答已暂停':'回答已停止',text:''};
    if(event.type==='answer.failed')board={phase:'error',label:'本次回答未完成 · 可重新提问',text:''};
    if(event.type==='company.audience_changed')board={phase:'stopped',label:'参会范围变化 · 公司资料已暂停',text:''};
    if(event.type==='context.reset')board={phase:'listening',label:'已清空上下文 · 重新听会',text:''};
    if(event.type==='meeting.player_connected'&&!item.board)board={phase:'listening',label:item.inputConnected?'正在听会':'等待会议收音',text:''};
    if(!board)return;
    item.board={...board,text:String(board.text||'').slice(0,1500)};
    if(item.player?.readyState===WebSocket.OPEN)try{item.player.send(JSON.stringify({type:'board',...item.board}));}catch{}
  }
  companyPreference(session){return session?.events().findLast(e=>e.type==='company.preference_changed')?.payload.enabled??true;}
  worldMeetingAllowed(session){return Boolean(session&&/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(session.store.require(session.id).meetingUrl));}
  audience(item){return item?[...item.participants.values()].filter(p=>p.name!==BOT_NAME).map(p=>p.id).sort().join(','):'';}
  worldAllowed(item){return Boolean(this.world.ready&&item&&!item.closed&&this.worldMeetingAllowed(item.session)&&item.approvedAudience&&item.approvedAudience===this.audience(item));}
  approveCompany(session,enabled){
    const item=this.connections.get(session.id);
    if(!this.world.ready||!this.worldMeetingAllowed(session))throw Error('本场公司资料访问尚不可用');
    const audience=this.audience(item);
    session.stop('company_access_changed');
    if(item){item.companyPreference=Boolean(enabled);item.companyPaused=false;item.approvedAudience=enabled&&audience?audience:null;item.lastIssue=null;}
    session.append('company.preference_changed',{enabled:Boolean(enabled)});
    session.append('company.access_changed',{enabled:Boolean(enabled),participantIds:audience?audience.split(','):[]});
    return {enabled:this.worldAllowed(item)};
  }
  audienceChanged(item){
    if(!item.companyPreference||item.companyPaused)return;
    const audience=this.audience(item);
    if(!item.companyUsed){item.approvedAudience=audience||null;return;}
    if(item.approvedAudience&&item.approvedAudience!==audience){item.approvedAudience=null;item.companyPaused=true;item.session.stop('audience_changed');item.lastIssue='参会人已变化，本场公司资料已暂停，请重新核对参会范围后开启';item.session.append('company.audience_changed',{});}
  }
  resetContext(session,reason='user_reset'){
    const context=session.resetContext(reason),item=this.connections.get(session.id);
    if(item){for(const stream of item.streams.values())stream.close();item.streams.clear();if(!item.companyPaused)item.lastIssue=null;}
    return context;
  }
  async recall(path,body,method='POST'){
    const response=await this.transport(this.recallBase+path,{method,redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{Authorization:this.env.RECALL_API_KEY,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    if(!response.ok)throw Object.assign(Error('Recall 返回 '+response.status),{status:502,code:'RECALL_HTTP_'+response.status});
    const content=await response.text();return content?JSON.parse(content):{};
  }
  async join(session){
    if(!this.ready)throw Error('公网入口或语音、Recall 配置尚未齐备');
    if(this.joining.has(session.id)||this.connections.has(session.id))throw Error('本次会议已有机器人，请先退出');
    const meeting=session.store.require(session.id);if(!meeting.meetingUrl)throw Error('先保存 Google Meet 链接');
    if([...this.connections.values()].some(item=>!item.closed&&item.session.store.require(item.session.id).meetingUrl===meeting.meetingUrl))throw Error('同一会议已有机器人，请先退出原机器人');
    this.joining.add(session.id);
    this.resetContext(session,'new_connection');
    const item={session,botId:null,inputToken:secret(),playerToken:secret(),expires:Date.now()+2*60*60*1000,participants:new Map(),streams:new Map(),pendingPlayback:null,closed:false,inputConnected:false,companyPreference:this.companyPreference(session),companyUsed:false,companyPaused:false};
    this.connections.set(session.id,item);
    try{
      const audioUrl=new URL(this.publicBase+'/ws/recall/'+session.id+'/');audioUrl.protocol='wss:';audioUrl.searchParams.set('token',item.inputToken);
      const mediaUrl=this.publicBase+'/media.html#session='+session.id+'&token='+item.playerToken;
      const bot=await this.recall('/api/v1/bot/',{meeting_url:meeting.meetingUrl,bot_name:BOT_NAME,
        automatic_leave:{waiting_room_timeout:300,noone_joined_timeout:300,everyone_left_timeout:{timeout:10,activate_after:30},in_call_recording_timeout:7200},
        output_media:{camera:{kind:'webpage',config:{url:mediaUrl}}},
        recording_config:{audio_separate_raw:{},realtime_endpoints:[{type:'websocket',url:audioUrl.toString(),events:['audio_separate_raw.data','participant_events.join','participant_events.leave','participant_events.update']}]}});
      if(typeof bot.id!=='string')throw Error('Recall 未返回机器人编号');
      item.botId=bot.id;session.append('meeting.bot_created',{botId:bot.id,region:'ap-northeast-1'});
      this.warmReceipt(item.companyPreference?RECEIPTS[0]:RECEIPTS[1]);
      item.deadline=setTimeout(()=>this.leave(session.id).catch(()=>{item.lastIssue='到时退出失败，请在 Recall 后台核对';}),2*60*60*1000);item.deadline.unref();
      return {botId:bot.id,status:'joining'};
    }catch(error){
      // A timed-out Create Bot may have succeeded. Do not automatically retry it.
      item.closed=true;item.lastIssue='入会请求失败或结果未知，请核对 Recall 后台，勿重复创建';
      session.append('meeting.join_failed',{reason:error.code||'join_result_unknown'});throw error;
    }finally{this.joining.delete(session.id);}
  }
  async leave(id){
    const item=this.connections.get(id);if(!item)return {left:false};
    item.session.stop('leave_meeting');
    if(item.botId&&!item.closed){
      try{await this.recall('/api/v1/bot/'+item.botId+'/leave_call/');}
      catch(error){const status=await this.recall('/api/v1/bot/'+item.botId+'/',undefined,'GET');
        const code=status.status_changes?.at(-1)?.code;
        if(!['done','fatal','call_ended'].includes(code))throw error;
      }
    }
    item.closed=true;item.inputConnected=false;clearTimeout(item.deadline);
    for(const stream of item.streams.values())stream.close();item.player?.close();item.input?.close();
    item.session.append('meeting.left',{botId:item.botId});this.connections.delete(id);return {left:true};
  }
  attach(server,{basePath='',sessionFor}){
    this.sessionFor=sessionFor;
    const sockets=new WebSocketServer({noServer:true,maxPayload:512*1024,perMessageDeflate:false});this.sockets=sockets;
    this.heartbeat=setInterval(()=>{for(const ws of sockets.clients){if(ws.isAlive===false){ws.terminate();continue;}ws.isAlive=false;ws.once('pong',()=>{ws.isAlive=true;});ws.ping();}},25000);this.heartbeat.unref();
    server.on('upgrade',(req,socket,head)=>{
      try{
        const url=new URL(req.url,'http://localhost');const path=basePath&&url.pathname.startsWith(basePath)?url.pathname.slice(basePath.length):url.pathname;
        const match=path.match(/^\/ws\/(recall|player)\/([a-f0-9-]{36})\/$/);if(!match)return socket.destroy();
        const item=this.connections.get(match[2]);if(!item||item.closed||Date.now()>item.expires)return socket.destroy();
        if(match[1]==='recall'){
          if(!equal(url.searchParams.get('token'),item.inputToken))return socket.destroy();
          sockets.handleUpgrade(req,socket,head,ws=>this.receive(item,ws));
        }else sockets.handleUpgrade(req,socket,head,ws=>this.playerHandshake(item,ws));
      }catch{socket.destroy();}
    });
  }
  playerHandshake(item,ws){
    const timer=setTimeout(()=>ws.close(1008,'Authentication required'),3000);timer.unref();
    const first=data=>{
      if(this.closing||item.closed){ws.close(1008);return;}
      let value;try{value=JSON.parse(data.toString());}catch{ws.close(1008);return;}
      if(value.type!=='auth'||!equal(value.token,item.playerToken)){ws.close(1008);return;}
      clearTimeout(timer);if(item.player&&item.player!==ws)item.player.close(1008,'Replaced');
      item.player=ws;ws.send(JSON.stringify({type:'ready'}));if(item.board)ws.send(JSON.stringify({type:'board',...item.board}));
      ws.on('message',raw=>{
        try{const message=JSON.parse(raw.toString()),pending=item.pendingPlayback;
          if(message.type==='played'&&pending&&message.answerId===pending.answerId&&Number.isFinite(message.samples)&&message.samples===pending.samples&&pending.ended){
            pending.resolve({kind:'player_ack',samples:message.samples,listenerAudibility:'not_verified'});
          }
          if(message.type==='playback_error'&&pending&&message.answerId===pending.answerId)pending.reject(Error('云端音频页播放失败'));
        }catch{ws.close(1008);}
      });
      ws.on('close',()=>{if(item.player===ws){item.player=null;item.pendingPlayback?.reject(Error('云端播放器断开'));if(!this.closing&&!item.closed)item.session.stop('player_disconnected');}});
      item.session.append('meeting.player_connected',{});
    };
    ws.once('message',first);ws.once('close',()=>clearTimeout(timer));ws.on('error',()=>{});
  }
  receive(item,ws){
    item.input?.close();item.input=ws;item.inputConnected=true;item.disconnected=false;
    item.session.append('meeting.audio_connected',{});
    ws.on('message',raw=>{
      if(this.closing||item.closed)return;
      try{
        const message=JSON.parse(raw.toString());if(message.data?.bot?.id!==item.botId)return;
        const data=message.data.data,participant=data?.participant;
        if(participant?.id==null)return;
        const id=String(participant.id);if(participant.name===BOT_NAME)return;
        if(message.event==='participant_events.leave'){item.participants.delete(id);this.audienceChanged(item);item.streams.get(id)?.finish();return;}
        item.participants.set(id,{id,name:participant.name||'未知参会人'});this.audienceChanged(item);
        if(message.event!=='audio_separate_raw.data')return;
        const pcm=Buffer.from(data.buffer||'','base64');if(!pcm.length)return;
        if(pcm.length%2||pcm.length>32000*5)throw Error('音频帧无效');
        const at=Date.parse(data.timestamp?.absolute);if(!Number.isFinite(at))throw Error('音频没有有效时间锚');
        if(item.session.context.startedAt!=null&&at<item.session.context.startedAt)return;
        let stream=item.streams.get(id);
        if(!stream||stream.ended){
          if([...item.streams.values()].filter(s=>!s.ended).length>=16)throw Error('同时发言人数达到上限');
          const contextId=item.session.context.id;
          stream=new ParticipantAsr(this.speech,{participantId:id,participantName:participant.name||'',onTranscript:entry=>this.closing||item.closed||item.session.context.id!==contextId?{id:null}:item.session.transcript(entry),onGap:reason=>{if(this.closing||item.closed||item.session.context.id!==contextId)return;item.lastIssue='部分语音识别中断，记录可能有缺口';item.session.append('transcript.gap',{participantId:id,reason});}});
          item.streams.set(id,stream);
        }
        stream.push(pcm,at);
      }catch{item.lastIssue='音频接收出现缺口，请核对转录';item.session.append('transcript.gap',{reason:'audio_frame_rejected'});}
    });
    ws.on('close',()=>{if(item.input===ws){item.inputConnected=false;item.disconnected=true;if(!this.closing&&!item.closed){item.session.stop('audio_disconnected');for(const stream of item.streams.values())stream.finish();item.session.append('meeting.audio_disconnected',{});}}});
    ws.on('error',()=>{});
  }
  async play(id,{answerId,text,signal,timeoutMs=180000,cacheReceipt=false}){
    const item=this.connections.get(id);const ws=item?.player;
    if(!ws||ws.readyState!==WebSocket.OPEN)throw Error('会议播放器尚未连接');
    if(signal.aborted)throw Error('已停止');
    let resolve,reject;const played=new Promise((a,b)=>{resolve=a;reject=b;});played.catch(()=>{});
    const pending={answerId,resolve,reject,samples:0,ended:false};item.pendingPlayback=pending;
    const send=value=>{if(ws.readyState!==WebSocket.OPEN||ws.bufferedAmount>4*1024*1024)throw Error('会议播放连接积压');ws.send(JSON.stringify(value));};
    const abort=()=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'stop',answerId}));reject(Error('已停止'));};
    signal.addEventListener('abort',abort,{once:true});const timer=setTimeout(()=>reject(Error('等待播放回执超时')),timeoutMs);timer.unref();
    try{
      send({type:'start',answerId,sampleRate:16000});
      const cached=cacheReceipt&&RECEIPTS.includes(text)?this.receiptAudio.get(text):null,started=Date.now(),chunks=[];let bytes=0;
      const onAudio=pcm=>{if(signal.aborted)throw Error('已停止');pending.samples+=pcm.length/2;send({type:'audio',answerId,pcm:pcm.toString('base64')});
        if(cacheReceipt&&RECEIPTS.includes(text)){bytes+=pcm.length;if(bytes<=320000)chunks.push(Buffer.from(pcm));}};
      let metrics;
      if(cached){onAudio(cached);metrics={cacheHit:true,audioBytes:cached.length,firstAudioMs:Date.now()-started,sampleRate:16000};}
      else {metrics=await this.speech.synthesize(text,{signal,onAudio});
        if(cacheReceipt&&RECEIPTS.includes(text)&&bytes>0&&bytes<=320000&&!signal.aborted)this.receiptAudio.set(text,Buffer.concat(chunks));}
      pending.ended=true;send({type:'end',answerId});
      const receipt=await played;return {...receipt,synthesis:metrics};
    }catch(error){if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'stop',answerId}));throw error;}
    finally{clearTimeout(timer);signal.removeEventListener('abort',abort);if(item.pendingPlayback===pending)item.pendingPlayback=null;}
  }
  close(){if(this.closing)return;this.closing=true;clearInterval(this.heartbeat);for(const item of this.connections.values()){item.session.stop('server_stopped');item.closed=true;clearTimeout(item.deadline);for(const s of item.streams.values())s.close();}for(const ws of this.sockets?.clients||[])ws.terminate();this.sockets?.close();}
}
