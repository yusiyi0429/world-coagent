const params=new URLSearchParams(location.hash.slice(1)),session=params.get('session'),token=params.get('token');
history.replaceState(null,'',location.pathname);
const status=document.getElementById('media-status');
const answer=document.getElementById('board-answer'),placeholder=document.getElementById('board-placeholder');
let ws,active=null,context=null,sources=new Set(),connectCount=0;
function stop(){for(const source of sources){try{source.stop();}catch{}}sources.clear();active=null;}
function ack(){if(active?.ended&&sources.size===0&&ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({type:'played',answerId:active.id,samples:active.samples}));active=null;}}
function connect(){
  const url=new URL('ws/player/'+session+'/',location.href);url.protocol=location.protocol==='https:'?'wss:':'ws:';
  ws=new WebSocket(url);
  ws.onopen=()=>ws.send(JSON.stringify({type:'auth',token}));
  let processing=Promise.resolve();
  const handle=async event=>{
    try{
      const message=JSON.parse(event.data);
      if(message.type==='board'){document.body.dataset.phase=message.phase;status.textContent=message.label;answer.textContent=message.text||'';answer.dataset.long=String((message.text||'').length>190);placeholder.hidden=Boolean(message.text);return;}
      if(message.type==='ready'){connectCount=0;status.textContent='会议助手已连接';return;}
      if(message.type==='stop'){if(active?.id===message.answerId)stop();status.textContent='已停止回答';return;}
      if(message.type==='start'){
        stop();context??=new AudioContext({sampleRate:16000});await context.resume();
        active={id:message.answerId,samples:0,rate:message.sampleRate,next:context.currentTime+0.08,ended:false};return;
      }
      if(!active||message.answerId!==active.id)return;
      if(message.type==='audio'){
        const binary=atob(message.pcm),bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));
        if(bytes.length%2)throw Error('Invalid PCM');const view=new DataView(bytes.buffer),buffer=context.createBuffer(1,bytes.length/2,active.rate),samples=buffer.getChannelData(0);
        for(let i=0;i<samples.length;i++)samples[i]=view.getInt16(i*2,true)/32768;
        const source=context.createBufferSource();source.buffer=buffer;source.connect(context.destination);sources.add(source);
        const start=Math.max(active.next,context.currentTime+0.02);active.next=start+buffer.duration;active.samples+=samples.length;
        source.onended=()=>{sources.delete(source);ack();};source.start(start);return;
      }
      if(message.type==='end'){active.ended=true;ack();}
    }catch{const answerId=active?.id;stop();status.textContent='音频播放失败';if(answerId)ws.send(JSON.stringify({type:'playback_error',answerId}));}
  };
  ws.onmessage=event=>{processing=processing.then(()=>handle(event));};
  ws.onclose=()=>{stop();status.textContent='连接已断开';answer.textContent='';placeholder.hidden=false;document.body.dataset.phase='error';if(++connectCount<=10)setTimeout(connect,2000);};
  ws.onerror=()=>{};
}
if(session&&token)connect();else status.textContent='缺少本次会议的连接凭据';
