import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import WebSocket, {WebSocketServer} from 'ws';
import {createRelayServer} from '../src/server.mjs';

const token = 'test-only-token-with-at-least-32-characters';
const next = (ws, predicate) => new Promise((resolve, reject) => {
  const timeout = setTimeout(() => {ws.off('message', listener); reject(new Error('event timeout'));}, 2000);
  function listener(raw) {
    const e = JSON.parse(raw.toString());
    if (predicate(e)) {clearTimeout(timeout); ws.off('message', listener); resolve(e);}
  }
  ws.on('message', listener);
});
async function fixture(t, {target = "zh", expires_at, ...opts} = {}) {
  let clock = 100000;
  const mock = new WebSocketServer({port: 0, host: '127.0.0.1'});
  await once(mock, 'listening');
  const relay = createRelayServer({apiKey: 'fake-test-key', appToken: token,
    upstreamUrl: `ws://127.0.0.1:${mock.address().port}`, now: () => clock, tickMs: 5, ...opts});
  relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening');
  const connected = once(mock, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${relay.server.address().port}/v1/live`, {headers: {Authorization: `Bearer ${token}`}});
  client.on('error', () => {});
  const [[provider]] = await Promise.all([connected, once(client, 'open')]);
  provider.on('error', () => {});
  const events = []; provider.on('message', raw => events.push(JSON.parse(raw.toString())));
  t.after(async () => {client.terminate(); provider.terminate(); await relay.close(); await new Promise(r => mock.close(r));});
  const config = next(provider, e => e.type === 'session.update');
  provider.send(JSON.stringify({type: 'session.created'}));
  const setup = await config;
  const ready = next(client, e => e.type === 'ready' || e.type === 'status');
  provider.send(JSON.stringify({type: 'session.updated', session: {audio: {output: {language: target}}, expires_at}}));
  const result = await ready;
  async function frames(count) {
    for (let i = 0; i < count; i++) {
      clock += 200;
      const received = next(provider, e => e.type === 'session.input_audio_buffer.append');
      client.send(Buffer.alloc(9600)); await received;
    }
  }
  return {client, provider, setup, events, frames, result, advance: ms => {clock += ms;}};
}

test('limits burst rate', async t => {
  const f = await fixture(t);
  const status = next(f.client, e => e.type === 'status');
  for (let i = 0; i < 8; i++) f.client.send(Buffer.alloc(9600));
  assert.equal((await status).state, 'audio_rate_exceeded');
});

test('missing credentials fail closed and invalid tokens cannot open upstream', async t => {
  for (const [config, expected] of [[{},503], [{apiKey:'fake', appToken:token},401]]) {
    const relay = createRelayServer(config);
    relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening');
    const client = new WebSocket(`ws://127.0.0.1:${relay.server.address().port}/v1/live`);
    client.on('error', () => {});
    const [, response] = await once(client, 'unexpected-response');
    assert.equal(response.statusCode, expected); response.resume(); client.terminate(); await relay.close();
  }
});

function delta(f, text, elapsed_ms) {
  f.provider.send(JSON.stringify({type:'session.output_transcript.delta', delta:text, elapsed_ms}));
}
const caption = ws => next(ws, e => e.type === 'caption');
const status = ws => next(ws, e => e.type === 'status');
const closing = ws => next(ws, e => e.type === 'session.close');

test('continuous translation, unmodified PCM and silence without manual turns', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.setup.session, {audio: {input: {transcription:null, noise_reduction:null}, output:{language:'zh'}}});
  const audio = Buffer.alloc(9600, 137);
  const sent = next(f.provider, e => e.type === 'session.input_audio_buffer.append');
  f.client.send(audio);
  assert.deepEqual(Buffer.from((await sent).audio,'base64'), audio);
  const first = caption(f.client);
  delta(f, '开始', 200);
  assert.deepEqual(await first, {type:'caption', id:1, text:'開始', final:false, elapsedMs:200, receivedAudioMs:200});
  await f.frames(45);
  assert.equal(f.events.length, 47);
  assert.ok(f.events.slice(2).every(e => e.type === 'session.input_audio_buffer.append' && e.audio === Buffer.alloc(9600).toString('base64')));
});

