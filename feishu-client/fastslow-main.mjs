// Nexus fast-mouth / slow-brain entry. Replaces main.mjs in the same container
// (same control port and relay endpoints); main.mjs stays as the rollback path.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {isIP} from 'node:net';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {SpeechClient} from '../server/speech.mjs';
import {MeetingStore} from '../server/store.mjs';
import {MeetingSession} from '../server/session.mjs';
import {WorldReader} from '../server/world.mjs';
import {PulseMicrophone,receiveMeetingAudio} from './audio.mjs';
import {MeetingBoard} from './board.mjs';
import {FastWake} from './fast-wake.mjs';
import {voiceProfile} from './voice-profile.mjs';
import {NativeCaptions,contextOnlyLoop} from './native-captions.mjs';
import {OpenAudience} from './audience.mjs';
import {MeetingMaterials} from './meeting-materials.mjs';
import {MeetingDocumentReader} from './meeting-documents.mjs';
import {RealtimeDialog} from './realtime-dialog.mjs';
import {StreamPlayer} from './stream-player.mjs';
import {AuricleVad} from './auricle-vad.mjs';
import {FastSlowAgent,sessionConfig,baseSystemRole,baseSpeakingStyle} from './fast-slow.mjs';
import {createSlowBrain,createVisualGen} from './slow-brain.mjs';
import {buildBriefing,selectSnippets,createAnticipator,recentTranscriptText} from './briefing.mjs';
import {buildStandingBrief,needsEarlyRefresh} from './standing-brief.mjs';
import {meetingHotwords,wakeHotwords,legacyRealtimeHotwords} from './hotwords.mjs';
import {createTracer} from './langsmith-trace.mjs';
import {createAnswerer} from '../server/model.mjs';
import {createMeetingKeyPrompts} from './key-prompts.mjs';

const directory=process.env.NEXUS_DATA_DIR||'/data';
await mkdir(directory,{recursive:true,mode:0o700});
const env=JSON.parse(await readFile(join(directory,'providers.json'),'utf8'));
let controlToken;
try{controlToken=(await readFile(join(directory,'control-token'),'utf8')).trim();}
catch(error){if(error.code!=='ENOENT')throw error;controlToken=randomBytes(32).toString('hex');await writeFile(join(directory,'control-token'),controlToken,{mode:0o600});}
if(!/^[a-f0-9]{64}$/.test(controlToken))throw Error('Invalid control credential');
const cameraToken=(await readFile(join(directory,'camera-token'),'utf8')).trim();
if(!/^[a-f0-9]{64}$/.test(cameraToken))throw Error('Invalid camera reader credential');

// LangSmith trajectories (off unless LANGSMITH_TRACING="true" and a key are in providers.json). Uploads never block answers.
let tracer=null,traceIssue=null;
try{tracer=await createTracer(env);}catch(error){traceIssue=String(error.message).slice(0,200);}
console.log(JSON.stringify({type:'tracing',enabled:Boolean(tracer),project:tracer?.project||null,issue:traceIssue}));
const board=new MeetingBoard();
// The Volcano streaming ASR is held to 16 hotwords (its cap is not documented; 16 is what has run): wake names plus the terms most often misheard.
const speechHotwords=[...wakeHotwords,'TKOS','TokenHub','本体','战场','能力域','Domain','DRI','Mission','E&O'].slice(0,16);
const speech=new SpeechClient({key:env.VOLC_SPEECH_API_KEY,ttsResource:env.VOLC_TTS_RESOURCE_ID,asrResource:env.VOLC_ASR_RESOURCE_ID,speaker:voiceProfile.speaker,speechRate:voiceProfile.speechRate,speechInstruction:voiceProfile.instruction,asrHotwords:speechHotwords});
const modelTransport=(url,options)=>{
  const target=new URL(url),host=target.host;
  if(target.hostname==='host.docker.internal'&&isIP(env.NEXUS_MODEL_GATEWAY_IP)===4){target.hostname=env.NEXUS_MODEL_GATEWAY_IP;return fetch(target,{...options,headers:{...options.headers,Host:host}});}
  return fetch(url,options);
};
const modelConfig={key:env.MEETING_MODEL_API_KEY,base:env.MEETING_MODEL_BASE_URL,model:'wangsu/gpt-6.1-sol',transport:modelTransport};
const slowBrain=createSlowBrain({...modelConfig,effort:env.NEXUS_SLOW_EFFORT||'high'});
const anticipator=createAnticipator({...modelConfig,effort:'medium'});
// Speed first: a fast non-reasoning model draws the board (bar ~1.3 s, Gantt ~7 s measured).
const visualGen=createVisualGen({...modelConfig,model:'aliyun/qwen3.8-flash'});
const world=new WorldReader({token:env.MEETING_WORLD_READ_TOKEN,includeContext:true});
const microphone=new PulseMicrophone({speech});await microphone.mute();
const player=new StreamPlayer({rate:24000});

