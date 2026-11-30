import test from 'node:test';import assert from 'node:assert/strict';
import {ShortSpeech} from '../feishu-client/short-speech.mjs';
test('cancelling one cue does not wait for a slow cache fill or poison later reuse',async()=>{
 let finish;const speech={synthesize:async({},{onAudio})=>{await new Promise(r=>finish=r);onAudio(Buffer.alloc(3200));}};
 const cache=new ShortSpeech(speech,['听到了。']),c=new AbortController();const first=cache.prepare('听到了。',c.signal);c.abort();await assert.rejects(first);
 finish();const next=await cache.prepare('听到了。');let bytes=0;for await(const b of next.audio())bytes+=b.length;assert.equal(bytes,3200);
});
