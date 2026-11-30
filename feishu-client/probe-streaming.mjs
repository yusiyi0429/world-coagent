import {readFile,writeFile} from 'node:fs/promises';
import {isIP} from 'node:net';
import {createSentenceAnswerer} from '../server/sentence-stream.mjs';
import {MeetingStore} from '../server/store.mjs';
import {MeetingSession} from '../server/session.mjs';
import {SpeechClient} from '../server/speech.mjs';
import {PulseMicrophone} from './audio.mjs';
import {prepareSpeech} from './prepared-speech.mjs';
import {groundedVisual} from './visuals.mjs';
import {MeetingBoard,answerBoard} from './board.mjs';

// Public fixtures only. --speak writes to the isolated virtual microphone, never a physical device.
const env=JSON.parse(await readFile('/data/providers.json','utf8')),speak=process.argv.includes('--speak');
const transport=(url,options)=>{const target=new URL(url),host=target.host;if(target.hostname==='host.docker.internal'&&isIP(env.NEXUS_MODEL_GATEWAY_IP)===4){target.hostname=env.NEXUS_MODEL_GATEWAY_IP;return fetch(target,{...options,headers:{...options.headers,Host:host}});}return fetch(url,options);};
const speech=new SpeechClient({key:env.VOLC_SPEECH_API_KEY,ttsResource:env.VOLC_TTS_RESOURCE_ID,speaker:env.VOLC_TTS_SPEAKER});
const microphone=new PulseMicrophone({speech});
const answerer=createSentenceAnswerer({key:env.MEETING_MODEL_API_KEY,base:env.MEETING_MODEL_BASE_URL,model:'aliyun/deepseek-v4.1-flash',mode:'low',transport});
const cases=[
 {name:'context',source:'接口原来周三交付。最新决定改到周五交付，周四只做只读演示。',question:'刚才最终决定周几交付接口？'},
 {name:'bar',source:'一月销售额10万元；二月销售额15万元；三月销售额12万元。',question:'用柱状图展示这三个月的销售额，简短说明变化。'},
 {name:'line',source:'一月销售额10万元；二月销售额15万元；三月销售额12万元。',question:'用折线图展示这三个月的销售额，简短说明趋势。'},
 {name:'pie',source:'研发投入6万元；运营投入4万元。',question:'用饼图展示这两项投入构成，简短说占比。'},
 {name:'table',source:'接口项目处于进行中；界面项目处于已关闭。',question:'用表格列出两个项目及其状态，简短回答。'},
 {name:'missing-data',source:'会议没有提供任何收入或预算数字。',question:'展示今年每个月的实际收入折线图。'}
];
const results=[];
try{
 const selected=process.argv.find(a=>a.startsWith('--case='))?.slice(7);
 for(const item of cases.filter(c=>(!selected||c.name===selected)&&(!process.argv.includes('--charts-only')||['bar','line'].includes(c.name)))){
  const store=new MeetingStore(),meeting=store.create(),board=new MeetingBoard(),rejectedBoards=[];let visualRejected=0;
  const session=new MeetingSession(store,meeting.id,{streamAnswers:true,answerer,segmentBoard:(segment,context)=>{
    const visual=groundedVisual(segment.board,{...context,text:segment.text,sourceIds:segment.sourceIds});
    if(segment.board&&['bar','line','pie','table'].includes(segment.board.kind)&&!visual){visualRejected++;rejectedBoards.push(segment.board);}
    return visual||{kind:'points',...answerBoard(segment),explicit:Boolean(segment.board)};
  },...(speak?{prepareSpeech:options=>prepareSpeech(speech,options)}:{}),player:speak?options=>microphone.play(options):async({onStart})=>{onStart();return {kind:'player_ack'};},onEvent:event=>board.event(event)});
  session.transcript({participantId:'public-fixture',participantName:'公开示例',text:item.source,final:true,startMs:Date.now()-1000,endMs:Date.now()});
  session.send({requestId:item.name,text:item.question});const job=session.current;await job.done;
  const answer=session.events().findLast(e=>e.type==='answer.generated')?.payload;
  const result={name:item.name,status:job.status,text:answer?.text,visualRejected,rejectedBoards,board:board.snapshot(),timing:session.events().findLast(e=>e.type==='answer.timing')?.payload,speak,realMeeting:false};
  results.push(result);console.log(JSON.stringify(result));store.close();
 }
 await writeFile('/data/stream-probe-results.json',JSON.stringify({publicFixturesOnly:true,realMeeting:false,speak,results},null,2),{mode:0o600});
}finally{if(speak)await microphone.close();}
