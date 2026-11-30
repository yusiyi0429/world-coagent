import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {NaturalReceipts} from '../feishu-client/receipts.mjs';
import {answerBoard,MeetingBoard} from '../feishu-client/board.mjs';

test('fast answers skip the receipt; a slow retrieval gets context-specific speech without repeating last phrase',async()=>{
  const played=[];const receipts=new NaturalReceipts({waitMs:5,player:async p=>{played.push(p.text);return {kind:'receiver_ack'};}});
  const signal=new AbortController().signal;
  const fast=receipts.play({answerId:'fast',question:'你好',signal});receipts.ready('fast');await fast;assert.deepEqual(played,[]);
  receipts.ready('immediate');await receipts.play({answerId:'immediate',question:'你好',signal});assert.deepEqual(played,[]);
  for(const id of ['slow1','slow2']){receipts.stage(id,'retrieving');await receipts.play({answerId:id,question:'公司目标是什么',signal});}
  assert.equal(played.length,2);assert.notEqual(played[0],played[1]);assert.ok(played.every(p=>!p.includes('我想一想')));
});
test('stop cancels a deferred receipt before it can start speech',async()=>{
  let played=0;const receipts=new NaturalReceipts({waitMs:50,player:async()=>{played++;}}),abort=new AbortController();
  const pending=receipts.play({answerId:'stopped',question:'比较一下',signal:abort.signal});const failed=assert.rejects(pending);abort.abort();await failed;await delay(1);assert.equal(played,0);
});
test('display drops unsupported generated claims, retaining only verbatim answer spans',()=>{
  const board=answerBoard({text:'周四只做只读演示。接口周五交付。',board:{title:'全员确认了预算',points:[{label:'安排',text:'周四只做只读演示。'},{label:'预算',text:'预算已经全部批准。'}]}});
  assert.equal(board.title,'我的判断');assert.deepEqual(board.points,[{label:'01',text:'周四只做只读演示。'}]);
  assert.equal(answerBoard({text:'周五交付。'}).points[0].text,'周五交付。');
});
test('only validated answer events enter the video board; stop/reset and paused company access clear it',()=>{
  const board=new MeetingBoard();board.event({type:'answer.started',payload:{question:'周几交付'}});assert.equal(board.value.points.length,0);
  board.event({type:'answer.generated',payload:{text:'接口周五交付。'}});assert.equal(board.value.phase,'preparing');assert.equal(board.value.points.length,1);
  assert.equal(board.snapshot({clearAnswer:true}).points.length,0);
  board.event({type:'answer.stopped',payload:{}});assert.equal(board.value.points.length,0);board.event({type:'context.reset',payload:{}});assert.equal(board.value.question,'');
});