const store=new MeetingStore(join(directory,'feishu-meetings.sqlite'));
let closing=false,issue=null;
// The current meeting can change at runtime (auto-join), so these are rebound per meeting.
let meetingNo,meeting,audience,materials,session,nativeCaptions,joinTarget=null,leaveTarget=null;
const companyAllowed=()=>!closing&&Boolean(audience?.valid)&&world.ready;
// The caption receiver needs session and input-mode fields; a bare shim made every caption batch throw.
const loopShim=contextOnlyLoop(()=>session);
function bindMeeting({no,id='',title=''}){
  if(!/^\d{9,12}$/.test(no))throw Error('Invalid Feishu meeting number');
  if(id&&!/^\d{15,22}$/.test(id))throw Error('Invalid Feishu meeting id');
  nativeCaptions?.stop?.();
  if(meetingNo&&no!==meetingNo)tracer?.newThread();
  meetingNo=no;
  meeting=store.list().find(m=>store.events(m.id).some(e=>['meeting.external_connection','meeting.client_ready'].includes(e.type)&&e.payload.meetingNo===no))||store.create({title:title||'Nexus 飞书听会'});
  audience=new OpenAudience({meetingNo:no,meetingId:id});
  materials=new MeetingMaterials({meetingId:id,meetingNo:no,reader:new MeetingDocumentReader(),allowed:companyAllowed});
  session=new MeetingSession(store,meeting.id,{onEvent:event=>{if(event.type!=='transcript.entry')console.log(JSON.stringify({at:new Date().toISOString(),type:event.type,code:event.payload.code,reason:event.payload.reason}));}});
  nativeCaptions=new NativeCaptions({loop:loopShim,meetingNo:no,selfId:'ou_00000000000000000000000000000001',leaseMs:15000});
  session.append('meeting.client_ready',{platform:'feishu',meetingNo:no,identity:'Nexus',joinVerified:false,speakerAttribution:'mixed_audio',automaticRosterMonitoring:false,agentMode:'fast_slow'});
}
bindMeeting({no:process.env.NEXUS_MEETING_NO||'100000006',id:process.env.NEXUS_MEETING_ID||'',title:process.env.NEXUS_MEETING_TITLE||''});

const realtimeConfig={speaker:env.VOLC_REALTIME_SPEAKER||'zh_female_meilinvyou_uranus_bigtts',model:env.VOLC_REALTIME_MODEL||'1.2.1.1',endSilenceMs:Number(env.VOLC_REALTIME_END_SILENCE_MS)||1200};
const systemRole=briefing=>(baseSystemRole+(briefing?'\n\n【会前准备】\n'+briefing:'')).slice(0,3600);
// Full hotword list (objects, terms, units, people, products, plus names from the current brief) for the
// realtime voice; if a session with it fails to open, later sessions fall back to the earlier short list.
let fullHotwords=true;
const realtimeHotwords=()=>fullHotwords?meetingHotwords({brief:standing,limit:100,wake:false}):legacyRealtimeHotwords;
const createRealtime=({briefing})=>{
  const rt=new RealtimeDialog({appId:env.VOLC_REALTIME_APP_ID,accessKey:env.VOLC_REALTIME_ACCESS_KEY,apiKey:env.VOLC_REALTIME_API_KEY||env.VOLC_SPEECH_API_KEY,
    session:sessionConfig({...realtimeConfig,hotwords:realtimeHotwords(),systemRole:systemRole(briefing),speakingStyle:baseSpeakingStyle})});
  rt.configFor=next=>({tts:{speaker:realtimeConfig.speaker,audio_config:{speech_rate:0,loudness_rate:0}},dialog:{bot_name:'Nexus',system_role:systemRole(next),speaking_style:baseSpeakingStyle,dialog_id:rt.dialogId||''}});
  return rt;
};

