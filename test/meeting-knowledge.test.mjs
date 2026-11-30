import test from 'node:test';
import assert from 'node:assert/strict';
import {MeetingKnowledge} from '../feishu-client/knowledge.mjs';
const result=(body,at='2026-10-16T02:00:00Z')=>({sources:['https://example.feishu.cn/wiki/doc'],text:'知识库：7700000000000000101；读取时间：'+at+'\n目录\n本次实际读取的正文（最多三篇，每篇最多一万四千字符）：\n版本：1\n'+body});
test('knowledge revalidation ignores retrieval timestamps but rejects changed body/version evidence',async()=>{
  let body='已记录的资料',at='a';const calls=[];
  const reader=new MeetingKnowledge({read:async(query,space,profile,run,options)=>{calls.push({query,space,profile,options});return result(body,at);}});
  const sources=await reader.search('公司目标');assert.equal(sources.length,1);assert.equal(sources[0].origin,'feishu_knowledge');assert.match(sources[0].text,/已记录的资料/);assert.doesNotMatch(sources[0].text,/目录/);
  at='b';assert.equal(await reader.revalidate(sources),true);body='资料已改';assert.equal(await reader.revalidate(sources),false);
  assert.ok(calls.every(c=>c.space==='7700000000000000101'&&c.profile==='nexus-meeting-reader'));
  assert.ok(calls.every(c=>c.options.bodyConcurrency===3));
});
test('a catalog without readable bodies is not supplied as a company fact source',async()=>{
  const reader=new MeetingKnowledge({read:async()=>({sources:[],text:'目录里有一份计划，但正文未读取'})});assert.deepEqual(await reader.search('计划'),[]);
});
test('revoked knowledge access and cancellation do not return stale company content',async()=>{
  let denied=false;const reader=new MeetingKnowledge({read:async()=>{if(denied)throw Error('Denied');return result('旧正文');}});
  const sources=await reader.search('目标');denied=true;await assert.rejects(reader.revalidate(sources),/Denied/);await assert.rejects(reader.search('目标'),/Denied/);
  const controller=new AbortController();controller.abort();denied=false;await assert.rejects(reader.search('目标',{signal:controller.signal}));
});