test('only translated text appears, repeated frame times append without spaces and freeze at punctuation', async t => {
  const f = await fixture(t);
  await f.frames(2);
  const seen = [];
  f.client.on('message', raw => seen.push(JSON.parse(raw)));
  f.provider.send(JSON.stringify({type:'session.output_audio.delta',delta:'ignored'}));
  f.provider.send(JSON.stringify({type:'session.input_transcript.delta',delta:'ignored'}));
  const done = next(f.client, e => e.id === 2);
  delta(f, '这个', 400);
  delta(f, '游戏。继续', 400);
  await done;
  assert.deepEqual(seen.map(e=>[e.id,e.text,e.final]), [[1,'這個',false],[1,'這個遊戲。',true],[2,'繼續',false]]);
});

test('late fragments do not reappear, optional alignment falls back to audio received', async t => {
  const f = await fixture(t);
  await f.frames(35);
  const fresh = caption(f.client);
  delta(f, '舊字', 200);
  delta(f, '新字');
  const event = await fresh;
  assert.equal(event.text, '新字');
  assert.equal(event.elapsedMs, null);
  assert.equal(event.receivedAudioMs, 7000);
});

test('display breaks on length and inactivity without ending the translation stream', async t => {
  const f = await fixture(t);
  await f.frames(2);
  const line = caption(f.client), part = next(f.client, e => e.id === 2);
  delta(f, '文'.repeat(29));
  assert.equal((await line).text.length, 28);
  assert.equal((await part).final, false);
  const frozen = caption(f.client);
  f.advance(1600);
  assert.equal((await frozen).final, true);
  await f.frames(1);
  assert.equal(f.events.filter(e=>e.type==='session.close').length, 0);
});

test('short tail drains once, last text is delivered and duration uses actual bytes', async t => {
  const f = await fixture(t);
  const sent = next(f.provider, e=>e.audio);
  f.client.send(Buffer.alloc(2400));
  assert.equal(Buffer.from((await sent).audio,'base64').length, 2400);
  const end = closing(f.provider);
  f.client.send('{"type":"stop"}');
  await end;
  const final = next(f.client, e=>e.final), usage = next(f.client,e=>e.type==='usage'), closed = status(f.client);
  delta(f, '谢谢');
  f.provider.send('{"type":"session.closed"}');
  assert.equal((await final).text, '謝謝');
  assert.equal((await usage).sentAudioMs, 50);
  assert.equal((await closed).state, 'stopped');
  assert.equal(f.events.filter(e=>e.type==='session.close').length, 1);
});

test('bounded drain and capture idle timeout', async t => {
  const f = await fixture(t);
  const end = closing(f.provider);
  f.client.send('{"type":"stop"}');
  await end;
  const timeout = status(f.client);
  f.advance(5001);
  assert.equal((await timeout).state, 'drain_timeout');
  const idle = await fixture(t);
  const expired = status(idle.client);
  idle.advance(10001);
  assert.equal((await expired).state, 'capture_idle');
});

test('uses actual expiry to drain and request a fresh session', async t => {
  const f = await fixture(t, {expires_at:117});
  const end = closing(f.provider);
  f.advance(2001);
  await end;
  const rotated = status(f.client);
  f.provider.send('{"type":"session.closed"}');
  assert.deepEqual(await rotated, {type:'status', state:'rotate_session', retryable:true});
});

test('refuses an unconfirmed target before audio upload', async t => {
  const f = await fixture(t, {target:'es'});
  assert.deepEqual(f.result, {type:'status',state:'target_unconfirmed',retryable:false});
});

test('sanitizes quota errors and avoids retrying', async t => {
  const f = await fixture(t);
  const error = status(f.client);
  f.provider.send(JSON.stringify({type:'error',error:{code:'insufficient_quota', message:'private details'}}));
  assert.deepEqual(await error, {type:'status',state:'quota_exhausted',retryable:false});
});

test('invalid PCM rejected before reaching provider', async t => {
  const f = await fixture(t);
  const error = status(f.client);
  f.client.send(Buffer.alloc(101));
  assert.equal((await error).state, 'invalid_audio');
  assert.equal(f.events.length, 1);
});