// Plans, schedules and progress: give the model this month's Mission list (owner, status, goal, dates
// written in acceptance criteria) so it can generate a Gantt/table itself. Data supply only, no drawing here.
const planQuestion=q=>/排期|进度|甘特|项目管理|里程碑|计划|Mission|任务|战役|进展/i.test(q);
let missionCache={at:0,source:null};
async function missionDigest(signal){
  if(Date.now()-missionCache.at<60000&&missionCache.source)return missionCache.source;
  const catalog=await world.list(signal),units=new Map(catalog.filter(i=>i.object_type==='PeriodGoal').map(i=>[i.object_id,i.title]));
  const missions=catalog.filter(i=>i.object_type==='Mission').slice(0,20);
  const rows=await Promise.all(missions.map(async m=>{
    try{const o=await world.get('/v1/world/objects/'+m.object_id,signal),b=o.business||{};
      const owner=(o.identity?.responsible?.principals||[]).map(p=>p.display_name).join('、')||'未写';
      const goal=(b.relations||[]).find(r=>r.field==='goal_ref')?.value?.object_id;
      const comps=(b.blocks||[]).flatMap(x=>x.components||[]);const text=comps.map(c=>c.text).join(' ');
      const dates=[...new Set((text.match(/\d{1,2}\/\d{1,2}(?:\s*[–-]\s*\d{1,2})?/g)||[]))].slice(0,6).join('、')||'未写';
      const outcome=(comps.find(c=>c.type==='outcome')?.text||'').slice(0,90);
      const plan=(b.blocks||[]).find(x=>x.id==='execution_plan');
      return `- ${b.title}｜负责人：${owner}｜状态：${o.records?.lifecycle?.display_name||'未知'}｜服务目标：${units.get(goal)||'未写'}｜周期：${new Date(Date.now()+8*3600e3).toISOString().slice(0,7)}｜文中日期：${dates}｜Task 全景：${plan?.empty===false?'有':'暂无'}｜结果：${outcome}`;
    }catch{return `- ${m.title}｜状态：${m.lifecycle?.display_name||'未知'}`;}
  }));
  const source={id:'mission-digest:'+Date.now(),origin:'world_context',title:'本月 Mission 清单（公司本体）',classification:'object_header',
    text:'本月周期内的 Mission（本体当前没有 Task 起止日期时，只能按周期与文中日期安排）：\n'+rows.join('\n')};
  missionCache={at:Date.now(),source};return source;
}

// Ontology plus the current meeting's pre-read documents; company data only after audience verification.
// A failed ontology read is reported (state.issue + event), never silently treated as "no data".
let worldIssue=null;
const worldFailed=error=>{const code=error?.code||'WORLD_FAILED';if(signalAborted(error))return;if(!worldIssue||Date.now()-worldIssue.at>300000)session.append('fastslow.world.failed',{code});worldIssue={code,at:Date.now()};issue='本体读取失败（'+code+'）';};
const signalAborted=error=>error?.name==='AbortError';
const retrieve=async(question,{signal}={})=>{
  if(!companyAllowed())return [];
  const lease=audience.version;
  const [ontology,digest]=await Promise.all([world.search(question,{signal}).then(r=>{if(worldIssue){worldIssue=null;if(issue?.startsWith('本体读取失败'))issue=null;}return r;}).catch(error=>{worldFailed(error);return [];}),planQuestion(question)?missionDigest(signal).catch(error=>{worldFailed(error);return null;}):null]);
  const meetingSources=materials.sources(question,{documents:true});
  if(!companyAllowed()||lease!==audience.version)return [];
  session.append('company.access_used',{});
  return [...(digest?[digest]:[]),...meetingSources,...ontology];
};

