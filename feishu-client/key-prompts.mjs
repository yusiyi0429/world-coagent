// Uses the existing meeting preparation tick; no separate listener or notification channel.
export function createMeetingKeyPrompts({snapshot,retrieve,revalidate,decide,present,clock=Date.now}){
  let active=false,meetingId=null,lastEntry=null,lastAttempt=-Infinity;
  const shown=new Set();
  const context=()=>{
    const state=snapshot(),entries=state.entries.filter(entry=>entry.payload.final===true).slice(-8);
    return{...state,entries,signature:JSON.stringify(entries.map(entry=>[entry.id,entry.payload.text]))};
  };
  return async function tick(){
    const before=context();
    if(!before.allowed){present(null);return{status:'disabled'};}
    if(meetingId!==before.meetingId){meetingId=before.meetingId;lastEntry=null;lastAttempt=-Infinity;shown.clear();}
    if(active||before.busy||!before.entries.length||before.signature===lastEntry||clock()-lastAttempt<60000)return{status:'idle'};
    active=true;lastAttempt=clock();lastEntry=before.signature;
    try{
      const question=before.entries.map(entry=>entry.payload.text).join('\n').slice(-1800);
      const sources=await retrieve(question);
      if(!sources.length)return{status:'no_evidence'};
      const prompt=await decide({entries:before.entries,sources});
      if(!prompt)return{status:'quiet'};
      const key=JSON.stringify(prompt.evidence.map(item=>[item.sourceId,item.quote]));
      if(shown.has(key))return{status:'duplicate'};
      if(!await revalidate(sources))return{status:'source_changed'};
      const current=context();
      if(!current.allowed||current.busy||current.meetingId!==before.meetingId||current.audienceVersion!==before.audienceVersion||current.signature!==before.signature)return{status:'context_changed'};
      present(prompt);shown.add(key);return{status:'shown'};
    }catch(error){return{status:'unavailable',code:/^[A-Z0-9_]{1,100}$/u.test(error?.code||'')?error.code:'KEY_PROMPT_UNAVAILABLE'};}
    finally{active=false;}
  };
}
