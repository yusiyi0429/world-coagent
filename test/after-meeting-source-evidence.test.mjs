import test from 'node:test';
import assert from 'node:assert/strict';
import {createFeishuSourceAdapter} from '../after-meeting/feishu-source-adapter.mjs';

const meeting={id:'1234567890123456',note_id:'synthetic-note',status:3,topic:'真实工作进展',start_time:'1793491200',end_time:'1793494800',participants:[{id:'ou_synthetic_1',first_join_time:'1793491200',in_meeting_duration:60,is_external:false}]};
const note={note_id:'synthetic-note',note_display_type:'normal',verbatim_doc_token:'doc-one'};
const document={document_id:'doc-one',revision_id:'v1',content:'<cite user-id="ou_synthetic_1" user-name="Synthetic participant"></cite> 00:00:03\n接口联调任务已经通过联调。',reference_map:{}};
const cli=async args=>({ok:true,identity:'user',data:args[0]==='note'?{note}:{document}});

test('the default real source adapter does not invent a recording clock or business scope',async()=>{
  const result=await createFeishuSourceAdapter({cli}).artifacts(meeting);
  assert.equal(result.source.turns[0].at,null);assert.equal(result.source.turns[0].scope,'unknown');
  assert.equal(result.source.turns[0].speakerVerified,true);
});

test('maintainer evidence is bound to exact meeting and source id/version/hash before the original parser uses it',async()=>{
  const plain=await createFeishuSourceAdapter({cli}).artifacts(meeting),id=plain.source.turns[0].id;
  let requested;
  const result=await createFeishuSourceAdapter({cli,sourceEvidence:async current=>{
    requested=current;return{...current,reference:'recording-proof:synthetic-recording-zero',anchor:{verified:true,kind:'recording_zero',at:'2026-11-01T00:00:00Z'},classifications:{[id]:{verified:true,sourceVersion:'v1',scope:'production'}},readyAtVerified:true,readyAt:'2026-11-01T02:00:00Z'};
  }}).artifacts(meeting);
  assert.equal(requested.meetingId,meeting.id);assert.equal(requested.sourceId,document.document_id);assert.equal(requested.sourceVersion,'v1');assert.equal(requested.sourceHash,plain.source.hash);
  assert.equal(result.source.turns[0].id,id);assert.equal(result.source.turns[0].at,'2026-11-01T00:00:03.000Z');
  assert.equal(result.source.turns[0].scope,'production');assert.equal(result.source.readyAt,'2026-11-01T02:00:00Z');
  assert.equal(result.source.provenance.statementEvidenceReference,'recording-proof:synthetic-recording-zero');
});

test('stale or credential-bearing evidence leaves the source unknown without breaking the minutes read path',async()=>{
  const plain=await createFeishuSourceAdapter({cli}).artifacts(meeting),id=plain.source.turns[0].id;
  for(const change of [{sourceVersion:'old-version'},{sourceHash:'different-body'},{meetingId:'9999999999999999'},{reference:'https://example.invalid/proof?access_token=must-not-enter-the-source'}]){
    const result=await createFeishuSourceAdapter({cli,sourceEvidence:async current=>({...current,reference:'recording-proof:synthetic',anchor:{verified:true,kind:'recording_zero',at:'2026-11-01T00:00:00Z'},classifications:{[id]:{verified:true,sourceVersion:'v1',scope:'production'}},...change})}).artifacts(meeting);
    assert.equal(result.status,'ready');assert.equal(result.source.turns[0].at,null);assert.equal(result.source.turns[0].scope,'unknown');
    assert.equal(result.audit.sourceEvidenceStatus,'binding_mismatch');assert.equal(result.source.provenance.statementEvidenceReference,null);
  }
});

test('an unavailable evidence configuration leaves normal minutes readable instead of failing the whole source adapter',async()=>{
  const result=await createFeishuSourceAdapter({cli,sourceEvidence:async()=>{throw Error('Synthetic metadata unavailable');}}).artifacts(meeting);
  assert.equal(result.status,'ready');assert.equal(result.audit.sourceEvidenceStatus,'unavailable');
  assert.equal(result.source.turns[0].at,null);assert.equal(result.source.turns[0].scope,'unknown');
});
