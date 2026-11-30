import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserPlayer } from '../apps/local/browser-player.mjs';

test('heard samples advance only with matching browser progress and never exceed submitted audio', async () => {
  const messages = [];
  const player = new BrowserPlayer({ mode: 'live', broadcast: (message) => messages.push(message) });
  await player.write(Buffer.alloc(200));
  const id = messages[0].id;
  assert.equal(player.playedSamples(), 0);
  player.progress('old-utterance', 50);
  assert.equal(player.playedSamples(), 0);
  player.progress(id, 40);
  assert.equal(player.playedSamples(), 40);
  player.progress(id, 20);
  assert.equal(player.playedSamples(), 40);
  player.progress(id, 9999);
  assert.equal(player.playedSamples(), 100);
  assert.equal(await player.abort(), 100);
});

test('cancelled playback returns acknowledged samples and rejects a pending completion', async () => {
  const messages = [];
  const player = new BrowserPlayer({ mode: 'live', broadcast: (message) => messages.push(message) });
  await player.write(Buffer.alloc(200));
  player.progress(messages[0].id, 30);
  const ended = player.end();
  const rejected = assert.rejects(ended, (error) => error.name === 'AbortError');
  assert.equal(await player.abort(), 30);
  await rejected;
  assert.equal(player.playedSamples(), 0);
});
