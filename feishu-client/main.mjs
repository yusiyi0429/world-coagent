import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {isIP} from 'node:net';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {SpeechClient} from '../server/speech.mjs';
import {MeetingStore} from '../server/store.mjs';
import {MeetingSession} from '../server/session.mjs';
import {createAnswerer} from '../server/model.mjs';
import {WorldReader} from '../server/world.mjs';
import {PulseMicrophone,receiveMeetingAudio} from './audio.mjs';
import {VoiceLoop} from './voice-loop.mjs';
import {MeetingKnowledge} from './knowledge.mjs';
import {MeetingBoard,answerBoard} from './board.mjs';
import {FastWake} from './fast-wake.mjs';
import {ShortSpeech} from './short-speech.mjs';
import {voiceProfile} from './voice-profile.mjs';
import {createSentenceAnswerer} from '../server/sentence-stream.mjs';
import {prepareSpeech} from './prepared-speech.mjs';
import {groundedVisual} from './visuals.mjs';
import {explicitMathTable} from './math-request.mjs';
import {createTurnEndJudge} from './turn-end.mjs';
import {NativeCaptions} from './native-captions.mjs';
import {MeetingAudience} from './audience.mjs';
import {requestsExternalKnowledge,useMeetingDocuments} from './source-policy.mjs';
import {createDecisionModel,decisionModel} from './decision-model.mjs';
import {MeetingMaterials} from './meeting-materials.mjs';
import {MeetingDocumentReader} from './meeting-documents.mjs';

