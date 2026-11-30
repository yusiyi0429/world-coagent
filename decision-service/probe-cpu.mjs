// Runs in a disposable Node container with public synthetic data only.
import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {setTimeout as pause} from 'node:timers/promises';
import {createDecisionModel} from '/opt/nexus/runtime/feishu-client/decision-model.mjs';
const base='http://nexus-startlux-4b:18490/';
const fixtures=JSON.parse(await readFile('/verification/fixtures.json','utf8'));
const cases=['end','route'].flatMap(task=>fixtures.cases.filter(c=>c.task===task).slice(0,16));
const options=item=>({question:item.question,entries:(item.context||[]).map((text,i)=>({id:'public-'+i,seq:i,payload:{text,final:true,participantName:'参会者',startMs:i+1}})),sources:[]});
const warm=createDecisionModel({base,timeoutMs:120000});
for(const task of ['end','route']){
  const item=cases.find(c=>c.task===task),start=performance.now();
  const value=await warm[task](options(item));
  console.log(JSON.stringify({phase:'warmup',task,ms:performance.now()-start,value}));
}
const client=createDecisionModel({base}),rows=[];
for(const item of cases){
  const start=performance.now(),row={id:item.id,task:item.task,expected:item.task==='end'?item.expected:item.expected_effort};
  try{
    row.result=await client[item.task](options(item));
    row.selected=item.task==='end'?(row.result.complete?'complete':'incomplete'):row.result.effort;
    row.correct=row.selected===row.expected;
  }catch(error){row.error=error.code||error.name;row.correct=false;}
  row.ms=performance.now()-start;rows.push(row);console.log(JSON.stringify(row));
  await pause(row.error?10500:150);
}
const times=rows.map(r=>r.ms).toSorted((a,b)=>a-b);
console.log(JSON.stringify({phase:'summary',model:client.state(),count:rows.length,correct:rows.filter(r=>r.correct).length,errors:rows.filter(r=>r.error).length,medianMs:times[Math.floor(times.length*.5)],p95Ms:times[Math.ceil(times.length*.95)-1],scope:'Cloud CPU smoke only; does not enable the live demo.'}));
