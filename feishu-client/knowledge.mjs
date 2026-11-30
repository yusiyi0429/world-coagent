import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {readKnowledge} from './vendor/nexus-knowledge/knowledge.ts';
const execute=promisify(execFile);
const SPACE='7700000000000000101',PROFILE='nexus-meeting-reader';
const stable=value=>value.replace(/；读取时间：[^\n]+/,'');
const digest=value=>createHash('sha256').update(stable(value)).digest('hex');

// Reuses the approved bot/space reader. Never invokes a personal user identity.
export class MeetingKnowledge {
  constructor({binary='/data/bin/lark-cli',read=readKnowledge}={}){this.binary=binary;this.read=read;this.queries=new Map();}
  async lookup(question,signal){
    const env={...process.env,LARKSUITE_CLI_NO_UPDATE_CHECK:'1'};delete env.LARKSUITE_CLI_APP_ID;delete env.LARKSUITE_CLI_APP_SECRET;
    const result=await this.read(question,SPACE,PROFILE,async(command,args)=>{
      signal?.throwIfAborted();
      if(command==='lark-cli'){
        const {stdout}=await execute(this.binary,args,{signal,timeout:45000,maxBuffer:5*1024*1024,env});return stdout;
      }
      // The inherited reader may request PDF extraction; only the installed fixed binary is allowed.
      if(command!=='/usr/bin/pdftotext')throw Error('PDF text extraction unavailable');
      const {stdout}=await execute(command,args,{signal,timeout:15000,maxBuffer:5*1024*1024,env});return stdout;
    },{bodyConcurrency:3});
    signal?.throwIfAborted();return result;
  }
  async search(question,{signal}={}){
    const result=await this.lookup(question,signal);if(!result.sources.length)return [];
    const hash=digest(result.text),id='feishu-knowledge:'+hash;
    this.queries.set(id,{question,hash});if(this.queries.size>30)this.queries.delete(this.queries.keys().next().value);
    const marker='本次实际读取的正文（最多三篇，每篇最多一万四千字符）：';
    const body=result.text.split(marker).slice(1).join(marker);
    return [{id,title:'已授权飞书知识库正文',classification:'recorded_content',origin:'feishu_knowledge',
      text:body.slice(0,42000),sourceUrls:result.sources,contentDigest:hash,retrievedAt:new Date().toISOString(),
      coverageNote:'仅按标题检索已授权知识空间，最多3篇正文；不含评论，不代表全库全文搜索。普通文档记录不等于正式确认。'}];
  }
  async revalidate(sources,{signal}={}){
    for(const source of sources){
      const saved=this.queries.get(source.id);if(!saved)return false;
      const current=await this.lookup(saved.question,signal);if(!current.sources.length||digest(current.text)!==saved.hash)return false;
    }
    return true;
  }
}
