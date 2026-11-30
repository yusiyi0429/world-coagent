// The page receives presentation data only. The read-only token stays in the worker.
function update(){chrome.runtime.sendMessage({type:'nexus-camera-state'}).then(state=>{
  if(state)window.postMessage({type:'nexus-camera-board',state},location.origin);
}).catch(()=>{});}
update();setInterval(update,500);
window.addEventListener('message',event=>{
  if(event.source!==window||event.origin!==location.origin||event.data?.type!=='nexus-camera-stats')return;
  chrome.runtime.sendMessage({type:'nexus-camera-stats',stats:event.data.stats}).catch(()=>{});
});