// Check the ontology at start and every 10 minutes, so an expired credential shows before anyone asks.
const worldProbe=()=>world.list().then(()=>{if(worldIssue){worldIssue=null;if(issue?.startsWith('本体读取失败'))issue=null;}}).catch(worldFailed);
if(world.ready){setTimeout(worldProbe,5000).unref?.();setInterval(worldProbe,600000).unref?.();}
// Barge-in: voice activity on the meeting mix ducks and then stops Nexus. NEXUS_BARGE_IN=0 turns it off.
let vad=null,vadIssue=null;
if(env.NEXUS_BARGE_IN!=='0'){try{vad=new AuricleVad();}catch(error){vadIssue=String(error.message).slice(0,200);}}
// Wake mode: 'voice' (call the name, default) or 'ptt' (only the keyboard-mic button sends a question).
// The push-to-talk helper switches to 'ptt' when it connects and back to 'voice' when it quits.
const agent=new FastSlowAgent({createRealtime,player,retrieve,slowBrain,visualGen,vad,wakeMode:env.NEXUS_WAKE_MODE==='ptt'?'ptt':'voice',
  transcript:()=>session.latestTranscript(),
  companyAvailable:companyAllowed,
  meetingDocuments:()=>materials.state().ready,
  speakFallback:text=>microphone.play({text}),
  onBoard:patch=>board.set(patch),
  onChat:({text,question})=>board.postChat(text,question),
  onEvent:(type,payload)=>{
    tracer?.onEvent(type,payload);
    if(['question.accepted','answer.generated','answer.failed','answer.stopped','answer.first_audio','answer.first_audio_timeout','answer.rag_sent','answer.supplement_spoken','slow.finished','slow.failed','slow.dropped','realtime.connected','realtime.connect_failed','realtime.closed','realtime.dialog_error','briefing.updated','briefing.anticipated','briefing.refreshed','answer.superseded','question.waiting_continuation','window.opened','window.closed','slow.started','tts.sentence','tts.ended','audio.dropped_while_speaking','visual.started','visual.shown','visual.failed','answer.interrupted','bargein.duck','bargein.resumed','bargein.failed','ptt.down','ptt.up','question.waiting_release','wake_mode','chat.posted','chat.failed'].includes(type))session.append('fastslow.'+type,payload);
    if(type==='realtime.connect_failed'){issue='实时语音通道连接失败';if(fullHotwords){fullHotwords=false;session.append('fastslow.hotwords.fallback',{reason:payload?.code||'REALTIME_CONNECT_FAILED'});}}
    if(type==='realtime.connected'&&issue==='实时语音通道连接失败')issue=null;
  }});

