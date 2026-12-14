// Replay unfiltered raw PCM16/24kHz/mono in real time. NDJSON output stays local.
import {open} from 'node:fs/promises';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {HttpsProxyAgent} from 'https-proxy-agent';
const [path] = process.argv.slice(2);
const endpoint = process.env.KOTOBA_RELAY_URL;
const token = process.env.KOTOBA_APP_TOKEN;
if (!path || !endpoint?.startsWith('wss://') || !token || token.startsWith('sk-')) {
  console.error('Usage: KOTOBA_RELAY_URL=wss://host/v1/live KOTOBA_APP_TOKEN=<env secret> node tools/replay.mjs original.pcm');
  process.exit(1);
}
const file = await open(path, 'r');
if ((await file.stat()).size % 2) throw new Error('PCM16 requires an even byte count');
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const ws = new WebSocket(endpoint, {agent: proxy ? new HttpsProxyAgent(proxy) : undefined, headers: {Authorization: `Bearer ${token}`}, handshakeTimeout: 10000});
let ready = false, start, bytes = 0, stopped = false, sentAudioMs;
const setupDeadline = setTimeout(() => ws.terminate(), 20000);
let drainDeadline;
ws.on('error', () => console.error('relay_connection_failed'));
ws.on('message', raw => {
  const e = JSON.parse(raw.toString());
  if (e.type === 'ready') {ready = true; clearTimeout(setupDeadline); start = performance.now();}
  if (e.type === 'usage') sentAudioMs = e.sentAudioMs;
  if (e.type === 'status') stopped = e.state === 'stopped';
  if (e.type === 'caption' || e.type === 'usage' || e.type === 'status') {
    const receivedMs = ready ? Math.round(performance.now() - start) : null;
    // Frame alignment is optional and does not identify the end of a spoken phrase.
    console.log(JSON.stringify({...e, receivedMs,
      frameAgeMs: e.elapsedMs == null ? undefined : receivedMs - e.elapsedMs}));
  }
});
try {
  await once(ws, 'open');
  while (!ready && ws.readyState === WebSocket.OPEN) await delay(20);
  if (!ready) throw new Error('relay_not_ready');
  while (ws.readyState === WebSocket.OPEN) {
    const buffer = Buffer.alloc(9600);
    const {bytesRead} = await file.read(buffer, 0, buffer.length, null);
    if (!bytesRead) break;
    await delay(Math.max(0, start + (bytes + bytesRead) / 48 - performance.now()));
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 48000) throw new Error('replay_interrupted');
    ws.send(buffer.subarray(0, bytesRead));
    bytes += bytesRead;
  }
  if (!bytes || ws.readyState !== WebSocket.OPEN) throw new Error('replay_incomplete');
  const closed = once(ws, 'close');
  ws.send('{"type":"stop"}');
  drainDeadline = setTimeout(() => ws.terminate(), 7000);
  const [code] = await closed;
  if (code !== 1000 || !stopped || sentAudioMs !== Math.round(bytes / 48)) throw new Error('replay_incomplete');
} finally {
  clearTimeout(setupDeadline); clearTimeout(drainDeadline);
  await file.close(); ws.terminate();
}