const directory=process.env.NEXUS_DATA_DIR||'/data';
await mkdir(directory,{recursive:true,mode:0o700});
const env=JSON.parse(await readFile(join(directory,'providers.json'),'utf8'));
let controlToken;
try{controlToken=(await readFile(join(directory,'control-token'),'utf8')).trim();}
catch(error){if(error.code!=='ENOENT')throw error;controlToken=randomBytes(32).toString('hex');await writeFile(join(directory,'control-token'),controlToken,{mode:0o600});}
if(!/^[a-f0-9]{64}$/.test(controlToken))throw Error('Invalid control credential');
const cameraToken=(await readFile(join(directory,'camera-token'),'utf8')).trim();
if(!/^[a-f0-9]{64}$/.test(cameraToken))throw Error('Invalid camera reader credential');
const board=new MeetingBoard();
const speech=new SpeechClient({key:env.VOLC_SPEECH_API_KEY,ttsResource:env.VOLC_TTS_RESOURCE_ID,asrResource:env.VOLC_ASR_RESOURCE_ID,speaker:voiceProfile.speaker,speechRate:voiceProfile.speechRate,speechInstruction:voiceProfile.instruction,asrHotwords:['Nexus','奈克瑟斯','内克萨斯','内克瑟斯','奈克萨斯','奈克斯','内克斯']});
const modelTransport=(url,options)=>{
  const target=new URL(url),host=target.host;
  if(target.hostname==='host.docker.internal'&&isIP(env.NEXUS_MODEL_GATEWAY_IP)===4){
    target.hostname=env.NEXUS_MODEL_GATEWAY_IP;
    return fetch(target,{...options,headers:{...options.headers,Host:host}});
  }
  return fetch(url,options);
};
const reasoningMode='auto';
const modelConfig={key:env.MEETING_MODEL_API_KEY,base:env.MEETING_MODEL_BASE_URL,model:'wangsu/gpt-6.1-sol',transport:modelTransport};
const receiptModelConfig={...modelConfig,model:'aliyun/qwen3.8-flash',reasoningEffort:'none'};
const decisions=process.env.NEXUS_DECISION_BASE_URL?createDecisionModel({base:process.env.NEXUS_DECISION_BASE_URL}):null;
// Address classification stays quick; answer effort follows semantic selection.
const answerer=createAnswerer({...modelConfig,reasoningEffort:'low',visualBoard:true});
const sentenceAnswerer=createSentenceAnswerer({...modelConfig,mode:reasoningMode,routeTimeoutMs:20000,routeRetries:0,reasoningRouter:decisions?.route});
if(!answerer||!speech.ready)throw Error('Missing voice/model providers');
const world=new WorldReader({token:env.MEETING_WORLD_READ_TOKEN,includeContext:true});
const knowledge=new MeetingKnowledge();
const microphone=new PulseMicrophone({speech});await microphone.mute();
const wakeText='在，你说。',questionReceiptText='听到了。',failureText='这次没答完，请再叫我一次。',progressText='我还在核对，稍等一下。',accessFailureText='公司资料暂时无法核对，这次回答已暂停。',captureFailureText='这次问题没有完整收好，请再叫我，把问题重新说一遍。',shortSpeech=new ShortSpeech(speech,[wakeText,questionReceiptText,failureText,progressText,accessFailureText,captureFailureText]);
const cuePlayer=async options=>microphone.play({...options,prepared:await shortSpeech.prepare(options.text,options.signal)});
// Only fixed public cues are synthesized ahead of time; meeting-document preparation is separate.
void (async()=>{for(const text of [wakeText,questionReceiptText,failureText,progressText,accessFailureText,captureFailureText]){try{await shortSpeech.load(text);}catch{}}})();
const store=new MeetingStore(join(directory,'feishu-meetings.sqlite'));
const meetingNo=process.env.NEXUS_MEETING_NO||'100000006';
if(!/^\d{9,12}$/.test(meetingNo))throw Error('Invalid Feishu meeting number');
const meeting=store.list().find(m=>store.events(m.id).some(e=>['meeting.external_connection','meeting.client_ready'].includes(e.type)&&e.payload.meetingNo===meetingNo))||store.create({title:process.env.NEXUS_MEETING_TITLE||'Nexus 飞书听会'});
// UI membership is checked by the operator. A short, explicit lease is required
// for company sources until a trustworthy live roster feed has been implemented.
let issue=null,closing=false,loop,knowledgeReady=false,companyHistoryUsed=false;
const audience=new MeetingAudience({meetingNo,meetingId:process.env.NEXUS_MEETING_ID||''});
const companyAllowed=()=>!closing&&audience.valid&&world.ready;
const materials=new MeetingMaterials({meetingId:audience.meetingId,meetingNo,reader:new MeetingDocumentReader(),allowed:companyAllowed});
const session=new MeetingSession(store,meeting.id,{
  streamAnswers:true,
  deferSpeechDuringAnswer:true,
  prepareSpeech:options=>prepareSpeech(speech,options),
  failureNotifier:options=>cuePlayer({...options,text:options.reason?accessFailureText:failureText}),
  progressNotifier:options=>cuePlayer({...options,text:progressText}),
  segmentBoard:(segment,context)=>{
    const visual=groundedVisual(segment.board,{...context,text:segment.text,sourceIds:segment.sourceIds});
    if(segment.board&&!visual)session.append('answer.visual_rejected',{answerId:session.current.id,reason:'unverifiable_data'});
    return visual||(segment.type==='visual'?null:{kind:'points',...answerBoard(segment),explicit:Boolean(segment.board)});
  },
  answerer:async options=>{
    const job=session.current;
    if(companyHistoryUsed&&!companyAllowed()){
      await options.onSegment({type:'sentence',text:'公司资料问答已暂停，需要先核对当前参会人。',sourceIds:[]});
      return {metrics:{companyPaused:true}};
    }
    const lease=audience.version;let sources=[];const knowledgeRequested=requestsExternalKnowledge(options.question,{hasMeetingDocuments:materials.state().documentCount>0}),retrievalStart=Date.now(),retrievalTiming={};
    const timed=async(name,promise)=>{const started=Date.now();try{return await promise;}finally{retrievalTiming[name]=Date.now()-started;}};
    if(companyAllowed()){
      companyHistoryUsed=true;job.companyAccessUsed=true;session.append('company.access_used',{});
      options.onStage?.('retrieving');
      const preparedMeetingSources=materials.sources(options.question,{documents:useMeetingDocuments(options.question)});
      const groups=await Promise.all([timed('ontologyMs',world.search(options.question,{signal:options.signal})),knowledgeRequested?timed('knowledgeMs',knowledge.search(options.question,{signal:options.signal})):Promise.resolve([])]);sources=[...groups.flat(),...preparedMeetingSources];
      if(knowledgeRequested)knowledgeReady=true;
      if(!companyAllowed()||lease!==audience.version)throw Error('Audience approval expired');
    }
    const retrievalMs=Date.now()-retrievalStart;
    const math=explicitMathTable(options.question);
    if(math){
      session.append('answer.reasoning_selected',{answerId:job.id,effort:'none',reason:'explicit_math_tool',routeSource:'deterministic_calculation'});
      await options.onSegment({type:'sentence',text:math.text,sourceIds:[]});
      await options.onVisual?.({type:'visual',board:math.board,sourceIds:[]});
      return {metrics:{model:'deterministic_arithmetic',reasoningEffort:'none',retrievalMs,...retrievalTiming,knowledgeRequested:false}};
    }
    options.onStage?.('reasoning');const deliver=async(segment,visualOnly=false)=>{
      if(sources.length&&(!companyAllowed()||lease!==audience.version))throw Error('Audience approval expired');
      await (visualOnly?options.onVisual:options.onSegment)?.({...segment,externalSources:sources});
    };
    const result=await sentenceAnswerer({...options,sources,onReasoningSelected:selection=>session.append('answer.reasoning_selected',{answerId:job.id,...selection}),onReasoningFallback:value=>session.append('decision.fallback',{task:'route',...value}),onSegment:segment=>deliver(segment),onVisual:segment=>deliver(segment,true),allowKnowledgeLookup:false});
    if(sources.length&&(!companyAllowed()||lease!==audience.version))throw Error('Audience approval expired');
    return {...result,metrics:{...result.metrics,retrievalMs,...retrievalTiming,knowledgeRequested},externalSources:sources};
  },
  validateAnswer:answerer.validate,
  validateSources:async(sources,options)=>{
    if(!companyAllowed())return false;
    const wiki=sources.filter(s=>s.origin==='feishu_knowledge'),meetingSources=sources.filter(s=>['feishu_meeting_document','feishu_meeting_context'].includes(s.origin)),ontology=sources.filter(s=>!['feishu_knowledge','feishu_meeting_document','feishu_meeting_context'].includes(s.origin));
    const valid=await Promise.all([world.revalidate(ontology,options),knowledge.revalidate(wiki,options),meetingSources.length?materials.revalidate(meetingSources,options):true]);
    return companyAllowed()&&valid.every(Boolean);
  },
  acknowledger:options=>loop.acknowledgeQuestion(options),
  player:options=>{
    if(session.current?.companyAccessUsed&&!companyAllowed())throw Error('Company audience approval expired');
    return microphone.play({...options,onStart:()=>{board.set({phase:'speaking',label:'我的看法'});options.onStart?.();}});
  },
  onEvent:event=>{
    board.event(event);
    if(event.type!=='transcript.entry')console.log(JSON.stringify({at:new Date().toISOString(),type:event.type,stage:event.payload.stage,reason:event.payload.reason,code:event.payload.code}));

  }
});
companyHistoryUsed=session.contextEvents().some(e=>e.type==='company.access_used'||e.type==='answer.generated'&&e.payload.companySources?.length);
const guardedJudge=(fallback,task)=>async options=>{
  if(!decisions)return fallback(options);
  try{return await decisions.end(options);}
  catch(error){options.signal?.throwIfAborted();session.append('decision.fallback',{task,code:String(error.code||'DECISION_UNAVAILABLE').slice(0,60),fallback:receiptModelConfig.model});return fallback(options);}
};
loop=new VoiceLoop({speech,session,twoStageWake:true,auxiliaryReceipt:true,lowLatencyQuestions:true,classifyQuestionEnd:guardedJudge(createTurnEndJudge(receiptModelConfig),'native_end'),classifyAuxiliaryEnd:guardedJudge(createTurnEndJudge(receiptModelConfig),'auxiliary_end'),wakeResponder:options=>cuePlayer({...options,text:wakeText}),questionResponder:options=>cuePlayer({...options,text:questionReceiptText}),captureFailureResponder:options=>cuePlayer({...options,text:captureFailureText}),classifyAddress:answerer.classifyAddress,onState:state=>{
  if(state.type==='asr_gap'){issue='语音转录有缺口';board.set({phase:'error',label:'收音暂时中断',points:[],title:''});}
  if(state.type==='wake')board.set({...board.clear(),phase:'hearing',label:'我在，请说'});
  if(state.type==='capture_failed')board.set({...board.clear(),phase:'error',label:'有一段没听清，请重新提问'});
  if(state.type==='wake_failed')issue='唤醒提示未播出';
  if(state.type==='wake_acknowledged'&&issue==='唤醒提示未播出')issue=null;
  if(state.type==='question_receipt'&&['audio_pause','auxiliary_semantic'].includes(state.origin))board.set({phase:'hearing',label:'听到了，正在整理'});
  if(['checking_question_end','question_continues'].includes(state.type))board.set({phase:'hearing',label:state.type==='question_continues'?'我还在听，你继续':'正在确认问题是否说完整'});
  if(['wake_expired','wake_failed'].includes(state.type))board.set({...board.clear(),phase:'listening',label:state.type==='wake_failed'?'刚才没接上，请再叫我一次':'继续听会'});
  if(!loop?.busy&&state.intent==='listening')board.set({...board.clear(),phase:'hearing',label:'在听，请说',question:state.questionText||''});
}});
const nativeCaptions=new NativeCaptions({loop,meetingNo,selfId:'ou_00000000000000000000000000000001',leaseMs:15000});
const fastWake=new FastWake({speech,allowQuestions:true,onContext:entry=>session.transcript(entry),enabled:()=>!closing&&loop.running,wakeEnabled:()=>!closing&&loop.running&&(loop.lowLatencyQuestions||loop.inputMode==='feishu_native')&&!loop.busy&&(!loop.turns.pending||loop.turns.canRearm()),onWake:anchor=>loop.armWake(anchor)});
session.append('meeting.client_ready',{platform:'feishu',meetingNo,identity:'Nexus',joinVerified:false,speakerAttribution:'mixed_audio',automaticRosterMonitoring:false});
const input=receiveMeetingAudio((pcm,at)=>{try{loop.push(pcm,at);fastWake.push(pcm,at);}catch{issue='收音处理失败';session.stop('audio_processing_failed');}},()=>{issue='会议收音进程中断';session.stop('audio_disconnected');loop.close();fastWake.close();});
const timer=setInterval(()=>{try{
  if(session.current?.companyAccessUsed&&!companyAllowed())session.stop('company_audience_approval_expired');
  nativeCaptions.tick();
  fastWake.tick();
  loop.tick();
}catch{issue='点名触发失败';session.stop('turn_processing_failed');}},200);
const state=()=>({at:new Date().toISOString(),meetingId:meeting.id,meetingNo,identity:'Nexus',voiceLoopRunning:loop.running,issue,
  companyAccessRequested:true,companyAccessEnabled:companyAllowed(),companyAccessMode:audience.mode,companyApprovalExpiresAt:audience.until||null,rosterVerifiedAt:audience.lastVerifiedAt,knowledgePolicy:'external_explicit_request_only',meetingMaterials:materials.state(),
  automaticRosterMonitoring:audience.mode==='platform_verified_live_roster'&&audience.valid,knowledgeReady,model:modelConfig.model,reasoningEffort:reasoningMode,reasoningPolicy:{mode:reasoningMode,selector:decisions?'startlux_4b':'semantic_stream',facts:'low',reasoning:'high',uncertain:'high',timeoutMs:decisions?3000:20000,fallback:decisions?'semantic_stream':'bounded_wait_then_explicit_failure'},streaming:true,answerInterruptionPolicy:'defer_meeting_speech',transcriptInput:nativeCaptions.state(),metrics:loop.metrics,decisionService:decisions?.state()??null,
  wakeMode:'direct_or_acknowledge_then_listen',questionFeedbackMode:'low_latency_question_parallel_receipt',auxiliaryReceipt:{...loop.receiptListener?.state(),model:decisions?decisionModel:receiptModelConfig.model,reasoningEffort:decisions?'none':receiptModelConfig.reasoningEffort,...(decisions?{fallbackModel:receiptModelConfig.model}:{})},questionEndPolicy:{quietMs:loop.turns.quietMs,precheckQuietMs:loop.turns.precheckQuietMs,nativeCaptionCatchup:false,questionSource:'volc_post_wake',nativeRole:'speaker_and_meeting_context',semanticCompleteness:true,semanticModel:decisions?decisionModel:receiptModelConfig.model,semanticEffort:'none',parallelPrecheck:true,...(decisions?{fallbackModel:modelConfig.model}:{})},fastWake:{source:'volc_continuous_context',calibration:'feishu_time_and_text_conservative',...fastWake.metrics},voice:{speaker:voiceProfile.speaker,label:voiceProfile.label},questionCapture:loop.turns.pending?{phase:loop.turns.pending.phase,speakerResolved:loop.turns.pending.speaker!==null,receiptPlayed:Boolean(loop.captureReceipt?.capture===loop.turns.pending&&loop.captureReceipt.played)}:null,
  current:session.current?{id:session.current.id,status:session.current.status,reason:session.current.reason||null}:null,
  transcript:session.latestTranscript().slice(-20).map(e=>({id:e.id,text:e.payload.text,final:e.payload.final})),
  latestAnswer:session.contextEvents().findLast(e=>e.type==='answer.generated')?.payload||null,
  latestTiming:session.contextEvents().findLast(e=>e.type==='answer.timing')?.payload||null,
  board:board.snapshot({companyAccess:companyAllowed(),clearAnswer:companyHistoryUsed&&!companyAllowed()})});