// Meeting preparation: briefing for the realtime persona and anticipated answers from the slow brain.
// The persona carries the meeting header plus the standing brief (company ontology digest, ~2000 chars),
// rebuilt when the meeting changes, every NEXUS_BRIEF_REFRESH_MS (default 5 min) from the latest
// discussion, and early (at most every 30 s) when someone names a battlefield/goal/Mission it lacks.
let briefingSignature='',anticipatedSignature='',preparing=false;
const briefRefreshMs=Number(env.NEXUS_BRIEF_REFRESH_MS)||300000;
let meetingHeader=null,standing=null,standingTriedAt=0,personaPending=false;
const personaBriefing=()=>meetingHeader?buildBriefing({...meetingHeader,standing:standing?.text||'',company:standing?'':meetingHeader.company}):'';
// UpdateConfig rewrites the whole persona; never in the middle of an answer.
const pushPersona=()=>{if(agent.speaking||agent.turn&&!agent.turn.done){personaPending=true;return;}personaPending=false;agent.setBriefing(personaBriefing());};
function resetBrief(){meetingHeader=null;standing=null;standingTriedAt=0;personaPending=false;seenNames=new Set();participantsDirty=false;agent.setStandingBrief(null);}
// Everyone seen in this meeting (names only grow): roster snapshots from different relays list people in
// different orders or briefly without names, which must not rebuild the brief and the persona each time.
let seenNames=new Set(),participantsDirty=false;
async function refreshStanding(reason,newlyMentioned=[]){
  if(!meetingHeader||!companyAllowed())return;
  standingTriedAt=Date.now();const lease=audience.version,header=meetingHeader;
  try{
    // Merged transcript: Feishu captions (named speakers, fuller text) reconciled with Volcano ASR.
    const entries=session.latestTranscript();
    const next=await buildStandingBrief({world,topic:header.title,participants:header.participants,documents:header.documents,
      transcript:recentTranscriptText(entries,{chars:2000}),entries,previous:standing});
    if(!companyAllowed()||lease!==audience.version||meetingHeader!==header)return;
    standing=Object.assign(next,{reason,newlyMentioned});agent.setStandingBrief(standing);pushPersona();return true;
  }catch(error){worldFailed(error);session.append('fastslow.briefing.refresh_failed',{code:error?.code||'BRIEF_FAILED',reason});}
}
async function prepareMeeting(){
  if(preparing)return;
  // Access closed: the company digest leaves the persona and the answer packs.
  if(!companyAllowed()){if(standing){standing=null;agent.setStandingBrief(null);pushPersona();}return;}
  if(personaPending)pushPersona();
  if(!materials.usable())return;
  const meta=materials.metadata||{},docs=materials.sources('',{documents:true}).filter(s=>s.origin==='feishu_meeting_document');
  // Topic and documents decide a full re-preparation (persona + anticipated answers); new participants only re-rank the brief.
  const signature=JSON.stringify([meta.topic||'',docs.map(d=>d.id).sort()]);
  for(const p of meta.participants||[])if(p.name&&p.name!=='Nexus'&&!seenNames.has(p.name)){seenNames.add(p.name);participantsDirty=true;}
  preparing=true;
  try{
    if(signature!==briefingSignature){
      const query=(meta.topic||'')+' 公司 本月 目标 战略 重点';
      const companySources=await world.search(query).catch(()=>[]);
      const company=selectSnippets(companySources,query,{budget:700,perSource:350}).map(s=>s.title+'：'+s.content).join('\n');
      participantsDirty=false;
      meetingHeader={title:meta.topic,participants:[...seenNames],documents:docs.map(d=>({title:d.title,summary:d.text.slice(0,200)})),company};
      briefingSignature=signature;
      // A successful refresh already pushed the persona; push the new header once only when it failed.
      if(!await refreshStanding('meeting_prepared'))pushPersona();
      const briefing=personaBriefing();
      if(anticipator&&signature!==anticipatedSignature){
        anticipatedSignature=signature;
        anticipator({briefing,sources:[...docs,...companySources.slice(0,6)]}).then(items=>{if(briefingSignature===signature)agent.setAnticipated(items);}).catch(error=>session.append('fastslow.briefing.anticipate_failed',{code:error.code||'ANTICIPATE_FAILED'}));
      }
      return;
    }
    const age=standing?Date.now()-standing.refreshedAt:Infinity;
    if(!standing){if(Date.now()-standingTriedAt>=60000)await refreshStanding('retry');return;}
    if(age>=briefRefreshMs){participantsDirty=false;meetingHeader.participants=[...seenNames];await refreshStanding('periodic');return;}
    if(participantsDirty&&Date.now()-standingTriedAt>=60000){participantsDirty=false;meetingHeader.participants=[...seenNames];await refreshStanding('participants');return;}
    if(Date.now()-standingTriedAt>=30000){
      const named=needsEarlyRefresh(standing,recentTranscriptText(session.latestTranscript(),{chars:600}));
      if(named.length)await refreshStanding('mentioned',named);
    }
  }finally{preparing=false;}
}

// Continuous Volcano transcription: meeting context for both brains, and the wake signal.
const fastWake=new FastWake({speech,allowQuestions:false,enabled:()=>!closing,wakeEnabled:()=>false,onWake:()=>false,
  onContext:entry=>{const event=session.transcript(entry);try{agent.onContextEntry(entry);}catch{}return event;}});
if(vadIssue)session.append('fastslow.bargein.failed',{code:'VAD_LOAD_FAILED',message:vadIssue});
// Barge-in reads the raw stream (small chunks, 30 ms capture latency) instead of waiting for 200 ms frames.
const input=receiveMeetingAudio((pcm,at)=>{try{fastWake.push(pcm,at);agent.pushAudio(pcm,at);}catch{issue='收音处理失败';}},()=>{issue='会议收音进程中断';fastWake.close();},
  vad?{latencyMs:30,onChunk:pcm=>agent.pushVoice(pcm)}:{});
