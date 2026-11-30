import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve(process.argv[2]||'apps/meeting-coagent-demo/verification/native-latency-20261016');
const json=async name=>JSON.parse(await readFile(root+'/'+name,'utf8'));
const lines=async name=>(await readFile(root+'/'+name,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
const stats=values=>{const a=values.filter(Number.isFinite).sort((a,b)=>a-b);return a.length?{n:a.length,minMs:a[0],p50Ms:a[Math.ceil(a.length*.5)-1],p95Ms:a[Math.ceil(a.length*.95)-1],maxMs:a.at(-1)}:{n:0};};
const history=await json('historical-metadata.json'),production=await lines('production-native.jsonl'),polls=production.filter(x=>x.type==='poll');
const live=polls.flatMap(x=>x.captions||[]).filter(x=>x.eligible);
const absentBounds=[];
for(let i=1;i<polls.length;i++)if(!polls[i-1].hasMore)for(const c of polls[i].captions||[])if(c.eligible)absentBounds.push(polls[i-1].receivedAt-polls[i-1].apiMs-c.endMs);
const paired=await lines('paired-bounded.jsonl'),after=await lines('paired-after-reading.jsonl'),pilot=await lines('paired-live.jsonl');
const observed=new Map(live.map(x=>[x.key,x])),windowMatches=after.filter(x=>x.strategy==='window').flatMap(x=>x.captions||[]).filter(x=>observed.has(x.key));
const report={
  generatedAt:new Date().toISOString(),quantiles:'nearest rank',
  history:{uniqueSentenceRoots:new Set(history.rows.map(x=>x.root)).size,lag:stats(history.rows.filter(x=>!x.revision).map(x=>x.lagMs)),meetings:Object.fromEntries([...new Set(history.rows.map(x=>x.meeting))].map(m=>[m,stats(history.rows.filter(x=>x.meeting===m&&!x.revision).map(x=>x.lagMs))]))},
  currentMeeting:{meetingNo:'100000010',polls:polls.length,uniqueCaptionRevisions:live.length,speechEndToApi:stats(live.map(x=>x.lagMs)),apiRequest:stats(polls.map(x=>x.apiMs)),localForward:stats(polls.map(x=>x.forwardMs)),notVisibleAtPriorPollLowerBound:stats(absentBounds),pollIntervals:stats(polls.slice(1).map((x,i)=>x.receivedAt-polls[i].receivedAt))},
  additionalQueries:{bounded:{requests:paired.length,failures:paired.filter(x=>x.failed).length,newSpeechSamples:paired.flatMap(x=>x.captions||[]).filter(x=>x.eligible).length},afterReading:{requests:after.length,failures:after.filter(x=>x.failed).length,matchedAlreadyObservedCaptions:windowMatches.length,windowDiscoveredEarlierThanProduction:windowMatches.filter(x=>x.receivedAt<observed.get(x.key).receivedAt).length,caveat:'Window reads were started after the reading, so these matches cannot establish equal discovery latency.'},pilot:{requests:pilot.length,failures:pilot.filter(x=>x.failed).length,invalidForSteadyState:true,reason:'Extra 2 requests/sec plus production 1/sec exceeds the subsequently verified 100/min endpoint limit. Raw initial error codes were not retained; errors cannot individually be assigned to rate limiting.'}},
  clocks:await json('clock-check.json'),
  finding:'Observed latency is dominated by waiting before transcript sentences become visible through the current UAT polling path. It is not explained by the measured request, forwarding, or clock offsets.',
  limitations:['Single tenant, one deployment and one identity path; this is not a multi-tenant load test.','Historical samples mix earlier application versions and polling conditions; report them separately from the new speech samples.','No synchronized client-subtitle rendering measurement or application-Bot push A/B was performed.','event_time matches sentence start in these samples; it is not an ASR completion or publication timestamp.','Whole-second source timestamps limit sub-second claims; 18 new captions provide only a coarse p95.','Public docs reviewed contain no numeric latency SLA for this polling endpoint; internal Feishu root cause requires vendor traces.'],
  officialSources:[{url:'https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/events',facts:['100 requests/minute','gray release','RFC3339 event time and millisecond speech-end fields']},{url:'https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/user-guide/agent-meeting-user-guide',facts:['UAT uses polling','Application Bot uses event subscription with polling recovery']}],
  communitySearch:'Searched the official developer community, official site search and indexed results for transcript_received, meeting-event delay and subtitle delay. No directly matching official confirmed 14-second-delay issue was found; this does not prove no such issue exists.',
  messagesSentToVendorOrCommunity:0,
  turnBoundaryModel:await json('boundary-model-checks.json'),
  humanVerification:await json('human-feedback.json'),
  runtimeEvidence:'runtime-three-second.json',
  programChecks:'checks.txt',
  joinedMeetingScreenshot:'three-second-rejoined.png'
};
await writeFile(root+'/report.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({history:report.history.lag,currentMeeting:report.currentMeeting,additionalQueries:report.additionalQueries}));
