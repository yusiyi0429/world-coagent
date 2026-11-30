(()=>{
  if(!navigator.mediaDevices||window.__nexusMeetingCamera)return;window.__nexusMeetingCamera=true;
  const media=navigator.mediaDevices,originalGet=media.getUserMedia.bind(media),originalList=media.enumerateDevices.bind(media);
  let state={phase:'listening',label:'正在听会',title:'Nexus',points:[],question:'',companyAccess:false};
  window.addEventListener('message',event=>{
    if(event.source!==window||event.origin!==location.origin||event.data?.type!=='nexus-camera-board')return;
    const next=event.data.state;if(next&&typeof next==='object')state=next;
  });
  // Diagnostics: what the meeting actually sends (resolution, fps, bitrate, why it is limited).
  const peers=new Set(),Native=window.RTCPeerConnection,last=new Map();
  if(Native){window.RTCPeerConnection=function(...args){const pc=new Native(...args);peers.add(pc);pc.addEventListener('connectionstatechange',()=>{if(pc.connectionState==='closed')peers.delete(pc);});return pc;};window.RTCPeerConnection.prototype=Native.prototype;Object.setPrototypeOf(window.RTCPeerConnection,Native);}
  // Some meeting builds encode with WebCodecs instead of WebRTC: record the video encoder configs they ask for.
  const encoders=[];
  if(window.VideoEncoder){const configure=VideoEncoder.prototype.configure;VideoEncoder.prototype.configure=function(config){try{encoders.push({codec:String(config.codec).slice(0,20),width:config.width,height:config.height,bitrate:config.bitrate,framerate:config.framerate,mode:config.bitrateMode||config.latencyMode});if(encoders.length>20)encoders.shift();}catch{}return configure.call(this,config);};}
  setInterval(async()=>{
    const layers=[];
    for(const pc of peers){try{(await pc.getStats()).forEach(r=>{if(r.type==='outbound-rtp'&&r.kind==='video'&&r.frameWidth){const prev=last.get(r.id);last.set(r.id,{bytes:r.bytesSent,t:r.timestamp});layers.push({width:r.frameWidth,height:r.frameHeight,fps:r.framesPerSecond,kbps:prev?(r.bytesSent-prev.bytes)*8/(r.timestamp-prev.t):null,targetKbps:r.targetBitrate?r.targetBitrate/1000:null,limitation:r.qualityLimitationReason,encoder:r.encoderImplementation});}});}catch{}}
    layers.sort((a,b)=>b.width-a.width);const enc=encoders.at(-1);
    window.postMessage({type:'nexus-camera-stats',stats:{...(layers[0]||{}),layers:layers.length,peers:peers.size,encoders:encoders.length,
      ...(enc&&!layers.length?{width:enc.width,height:enc.height,targetKbps:enc.bitrate?enc.bitrate/1000:null,fps:enc.framerate,encoder:'webcodecs:'+enc.codec,limitation:enc.mode||''}:{})}},location.origin);
  },10000);
  media.enumerateDevices=async()=>{
    const devices=await originalList();
    return [...devices,{kind:'videoinput',deviceId:'nexus-meeting-board',groupId:'nexus-video',label:'Nexus 会议画面',toJSON(){return {kind:this.kind,deviceId:this.deviceId,groupId:this.groupId,label:this.label};}}];
  };
  media.getUserMedia=async constraints=>{
    if(!constraints?.video)return originalGet(constraints);
    // Audio always uses the original getUserMedia path and PulseAudio device.
    const audio=constraints.audio?await originalGet({audio:constraints.audio,video:false}):null;
    const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=720;
    const ctx=canvas.getContext('2d',{alpha:false});window.NexusMeetingBoard.draw(ctx,state,performance.now());
    const stream=canvas.captureStream(12),video=stream.getVideoTracks()[0];
    // Text-heavy content: ask the encoder to keep resolution and drop frame rate under pressure.
    try{video.contentHint='text';}catch{}
    const timer=setInterval(()=>window.NexusMeetingBoard.draw(ctx,state,performance.now()),83);
    const stop=video.stop.bind(video);video.stop=()=>{clearInterval(timer);stop();};
    video.addEventListener('ended',()=>clearInterval(timer),{once:true});
    for(const track of audio?.getAudioTracks()||[])stream.addTrack(track);
    return stream;
  };
})();