agent.ensure().catch(()=>{});
// 20 s after the last answer (or anything else on screen), the canvas returns to the Nexus orb.
const boardBusy=()=>Boolean(agent.speaking||agent.turn&&!agent.turn.done||agent.feeding&&agent.heard);
const keyPromptModel=createAnswerer({...modelConfig,reasoningEffort:'low'});
const keyPrompts=createMeetingKeyPrompts({
  snapshot:()=>({allowed:env.NEXUS_KEY_PROMPTS==='1'&&companyAllowed(),busy:boardBusy()||agent.feeding,
    meetingId:meeting.id,audienceVersion:audience.version,entries:session.latestTranscript()}),
  retrieve:async question=>(await retrieve(question)).filter(source=>source.contextKind==='company'||['feishu_meeting_document','feishu_meeting_context'].includes(source.origin)),
  revalidate:async sources=>(await Promise.all([world.revalidate(sources.filter(source=>source.contextKind==='company')),
    materials.revalidate(sources.filter(source=>source.contextKind!=='company'))])).every(Boolean),
  decide:options=>keyPromptModel.keyPrompt(options),
  present:prompt=>{
    if(!prompt){if(board.value.label==='议题提示')board.idle();return;}
    board.set({...board.clear(),phase:'listening',label:'议题提示',title:'关键卡点',points:[{text:prompt.text},
      ...prompt.evidence.map(item=>({label:'依据',text:item.title+'：'+item.quote}))],
      caption:prompt.evidence.map(item=>item.retrievedAt?'资料核对于 '+item.retrievedAt:'资料时点未提供').join('；')});
    session.append('meeting.key_prompt',prompt);
  }});
const timer=setInterval(()=>{try{nativeCaptions.tick();fastWake.tick();}catch{issue='字幕处理失败';}try{board.idleIfQuiet({quietMs:20000,busy:boardBusy()});}catch{}},200);
const prepTimer=setInterval(()=>{prepareMeeting().then(()=>keyPrompts()).then(result=>{if(result?.status==='unavailable')session.append('meeting.key_prompt_unavailable',{code:result.code});}).catch(()=>{});},10000);

const state=()=>({at:new Date().toISOString(),meetingId:meeting.id,meetingNo,meetingInstanceId:audience.meetingId||null,joinTarget,identity:'Nexus',agentMode:'fast_slow',wakeMode:agent.wakeMode,issue,
  companyAccessEnabled:companyAllowed(),companyAccessMode:audience.mode,companyApprovalExpiresAt:audience.until||null,meetingMaterials:materials.state(),
  realtime:{...realtimeConfig,hotwords:realtimeHotwords().length,fullHotwords},slowBrain:{model:modelConfig.model,effort:env.NEXUS_SLOW_EFFORT||'high'},agent:agent.state(),tracing:tracer?tracer.state():{enabled:false,issue:traceIssue},transcriptInput:nativeCaptions.state(),
  transcript:session.latestTranscript().slice(-20).map(e=>({id:e.id,text:e.payload.text,final:e.payload.final})),
  latestAnswer:session.contextEvents().findLast(e=>e.type==='fastslow.answer.generated')?.payload||null,
  keyPromptsEnabled:env.NEXUS_KEY_PROMPTS==='1',board:board.snapshot({companyAccess:companyAllowed(),clearAnswer:board.value.label==='议题提示'&&!companyAllowed()}),cameraStats});
