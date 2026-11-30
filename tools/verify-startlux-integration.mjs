// Public fixtures only. This exercises the production adapter, not an answer model.
import {readFile,writeFile,mkdir,appendFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {setTimeout as pause} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {createDecisionModel} from '../feishu-client/decision-model.mjs';

const base=process.env.STARTLUX_VERIFY_URL||'http://127.0.0.1:18500/';
const directory=process.env.STARTLUX_VERIFY_OUT||new URL('../verification/startlux-integration-20261016/',import.meta.url);
const original=JSON.parse(await readFile(new URL('../verification/startlux-benchmark-20261016/fixtures.json',import.meta.url)));
const additional=[
  ['我想先把条件说全，你暂时不用回答。',false],
  ['等会儿，我还有一个要求没说。',false],
  ['现在先不要给结论，我再补个数字。',false],
  ['如果新增两个地区的销售团队，预算方面的话。',false],
  ['请把这几件事情按照。',false],
  ['我问的不止是成本，还有。',false],
  ['先等等我，我把后半句补上。',false],
  ['我是想问，假如我们这个季度。',false],
  ['关于刚才那个供应商的交期。',false],
  ['先别开口，我还在讲背景。',false],
  ['我刚才说的那个问题还没讲完整。',false],
  ['不是这个意思，我换个说法，就是。',false],
  ['别急着答，我还有补充。',false],
  ['如果只能选一个的话，你。',false],
  ['请按我们昨天确认的。',false],
  ['先让大家把意见说完，然后。',false],
  ['请解释“先别回答”这四个字的含义。',true],
  ['刚才他说“等我一下”，是在要求我们等他吗？',true],
  ['把「还没讲完」翻译成英文。',true],
  ['请找出会议里所有关于等待的决定。',true],
  ['问题说完了，请回答。',true],
  ['先不要回答。好了，现在可以回答了。',true],
  ['比较刚才提出的两个预算版本。',true],
  ['公司是否已经决定暂停这个项目？',true],
  ['如果供应商不能按时交货，我们应该怎么办？',true],
  ['缺少的数据也列出来。',true],
  ['只查现有记录，暂时不用给建议。',true],
  ['这个结论有没有证据？',true],
  ['谁来承担这个风险，你建议一下。',true],
  ['我已经说完了。请开始。',true],
  ['先列三个选项，然后说说你更支持哪个。',true],
  ['他说“先别回答”，这句话有没有歧义？',true],
].map(([question,complete],i)=>({id:`integration-holdout-${String(i).padStart(2,'0')}`,task:'end',question,expected:complete?'complete':'incomplete',cohort:'new_integration_holdout'}));
await mkdir(directory,{recursive:true});
const fixture={scope:'Public synthetic fixtures only; no company reads, no GPT calls. Production decision adapter with conservative confidence gate and explicit conversation-control guard.',labels_frozen_before_inference:true,repetitions:2,cases:[...original.cases,...additional]};
const json=JSON.stringify(fixture,null,2)+'\n';
await writeFile(new URL('fixtures.json',directory instanceof URL?directory:new URL('file://'+directory.replace(/\/?$/,'/'))),json);
const path=name=>directory instanceof URL?new URL(name,directory):directory+'/'+name;
await writeFile(path('fixtures.sha256'),createHash('sha256').update(json).digest('hex')+'\n');
await writeFile(path('results.jsonl'),'');
const client=createDecisionModel({base}),rows=[];
const run=async(item,repeat,warmup=false)=>{
  const start=performance.now();let row={id:item.id,task:item.task,cohort:item.cohort,repeat,warmup,expected:item.task==='end'?item.expected:item.expected_effort};
  try{
    const args={question:item.question,entries:(item.context||[]).map((text,i)=>({id:'public-'+i,seq:i,payload:{text,final:true,participantName:'参会者',startMs:i+1}})),sources:[]};
    const result=await client[item.task](args);
    row={...row,result,selected:item.task==='end'?(result.complete?'complete':'incomplete'):result.effort};
    row.correct=row.selected===row.expected;
  }catch(error){row.error=error.code||error.name;row.correct=false;}
  row.ms=performance.now()-start;rows.push(row);await appendFile(path('results.jsonl'),JSON.stringify(row)+'\n');
  // A timed-out HTTP caller does not imply the inference worker already stopped.
  await pause(row.error?10500:150);
};
for(const task of ['end','route'])await run(fixture.cases.find(c=>c.task===task),-1,true);
for(let repeat=0;repeat<fixture.repetitions;repeat++){
  for(const item of fixture.cases)await run(item,repeat);
  console.log(JSON.stringify({repeat,completed:fixture.cases.length}));
}
const measured=rows.filter(r=>!r.warmup),percentile=(a,p)=>a.toSorted((x,y)=>x-y)[Math.ceil(a.length*p)-1];
const summarize=items=>({count:items.length,correct:items.filter(r=>r.correct).length,errors:items.filter(r=>r.error).length,medianMs:percentile(items.map(r=>r.ms),.5),p95Ms:percentile(items.map(r=>r.ms),.95),falseComplete:items.filter(r=>r.task==='end'&&r.expected==='incomplete'&&r.selected==='complete').length,falseLow:items.filter(r=>r.task==='route'&&r.expected==='high'&&r.selected==='low').length});
const summary={base,fixtureSha256:createHash('sha256').update(json).digest('hex'),state:client.state(),all:summarize(measured),end:summarize(measured.filter(r=>r.task==='end')),route:summarize(measured.filter(r=>r.task==='route')),newHoldout:summarize(measured.filter(r=>r.cohort==='new_integration_holdout'))};
await writeFile(path('summary.json'),JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary));