const server=createServer(async(req,res)=>{
  try{
    if(req.method==='GET'&&req.url==='/camera-state'){
      const cameraAuth=req.headers.authorization||'',expected='Bearer '+cameraToken;
      if(cameraAuth.length!==expected.length||!timingSafeEqual(Buffer.from(cameraAuth),Buffer.from(expected))){res.writeHead(401);return res.end();}
      res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
      return res.end(JSON.stringify(board.snapshot({companyAccess:companyAllowed(),clearAnswer:companyHistoryUsed&&!companyAllowed()})));
    }
    const auth=req.headers.authorization||'',expected='Bearer '+controlToken;
    if(req.headers.origin||auth.length!==expected.length||!timingSafeEqual(Buffer.from(auth),Buffer.from(expected))){res.writeHead(401);return res.end();}
    if(req.method==='GET'&&req.url==='/state'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(state()));}
    if(req.method!=='POST'){res.writeHead(404);return res.end();}
    let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>(['/native-events','/meeting-context','/meeting-context-events','/roster-state'].includes(req.url)?262144:4096)){res.writeHead(413);return res.end();}}
    const body=JSON.parse(raw||'{}');
    if(req.url==='/stop'){session.stop('operator_stopped');loop.cancelWake();await microphone.close();}
    else if(req.url==='/reset'){nativeCaptions.stop();fastWake.stopStream();loop.reset();materials.reset();companyHistoryUsed=false;issue=null;}
    else if(req.url==='/native-start'){nativeCaptions.start(body);}
    else if(req.url==='/native-events'){nativeCaptions.ingest(body);materials.ingest(body);}
    else if(req.url==='/native-stop'){nativeCaptions.stop();}
    else if(req.url==='/roster-state'){if(!audience.observe(body))session.stop(audience.reason);materials.observe(body);}
    else if(req.url==='/meeting-context'){materials.observe(body);}
    else if(req.url==='/meeting-context-events'){materials.ingest({...body,history:true});}
    else if(req.url==='/retry-addressed'){
      if(loop.busy)throw Error('Answer already active');
      const entry=session.latestTranscript().find(e=>e.id===body.sourceId&&e.payload.final);
      if(!entry||!loop.turns.address.test(entry.payload.text))throw Error('Not a recorded addressed question');
      loop.turns.reset();
      if(loop.turns.observe(entry).kind!=='listening')throw Error('Recorded speech is not a question');
      session.append('question.retry_requested',{sourceId:entry.id,by:'operator',reason:'wake_rule_repaired'});
    }
    else if(req.url==='/company-approval'){
      if(body.enabled===true){if(body.meetingNo!==meetingNo||body.verifiedAudience!=='林知远,Nexus')throw Error('Unexpected audience');audience.manual();}
      else{audience.revoke();session.stop('company_access_changed');}
    }
    else{res.writeHead(404);return res.end();}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,companyAccessEnabled:companyAllowed()}));
  }catch{res.writeHead(400);res.end(JSON.stringify({ok:false}));}
});
await new Promise(resolve=>server.listen(14682,'127.0.0.1',resolve));
console.log(JSON.stringify({type:'voice.ready',port:14682,companyAccessEnabled:false,automaticRosterMonitoring:false}));
// Current-meeting attachments pre-read after live audience verification. Other
// knowledge documents remain opt-in per question; there is no startup library crawl.
const heartbeat=setInterval(()=>writeFile(join(directory,'voice-status.json'),JSON.stringify({at:new Date().toISOString(),running:loop.running,issue,metrics:loop.metrics,current:session.current?.status||null}),{mode:0o600}).catch(()=>{}),2000);
async function shutdown(){if(closing)return;closing=true;clearInterval(timer);clearInterval(heartbeat);fastWake.close();loop.close();input.close();await microphone.close();server.close();store.close();}
process.once('SIGTERM',()=>shutdown().finally(()=>process.exit()));process.once('SIGINT',()=>shutdown().finally(()=>process.exit()));