let cameraStats=null;
const server=createServer(async(req,res)=>{
  try{
    // The auto-join extension reads only which meeting number to be in (camera reader token).
    if(req.method==='GET'&&req.url==='/join-target'){
      const cameraAuth=req.headers.authorization||'',expected='Bearer '+cameraToken;
      if(cameraAuth.length!==expected.length||!timingSafeEqual(Buffer.from(cameraAuth),Buffer.from(expected))){res.writeHead(401);return res.end();}
      res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
      // Leave only on an explicit, recent request; no target means "do nothing" (a restart never pulls Nexus out).
      const leaving=leaveTarget&&Date.now()-leaveTarget.at<120000?leaveTarget.meetingNo:null;
      return res.end(JSON.stringify(joinTarget?{action:'join',meetingNo:joinTarget.meetingNo,since:joinTarget.at}:leaving?{action:'leave',meetingNo:leaving}:{action:null,meetingNo:null}));
    }
    if(req.method==='GET'&&req.url==='/camera-state'){
      const cameraAuth=req.headers.authorization||'',expected='Bearer '+cameraToken;
      if(cameraAuth.length!==expected.length||!timingSafeEqual(Buffer.from(cameraAuth),Buffer.from(expected))){res.writeHead(401);return res.end();}
      res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
      return res.end(JSON.stringify(board.snapshot({companyAccess:companyAllowed(),clearAnswer:board.value.label==='议题提示'&&!companyAllowed()})));
    }
    // Sender-side video stats from the camera page (resolution, fps, bitrate, limitation reason), diagnostics only.
    if(req.method==='POST'&&req.url==='/camera-stats'){
      const cameraAuth=req.headers.authorization||'',expected='Bearer '+cameraToken;
      if(cameraAuth.length!==expected.length||!timingSafeEqual(Buffer.from(cameraAuth),Buffer.from(expected))){res.writeHead(401);return res.end();}
      let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>4096){res.writeHead(413);return res.end();}}
      const s=JSON.parse(raw||'{}'),num=v=>Number.isFinite(v)?Math.round(v*10)/10:null;
      cameraStats={at:new Date().toISOString(),width:num(s.width),height:num(s.height),fps:num(s.fps),kbps:num(s.kbps),targetKbps:num(s.targetKbps),limitation:String(s.limitation||'').slice(0,20),encoder:String(s.encoder||'').slice(0,40),layers:num(s.layers),peers:num(s.peers),encoders:num(s.encoders)};
      return res.end('{"ok":true}');
    }
    const auth=req.headers.authorization||'',expected='Bearer '+controlToken;
    if(req.headers.origin||auth.length!==expected.length||!timingSafeEqual(Buffer.from(auth),Buffer.from(expected))){res.writeHead(401);return res.end();}
    if(req.method==='GET'&&req.url==='/state'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(state()));}
    if(req.method!=='POST'){res.writeHead(404);return res.end();}
    let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>(['/native-events','/meeting-context','/meeting-context-events','/roster-state'].includes(req.url)?262144:4096)){res.writeHead(413);return res.end();}}
    const body=JSON.parse(raw||'{}');
    if(req.url==='/stop'){agent.stop('operator_stopped');await microphone.close();}
    else if(req.url==='/reset'){nativeCaptions.stop();fastWake.stopStream();materials.reset();session.resetContext('operator_reset');briefingSignature='';resetBrief();agent.setBriefing('');agent.setAnticipated([]);issue=null;}
    else if(req.url==='/join'){
      // Auto-join: switch to the meeting (new context) without restarting, then let the browser extension join it.
      if(!/^\d{9,12}$/.test(body.meetingNo||''))throw Error('Invalid meeting number');
      const switched=body.meetingNo!==meetingNo;
      if(switched){agent.stop('meeting_switched');fastWake.stopStream();briefingSignature='';anticipatedSignature='';resetBrief();agent.setBriefing('');agent.setAnticipated([]);bindMeeting({no:body.meetingNo,title:String(body.title||'').slice(0,120)});}
      // Entering a meeting starts from the orb, not the last answer of a previous one.
      // A repeated join for the same meeting never wipes an answer that is still being given.
      if(switched||!(agent.speaking||agent.turn&&!agent.turn.done))board.idle();
      leaveTarget=null;joinTarget={meetingNo:body.meetingNo,at:Date.now(),title:String(body.title||'').slice(0,120)};session.append('meeting.join_requested',{meetingNo:body.meetingNo,source:String(body.source||'operator').slice(0,40)});
    }
    else if(req.url==='/leave'){
      if(body.meetingNo&&body.meetingNo!==joinTarget?.meetingNo)throw Error('Not the current target');
      leaveTarget={meetingNo:body.meetingNo||joinTarget?.meetingNo||meetingNo,at:Date.now()};joinTarget=null;agent.stop('meeting_left');board.idle();audience.revoke('meeting_left');session.append('meeting.leave_requested',{meetingNo});
    }
    else if(req.url==='/meeting-id'){
      // The long meeting id is only visible to Nexus after it joins; set it once, for this meeting number only.
      if(body.meetingNo!==meetingNo||!/^\d{15,22}$/.test(body.meetingId||'')||audience.meetingId&&audience.meetingId!==body.meetingId)throw Error('Unexpected meeting id');
      // Same meeting instance (rejoin after a drop): keep the context. A new instance of a reused
      // meeting number (another day / another session): start a fresh context.
      const previous=session.contextEvents().findLast(e=>e.type==='meeting.instance_bound')?.payload.meetingId;
      if(previous&&previous!==body.meetingId){tracer?.newThread();session.resetContext('new_meeting_instance');briefingSignature='';anticipatedSignature='';resetBrief();agent.setBriefing('');agent.setAnticipated([]);}
      audience.meetingId=body.meetingId;materials.meetingId=body.meetingId;session.append('meeting.instance_bound',{meetingNo,meetingId:body.meetingId,continued:previous===body.meetingId});
    }
    // Push to talk from the keyboard-mic helper: {action:'down'|'up'|'stop'}; the response says whether it took effect.
    // 'stop' (the helper's stop key) silences Nexus at once, fallback speech included, and returns the canvas to the orb.
    else if(req.url==='/ptt'){if(!['down','up','stop'].includes(body.action))throw Error('Unexpected action');
      if(body.action==='stop'){const applied=agent.hush('stop_key');if(microphone.current)microphone.close().catch(()=>{});board.idle('继续听会');res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:true,applied,wakeMode:agent.wakeMode}));}
      const applied=body.action==='down'?agent.pttDown():agent.pttUp();res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:true,applied,wakeMode:agent.wakeMode}));}
    else if(req.url==='/wake-mode'){if(!['ptt','voice'].includes(body.mode))throw Error('Unexpected mode');agent.setWakeMode(body.mode);session.append('fastslow.wake_mode',{mode:agent.wakeMode});}
    else if(req.url==='/native-start'){nativeCaptions.start(body);}
    else if(req.url==='/native-events'){nativeCaptions.ingest(body);materials.ingest(body);}
    else if(req.url==='/native-stop'){nativeCaptions.stop();}
    // Stop the answer in flight only when access actually goes from open to closed; while it is
    // already closed, repeated roster or failure signals must not keep cutting Nexus off mid-sentence.
    else if(req.url==='/roster-state'){const was=audience.valid;if(!audience.observe(body)&&was)agent.stop(audience.reason||'meeting_audience_changed');materials.observe(body);}
    else if(req.url==='/meeting-context'){materials.observe(body);}
    else if(req.url==='/meeting-context-events'){materials.ingest({...body,history:true});}
    else if(req.url==='/company-approval'){
      if(body.enabled===true){if(body.meetingNo!==meetingNo||body.verifiedAudience!=='林知远,Nexus')throw Error('Unexpected audience');audience.manual();}
      else{const was=audience.valid;audience.revoke();if(was)agent.stop('company_access_changed');}
    }
    else{res.writeHead(404);return res.end();}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,companyAccessEnabled:companyAllowed()}));
  }catch{res.writeHead(400);res.end(JSON.stringify({ok:false}));}
});
await new Promise(resolve=>server.listen(14682,'127.0.0.1',resolve));
console.log(JSON.stringify({type:'voice.ready',port:14682,agentMode:'fast_slow'}));
const heartbeat=setInterval(()=>writeFile(join(directory,'voice-status.json'),JSON.stringify({at:new Date().toISOString(),running:!closing,issue,agent:agent.state()}),{mode:0o600}).catch(()=>{}),2000);
async function shutdown(){if(closing)return;closing=true;clearInterval(timer);clearInterval(prepTimer);clearInterval(heartbeat);fastWake.close();input.close();await agent.close();await tracer?.close();await microphone.close();server.close();store.close();}
process.once('SIGTERM',()=>shutdown().finally(()=>process.exit()));process.once('SIGINT',()=>shutdown().finally(()=>process.exit()));
