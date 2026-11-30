importScripts('config.js');
let cached=null,at=0;
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(message?.type!=='nexus-camera-state'||!sender.tab?.url?.startsWith('https://vc.feishu.cn/'))return;
  if(cached&&Date.now()-at<400){respond(cached);return;}
  fetch('http://127.0.0.1:14682/camera-state',{headers:{Authorization:'Bearer '+self.NEXUS_CAMERA_TOKEN},credentials:'omit',signal:AbortSignal.timeout(2500)})
    .then(response=>{if(!response.ok)throw Error('Board disconnected');return response.json();})
    .then(state=>{cached=state;at=Date.now();respond(state);})
    // A missed poll keeps the last good frame (no flashing); only a long outage shows the error state.
    .catch(()=>respond(cached&&Date.now()-at<15000?cached:{phase:'error',label:'连接暂时中断',title:'Nexus',points:[],question:'',companyAccess:false}));
  return true;
});
chrome.runtime.onMessage.addListener((message,sender)=>{
  if(message?.type!=='nexus-camera-stats'||!sender.tab?.url?.startsWith('https://vc.feishu.cn/'))return;
  fetch('http://127.0.0.1:14682/camera-stats',{method:'POST',headers:{Authorization:'Bearer '+self.NEXUS_CAMERA_TOKEN,'Content-Type':'application/json'},credentials:'omit',body:JSON.stringify(message.stats||{}),signal:AbortSignal.timeout(2500)}).catch(()=>{});
});
