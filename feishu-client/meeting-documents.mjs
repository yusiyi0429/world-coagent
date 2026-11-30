import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
const execute=promisify(execFile),hash=text=>createHash('sha256').update(text).digest('hex');
const tokenPattern=/^[A-Za-z0-9_-]{5,128}$/;
export function documentReference(value){
  try{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.username||url.password||url.port||!/(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(url.hostname))return null;
    const match=url.pathname.match(/^\/(docx|wiki|docs|sheets|slides|base|file)\/([A-Za-z0-9_-]{5,128})\/?$/);
    if(!match)return null;
    return {kind:match[1],token:match[2],url:url.origin+'/'+match[1]+'/'+match[2]};
  }catch{return null;}
}

// Exact, meeting-linked documents only. No catalog search, linked-page crawl,
// personal identity fallback, or persistent private-content cache.
export class MeetingDocumentReader {
  constructor({binary='/data/bin/lark-cli',run}={}){
    this.run=run||((args,signal)=>{
      const env={...process.env,LARKSUITE_CLI_NO_UPDATE_CHECK:'1'};
      delete env.LARKSUITE_CLI_APP_ID;delete env.LARKSUITE_CLI_APP_SECRET;
      return execute(binary,args,{signal,timeout:18000,maxBuffer:3*1024*1024,env}).then(r=>r.stdout);
    });
  }
  async cli(args,signal){
    signal?.throwIfAborted();
    try{
      const raw=await this.run(['--profile','nexus-meeting-reader',...args,'--as','bot'],signal);
      const result=typeof raw==='string'?JSON.parse(raw):raw;
      if(result.ok!==true||result.identity!=='bot')throw Error('Document reader identity or access rejected');
      return result.data;
    }catch(error){
      signal?.throwIfAborted();
      // Never include command stdout/stderr, document text or credentials in logs.
      throw Object.assign(Error('Meeting document unavailable to Nexus'),{code:'MEETING_DOCUMENT_UNAVAILABLE'});
    }
  }
  async resolve(ref,signal){
    if(!tokenPattern.test(ref.token)||!['docx','wiki'].includes(ref.kind))throw Object.assign(Error('Unsupported meeting document'),{code:'MEETING_DOCUMENT_UNSUPPORTED'});
    if(ref.kind==='docx')return ref.token;
    const data=await this.cli(['wiki','+node-get','--node-token',ref.token],signal),node=data.node||data;
    if(node.obj_type!=='docx'||!tokenPattern.test(node.obj_token))throw Object.assign(Error('Unsupported linked wiki content'),{code:'MEETING_DOCUMENT_UNSUPPORTED'});
    return node.obj_token;
  }
  async read(ref,{signal}={}){
    const objectId=await this.resolve(ref,signal);
    const data=await this.cli(['docs','+fetch','--doc',objectId,'--doc-format','markdown'],signal),doc=data.document;
    if(!doc||doc.document_id&&doc.document_id!==objectId||typeof doc.content!=='string'||!doc.content.trim()||!/^\d+$/.test(String(doc.revision_id)))throw Object.assign(Error('Invalid meeting document'),{code:'MEETING_DOCUMENT_INVALID'});
    const text=doc.content.slice(0,14000);
    return {objectId,version:String(doc.revision_id),title:String(doc.title||ref.title||'会议关联文档').slice(0,200),text,contentDigest:hash(doc.content),truncated:doc.content.length>text.length};
  }
  async validate(ref,source,{signal}={}){
    const id=await this.resolve(ref,signal);if(id!==source.documentId)return false;
    const data=await this.cli(['api','GET','/open-apis/docx/v1/documents/'+id],signal);
    return String(data.document?.revision_id)===String(source.documentVersion);
  }
}
