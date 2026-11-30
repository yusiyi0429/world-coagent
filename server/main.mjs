import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {MeetingStore} from './store.mjs';
import {MeetingSession} from './session.mjs';
import {MeetingRuntime} from './runtime.mjs';

const files=new Map([['/','index.html'],['/app.js','app.js'],['/style.css','style.css'],['/media.html','media.html'],['/media.css','media.css'],['/player.js','player.js']]);
const localHosts=new Set(['127.0.0.1','localhost','[::1]']);
const mime={html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8'};
const same=(a,b)=>Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function createApp({store=new MeetingStore(),token='',localOnly=true,port=4347,runtime=new MeetingRuntime({env:{}}),basePath=''}={}) {
  const sessions=new Map(); const cookies=new Map();
  const session=id=>{
    if(!sessions.has(id)){const current=new MeetingSession(store,id,runtime.adapters(id));sessions.set(id,current);runtime.recover(current);}
    return sessions.get(id);
  };
  const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store'); res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
    try {
      const url=new URL(req.url,'http://'+(req.headers.host||'invalid'));
      if(basePath&&url.pathname.startsWith(basePath+'/'))url.pathname=url.pathname.slice(basePath.length);
      if(localOnly&&!localHosts.has(url.hostname)) return reply(403,{error:'入口不可用'});
      if(req.headers.origin&&req.headers.origin!==url.origin&&req.headers.origin!=='https://'+url.host) return reply(403,{error:'请求来源不符'});
      if(req.method==='GET'&&files.has(url.pathname)) {
        const name=files.get(url.pathname); res.writeHead(200,{'Content-Type':mime[name.split('.').at(-1)]});
        return res.end(await readFile(new URL('../client/'+name,import.meta.url)));
      }
      if(url.pathname==='/api/access'&&req.method==='GET') {
        const authCookie=(req.headers.cookie||'').match(/(?:^|;\s*)meeting_session=([a-f0-9]{64})(?:;|$)/)?.[1];
        return reply(200,{loginRequired:!localOnly&&!(cookies.get(authCookie)>Date.now())});
      }
      let body={};
      if(req.method==='POST') {
        if(req.headers['content-type']!=='application/json') return reply(415,{error:'请求格式不符'});
        let bytes=0;const chunks=[];
        for await(const chunk of req){bytes+=chunk.length;if(bytes>65536)return reply(413,{error:'请求过大'});chunks.push(chunk);}
        body=JSON.parse(Buffer.concat(chunks).toString()||'{}');
      }
      if(url.pathname==='/api/login'&&req.method==='POST') {
        if(!token||typeof body.token!=='string'||!same(body.token,token)) return reply(401,{error:'访问口令错误'});
        const cookie=randomBytes(32).toString('hex');cookies.set(cookie,Date.now()+8*60*60*1000);
        res.setHeader('Set-Cookie',`meeting_session=${cookie}; HttpOnly; SameSite=Strict; Path=${basePath||'/'}; Max-Age=28800${localOnly?'':'; Secure'}`);
        return reply(200,{ok:true});
      }
      const cookie=(req.headers.cookie||'').match(/(?:^|;\s*)meeting_session=([a-f0-9]{64})(?:;|$)/)?.[1];
      if(!localOnly&&!(cookies.get(cookie)>Date.now())) return reply(401,{error:'请先输入访问口令'});
      if(url.pathname==='/api/status'&&req.method==='GET') return reply(200,{stage:runtime.ready?'meeting_integration':'local_control',meetingConnected:[...runtime.connections.keys()].some(id=>runtime.state(id).audioInputConnected),
        checks:[{name:'会议控制与日志',ready:true},{name:'Recall 入会与语音配置',ready:runtime.ready},{name:runtime.env?.MEETING_MODEL==='wangsu/gpt-6.1-sol'?'推理模型 · GPT 6.1':'推理模型配置',ready:Boolean(runtime.answerer)},{name:'公司资料只读访问',ready:runtime.world.ready}]});
      if(url.pathname==='/api/meetings'&&req.method==='GET') return reply(200,{meetings:store.list()});
      if(url.pathname==='/api/meetings'&&req.method==='POST') return reply(201,store.create(body));
      const match=url.pathname.match(/^\/api\/meetings\/([a-f0-9-]{36})(?:\/(join|leave|context-reset|company-access|question-start|question-finish|question-cancel|send|stop|export))?$/);
      if(match){
        const current=session(match[1]);const action=match[2];
        if(req.method==='GET'&&!action) return reply(200,current.snapshot({compact:url.searchParams.get('view')==='control'}));
        if(req.method==='GET'&&action==='export') return reply(200,{contractVersion:1,meeting:store.require(match[1]),context:current.context,events:current.contextEvents(),reviewStatus:'unconfirmed'});
        if(req.method==='POST'){
          if(['context-reset','send','question-start','question-finish'].includes(action)&&body.contextId!==undefined&&body.contextId!==current.context.id)return reply(409,{error:'上下文已清空，请重新提问'});
          if(action==='context-reset'){runtime.resetContext(current);return reply(200,current.snapshot({compact:true}));}
          if(action==='join')return reply(200,await runtime.join(current));
          if(action==='leave')return reply(200,await runtime.leave(current.id));
          if(action==='company-access')return reply(200,runtime.approveCompany(current,body.enabled===true));
          if(action==='stop') return reply(200,current.stop());
          if(action==='question-cancel'){current.cancelQuestion();return reply(200,{ok:true});}
          if(action==='send') return reply(200,current.send(body));
          if(action==='question-start'||action==='question-finish') {
            if(!runtime.state(current.id).audioInputConnected)return reply(409,{error:'会议音频尚未接通，当前不能从 Google Meet 提取问题'});
            return reply(200,action==='question-start'?current.startQuestion(body):current.finishQuestion());
          }
        }
      }
      reply(404,{error:'找不到此操作'});
    } catch(error) {
      const allowed=['先选择本次提问人','已有一段提问正在记录','请先停止当前回答','请先核对口述提问','请先核对提问文字','缺少已结束的提问','文字不能为空，且不能超过20000字','本次会议已有机器人，请先退出','需要先入会并连接会议播放器','先保存 Google Meet 链接'];
      reply(error.status||400,{error:allowed.includes(error.message)?error.message:error.code?.startsWith('RECALL_HTTP_')?'入会服务返回 '+error.code.replace('RECALL_HTTP_','')+'，请核对服务额度和会议设置':'操作未完成，请核对输入和接入状态'});
    }
  });
  runtime.attach(server,{basePath,sessionFor:session});
  for(const meeting of store.list())session(meeting.id);
  server.on('close',()=>{for(const current of sessions.values()) current.stop('server_stopped');runtime.close();});
  return {server,store,port,runtime};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const host=process.env.MEETING_HOST||'127.0.0.1';
  const port=Number(process.env.MEETING_PORT||4347);
  const token=process.env.MEETING_CONTROL_TOKEN||'';
  const localOnly=['127.0.0.1','::1'].includes(host);
  if(!localOnly&&token.length<32) throw new Error('公网运行需配置至少32字符的独立访问口令');
  const dataDir=process.env.MEETING_DATA_DIR||fileURLToPath(new URL('../.runtime/',import.meta.url));
  const store=new MeetingStore(resolve(dataDir,'meetings.sqlite'));
  const runtime=new MeetingRuntime();const basePath=runtime.publicBase?new URL(runtime.publicBase).pathname.replace(/\/$/,''):'';
  const {server}=createApp({store,token,localOnly,port,runtime,basePath});
  server.listen(port,host,()=>console.log(`会议控制页已启动：http://${host}:${port}；区域 ap-northeast-1；入会配置${runtime.ready?'已具备':'待补齐'}`));
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{runtime.close();server.close(()=>{store.close();process.exit(0);});});
}
