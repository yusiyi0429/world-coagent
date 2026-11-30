const $=id=>document.getElementById(id);
const root=new URL('./',location.href);
let selected=localStorage.getItem('meeting-selection:'+root.pathname)||'',polling=false,state=null,dirty=false,reviewOffered=false,pendingSendId=null,participantsKey='',formMeeting=null,observedQuestion=null,observedAnswer=null,observedContext=null,linkDirty=false,clearing=false;
let connectionRequest=null,questionPending=false,retryPending=false;
const renderedEntries=new Map();
const activeStatuses=new Set(['acknowledging','retrieving','reasoning','synthesizing','playing']);
async function api(path,body){
  const response=await fetch(new URL(path.replace(/^\//,''),root),{...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
  const result=await response.json();
  if(!response.ok)throw new Error(result.error||'操作未完成');return result;
}
const notify=message=>{$('notice').textContent=message;};
const action=fn=>async event=>{event?.preventDefault();try{notify('');await fn();}catch(error){notify(error.message);}};
function renderControls(){
  if(!state)return;
  const active=state.current&&activeStatuses.has(state.current.status);
  const hasQuestion=Boolean(state.question),hasText=dirty&&Boolean($('question').value.trim());
  $('start').hidden=Boolean(active||hasQuestion||hasText);
  $('send').hidden=Boolean(active||(!hasQuestion&&!hasText));
  $('stop').hidden=!active;
  $('stop').disabled=!active;$('start').disabled=questionPending||clearing||!state.capabilities.answering||!$('participant').value;
  $('start').textContent=questionPending?'正在开启…':'开始提问';
  $('send').disabled=questionPending||clearing||!state.capabilities.answering||active;
  $('question').disabled=clearing||!state.capabilities.answering||active;
  const elapsed=active&&state.current.startedAt?Math.max(0,Math.floor((Date.now()-state.current.startedAt)/1000)):0;
  const stage=({acknowledging:'已收到问题',retrieving:'正在查公司资料',reasoning:'正在思考',synthesizing:'正在准备语音',playing:'正在会议中回答'}[active?state.current.status:''])||'Co-Agent 回答';
  $('prompt').textContent=active?stage+' · '+elapsed+'秒':stage;
  const recording=hasQuestion&&state.question.endMs==null;
  $('recording-state').textContent=questionPending?'正在开启提问，请稍候':recording?'正在听你的问题，请在 Google Meet 说话':'';
  $('recording-state').hidden=!questionPending&&!recording;
  $('retry').hidden=!['stopped','failed'].includes(state.current?.status)||!state.events.some(e=>e.type==='answer.started');
  $('retry').disabled=retryPending||clearing||questionPending||!state.capabilities.answering||active;
  $('capability').textContent=active?'你可以继续讨论，也可以随时停止回答。':hasQuestion?'说完后，回来点“说完，发送”。':state.capabilities.answering?($('participant').value?'点“开始提问”，回 Google Meet 说话。':'请在下方选择本次提问人。'):state.playerConnected&&!state.audioInputConnected?'机器人已入会，但收音尚未接通，暂时不能提问。请确认 Meet 麦克风已开启；仍未接通时，退出机器人后重连。':state.audioInputConnected&&!state.playerConnected?'会议收音已接通，正在等待语音播放器连接。':state.connection==='joining'?'正在连接会议；出现入会申请时，请在 Google Meet 准入 Co-Agent。':'连接会议后即可开始。';
  $('send').textContent=hasQuestion?'说完，发送':'发送问题';
  const disconnect=Boolean(state.canLeave||connectionRequest?.kind==='joining'||connectionRequest?.kind==='leaving');
  $('join').textContent=connectionRequest?.kind==='leaving'||connectionRequest?.leaveRequested?'正在退出…':disconnect?'退出会议':'连接会议';
  $('join').classList.toggle('danger',disconnect);
  $('join').disabled=clearing||Boolean(connectionRequest?.kind==='checking'||connectionRequest?.kind==='leaving'||connectionRequest?.leaveRequested)||(!connectionRequest&&!state.canJoin&&!state.canLeave)||(!disconnect&&!$('meeting-url').value.trim());
  $('join').setAttribute('aria-busy',String(Boolean(connectionRequest)));
  $('meeting-url').disabled=Boolean(connectionRequest||state.canLeave);
  $('clear-context').disabled=!selected||Boolean(connectionRequest)||clearing;
  $('clear-context').textContent=clearing?'正在清空…':'清空上下文';
  const speaker=(state.participants||[]).find(p=>String(p.id)===$('participant').value);
  $('speaker-note').textContent=speaker?'提问人：'+speaker.name:'';
  $('question-editor').dataset.recording=Boolean(hasQuestion&&state.question.endMs==null);
  $('question-label').textContent=hasQuestion?'本次问题转录':dirty?'问题文字':$('question').value?'上次提问':'提问转录';
  $('question-state').textContent=dirty?'文字已修改，点击发送即可':hasQuestion?(state.question.endMs==null?'正在转录 · 说完后点击发送':state.question.reason||'转录完成，可以发送'):'开始提问后，文字会实时显示';
}
async function list(){
  const result=await api('/api/meetings');
  if(!result.meetings.some(m=>m.id===selected))selected=result.meetings[0]?.id||'';
  if(selected)await refresh();
  else renderSnapshot({meeting:{id:'',title:'本次会议',meetingUrl:''},context:{id:null,seq:0},connection:'not_connected',canJoin:true,canLeave:false,capabilities:{answering:false},events:[],transcript:[],participants:[],companyAccessRequested:true});
}
function entries(target,items,empty){
  const element=$(target),signature=JSON.stringify({items,empty});if(renderedEntries.get(target)===signature)return;
  const follow=target==='transcript'&&element.scrollHeight-element.scrollTop-element.clientHeight<64,scrollTop=element.scrollTop;
  const fragment=document.createDocumentFragment();
  if(!items.length){const p=document.createElement('p');p.className='empty';p.textContent=empty;fragment.append(p);}
  for(const item of items){const p=document.createElement('div');p.className='entry';const label=document.createElement('small');label.textContent=item.label;p.append(label,document.createTextNode(item.text));
    if(item.sources?.length){const detail=document.createElement('details'),summary=document.createElement('summary');summary.textContent='查看依据';detail.append(summary);
      for(const ref of item.sources){const quote=document.createElement('p');quote.textContent=ref;detail.append(quote);}p.append(detail);}
    fragment.append(p);}
  element.replaceChildren(fragment);renderedEntries.set(target,signature);
  if(target==='transcript')element.scrollTop=follow?element.scrollHeight:scrollTop;
}
function renderSnapshot(next){
    const id=next.meeting.id;
    if(state?.meeting.id===id&&(next.context?.seq||0)<(state.context?.seq||0))return;
    if(!next.current){
      const started=next.events.findLast(e=>e.type==='answer.started'),ended=started&&next.events.findLast(e=>e.payload.answerId===started.payload.answerId&&['answer.completed','answer.stopped','answer.failed','answer.interrupted'].includes(e.type));
      if(ended)next.current={id:started.payload.answerId,status:ended.type==='answer.interrupted'?'stopped':ended.type.slice(7),reason:ended.payload.reason,startedAt:started.at};
    }
    if(state?.meeting.id!==id||observedContext!==(next.context?.id||null)){dirty=false;reviewOffered=false;pendingSendId=null;observedContext=next.context?.id||null;$('question').value='';}
    state=next;
    if(formMeeting!==id&&!linkDirty){$('meeting-url').value=state.meeting.meetingUrl||localStorage.getItem('meeting-url:'+root.pathname)||'';formMeeting=id;}
    $('meeting-name').textContent='本次会议';
    const labels={not_connected:'尚未连接会议',joining:'正在入会，等待准入',listening:'正在听会',disconnected:'会议连接已断开'};
    $('connection').textContent=state.connection==='joining'&&state.playerConnected?'已入会，收音待接通':labels[state.connection]||state.connection;
    $('connection').dataset.state=state.connection;
    $('export').hidden=!id;$('export').href=new URL('api/meetings/'+id+'/export',root).href;$('export').download='meeting-record.json';
    entries('transcript',state.transcript.map(e=>({label:(e.payload.participantName||'未知说话人')+' · '+(e.payload.final?'定稿':'转录中'),text:e.payload.text})),state.connection==='listening'?'正在接收会议，等待发言。':'会议尚未接通，暂无转录。');
    const sourceMap=new Map(state.events.filter(e=>e.type==='transcript.entry').map(e=>[e.id,e]));
    entries('answers',state.events.filter(e=>e.type==='answer.generated').map(e=>{
      const status=state.events.filter(s=>s.payload.answerId===e.payload.answerId).at(-1)?.type;
      const statusLabel={'answer.completed':'音频已发送','answer.stopped':'已停止，可能只播出部分内容','answer.failed':'播放失败'}[status]||'准备播报';
      return {label:'Co-Agent · '+statusLabel,text:e.payload.text,sources:e.payload.sourceIds.map(ref=>{const original=sourceMap.get(ref),company=e.payload.companySources?.find(s=>s.id===ref);return original?(original.payload.participantName||'未知说话人')+'：'+original.payload.text:company?company.title+' · '+(company.blockName||'对象信息')+' · 第'+(company.sourceVersion||company.objectVersion)+'版 · '+(company.classification==='unconfirmed_snapshot'?'未经确认的状态快照':'本体记录')+'\n'+company.text:ref;})};
    }).reverse(),'回答会显示在这里，也会在会议中播报。');
    const active=state.current&&activeStatuses.has(state.current.status);
    $('stop').disabled=!active;
    $('join').hidden=false;
    const stoppedReason={context_changed_before_playback:'未能确认回答仍适用于最新讨论，上一条回答已暂停。可以点击“重新回答”。',critical_context_changed:'刚才出现了关键纠正，回答已停止。可以点击“重新回答”。',audio_disconnected:'会议收音已断开，回答已停止。',player_disconnected:'会议语音输出已断开，回答已停止。',company_sources_changed:'公司资料发生变化，上一条回答已停止。',context_validation_failed:'未能核对最新讨论，上一条回答已暂停。可以点击“重新回答”。',audience_changed:'参会范围已变化，上一条回答已停止。'};
    $('runtime-note').textContent=state.lastIssue||(state.current?.status==='stopped'?(stoppedReason[state.current.reason]||'回答已停止。'):state.current?.status==='failed'?'本次回答未完成，可以点击“重新回答”；若仍失败，请核对会议连接。':'');
    const questionId=state.question?.id||null,answerId=state.current?.id||null;
    if(questionId!==observedQuestion||answerId!==observedAnswer){dirty=false;reviewOffered=false;pendingSendId=null;observedQuestion=questionId;observedAnswer=answerId;}
    if(!dirty){const value=state.question?.text??state.events.findLast(e=>e.type==='answer.started')?.payload.question??'';if($('question').value!==value)$('question').value=value;}
    const participants=state.participants||[],key=JSON.stringify(participants);
    $('company-access').checked=Boolean(state.companyAccessRequested??state.companyAccessEnabled);$('company-access').disabled=!state.companyAccessAvailable;
    $('company-audience').textContent=!state.companyAccessAvailable?(state.companyAccessUnavailableReason||'请先填写 Google Meet 会议链接。'):state.companyAccessPaused?'参会人已变化，公司资料已暂停；核对参会范围后重新打开。':state.companyAccessEnabled?'公司本体资料已连接。当前参会人：'+participants.map(p=>p.name).join('、')+'。新增参会人时自动暂停。':$('company-access').checked?'默认读取公司本体资料，连接会议后生效。':'公司资料已关闭，仍会结合会议讨论回答。';
    if(key!==participantsKey){const chosen=$('participant').value;$('participant').replaceChildren(new Option('选择本次提问人',''));
      for(const p of participants)$('participant').add(new Option(p.name,p.id));
      $('participant').value=participants.some(p=>p.id===chosen)?chosen:participants.length===1?participants[0].id:'';participantsKey=key;}
    $('participant').disabled=!state.audioInputConnected||Boolean(state.question)||active;
    renderControls();
    if(state.connection==='listening'&&$('notice').textContent==='已申请入会，请主持人在 Google Meet 准入 Co-Agent。')notify('');
}
async function refresh(){
  if(!selected||polling)return;polling=true;const id=selected;
  try{
    const next=await api('/api/meetings/'+id+'?view=control');if(id!==selected)return;renderSnapshot(next);
  }finally{polling=false;}
}
async function enter(){
  $('login').hidden=true;$('workspace').hidden=false;await list();
  const status=await api('/api/status');
  $('checks').replaceChildren(...status.checks.map(check=>{const li=document.createElement('li');li.textContent=check.name+'：'+(check.ready?'已配置':'待接通');return li;}));
}
$('login-form').addEventListener('submit',action(async()=>{await api('/api/login',{token:$('access-token').value});$('access-token').value='';await enter();}));
$('meeting-url').addEventListener('input',()=>{linkDirty=true;localStorage.setItem('meeting-url:'+root.pathname,$('meeting-url').value.trim());renderControls();});
$('clear-context').addEventListener('click',action(async()=>{
  if(!selected||clearing||connectionRequest)return;clearing=true;renderControls();
  try{const next=await api('/api/meetings/'+selected+'/context-reset',{contextId:state.context?.id??null});renderSnapshot(next);notify('上下文已清空，接下来的发言会重新记录。');}
  finally{clearing=false;await refresh();renderControls();}
}));
$('question').addEventListener('input',()=>{dirty=true;pendingSendId=null;renderControls();});
$('participant').addEventListener('change',renderControls);
$('company-access').addEventListener('change',action(async()=>{try{await api('/api/meetings/'+selected+'/company-access',{enabled:$('company-access').checked});}finally{await refresh();}}));
$('join').addEventListener('click',action(async()=>{
  if(connectionRequest){
    if(connectionRequest.kind==='joining'){connectionRequest.leaveRequested=true;notify('已收到退出请求，正在结束入会连接。');renderControls();}
    return;
  }
  const meetingUrl=$('meeting-url').value.trim();
  if(!state?.canLeave&&!/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(meetingUrl))throw Error('请填写有效的 Google Meet 会议链接');
  const request=connectionRequest={kind:state?.canLeave?'leaving':'checking',id:selected,leaveRequested:false};renderControls();
  try{
    if(state?.canLeave){await api('/api/meetings/'+request.id+'/leave',{});notify('Co-Agent 已退出本次会议。');return;}
    notify('正在连接会议…');
    const saved=await api('/api/meetings');
    const candidates=saved.meetings.filter(m=>m.meetingUrl===meetingUrl);
    const snapshots=await Promise.all(candidates.map(m=>api('/api/meetings/'+m.id+'?view=control')));
    const existing=snapshots.find(s=>s.canLeave||s.connection==='joining'||s.connection==='listening');
    if(existing){
      selected=request.id=existing.meeting.id;localStorage.setItem('meeting-selection:'+root.pathname,selected);linkDirty=false;renderSnapshot(existing);
      if(existing.connection!=='disconnected'){notify('已切回这场会议正在使用的连接。');return;}
      await api('/api/meetings/'+request.id+'/leave',{});
    }else{
      const meeting=candidates[0]||await api('/api/meetings',{title:'本次会议',meetingUrl});
      selected=request.id=meeting.id;localStorage.setItem('meeting-selection:'+root.pathname,selected);linkDirty=false;
    }
    request.kind='joining';renderControls();
    await api('/api/meetings/'+request.id+'/join',{});
    if(request.leaveRequested){request.kind='leaving';renderControls();await api('/api/meetings/'+request.id+'/leave',{});notify('Co-Agent 已退出本次会议。');}
    else notify('已申请入会，请主持人在 Google Meet 准入 Co-Agent。');
  }finally{connectionRequest=null;await refresh();renderControls();}
}));
$('start').addEventListener('click',action(async()=>{
  if(questionPending)return;questionPending=true;renderControls();const id=selected,contextId=state.context?.id??null;
  try{const question=await api('/api/meetings/'+id+'/question-start',{participantId:$('participant').value,contextId});
    if(id===selected&&contextId===(state.context?.id??null)){dirty=false;reviewOffered=false;pendingSendId=null;$('question').value='';state.question={...question,text:''};renderControls();notify('正在听你的问题。说完后点“说完，发送”。');}
    await refresh();
  }finally{questionPending=false;renderControls();}
}));
$('retry').addEventListener('click',action(async()=>{
  const previous=state.events.findLast(e=>e.type==='answer.started');if(!previous||retryPending)return;
  retryPending=true;renderControls();try{await api('/api/meetings/'+selected+'/send',{requestId:crypto.randomUUID(),text:previous.payload.question,contextId:state.context?.id??null});await refresh();}finally{retryPending=false;renderControls();}
}));
$('send').addEventListener('click',action(async()=>{
  const contextId=state.context?.id??null,id=selected;
  $('send').disabled=true;
  try{
    if(state?.question&&state.question.endMs==null){
      const candidate=await api('/api/meetings/'+id+'/question-finish',{contextId});
      if(contextId!==(state.context?.id??null))throw Error('上下文已清空，请重新提问');
      if(!dirty)$('question').value=candidate.text;
      if(candidate.needsReview&&!dirty&&!reviewOffered){reviewOffered=true;await refresh();$('question').focus();notify((candidate.reason||'请核对提问文字')+'；确认文字后再次点击发送，或直接修改文字。');return;}
    }
    pendingSendId??=crypto.randomUUID();
    const body={requestId:pendingSendId,contextId};
    if(dirty||reviewOffered||!state?.question){body.text=$('question').value;body.reviewed=Boolean(state?.question);}
    await api('/api/meetings/'+id+'/send',body);pendingSendId=null;dirty=false;reviewOffered=false;await refresh();
  }finally{renderControls();}
}));
$('stop').addEventListener('click',action(async()=>{await api('/api/meetings/'+selected+'/stop',{});await refresh();}));
api('/api/access').then(access=>access.loginRequired?$('login').hidden=false:enter()).catch(error=>notify(error.message));
setInterval(()=>refresh().catch(error=>notify(error.message)),2000);
setInterval(()=>{if(state)renderControls();},1000);
