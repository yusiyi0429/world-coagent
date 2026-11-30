import {setTimeout as delay} from 'node:timers/promises';
export const receiptPhrases=['我查一下这份资料。','我核对一下。','我想一下关键的取舍。','这个我得想一下。','嗯，我理一下。','我想想。'];

// Receipts are contextual and optional. Fast answers bypass them entirely.
export class NaturalReceipts {
  constructor({player,waitMs=900}={}){this.player=player;this.waitMs=waitMs;this.pending=new Map();this.stages=new Map();this.readyIds=new Set();this.last='';}
  phrase(question,stage){
    const options=stage==='retrieving'?receiptPhrases.slice(0,2):
      /对比|比较|选择|优劣|区别|战略|风险/.test(question)?receiptPhrases.slice(2,4):receiptPhrases.slice(4);
    const text=options.find(value=>value!==this.last)||options[0];this.last=text;return text;
  }
  stage(id,stage){this.stages.set(id,stage);const pending=this.pending.get(id);if(pending)pending.stage=stage;}
  ready(id){const pending=this.pending.get(id);if(pending&&!pending.started)pending.cancel.abort();else if(!pending){this.readyIds.add(id);if(this.readyIds.size>100)this.readyIds.delete(this.readyIds.values().next().value);}}
  async play({answerId,question='',signal}){
    if(this.readyIds.delete(answerId)){this.stages.delete(answerId);return null;}
    const pending={cancel:new AbortController(),started:false,stage:this.stages.get(answerId)||null};this.pending.set(answerId,pending);
    const combined=AbortSignal.any([signal,pending.cancel.signal]);
    try{
      await delay(this.waitMs,null,{signal:combined});combined.throwIfAborted();pending.started=true;
      return await this.player({answerId,text:this.phrase(question,pending.stage),signal});
    }catch(error){if(!signal.aborted&&pending.cancel.signal.aborted)return null;throw error;}
    finally{if(this.pending.get(answerId)===pending)this.pending.delete(answerId);this.stages.delete(answerId);}
  }
}
