import WebSocket from 'ws';
import * as OpenCC from 'opencc-js';

const traditional = OpenCC.Converter({from: 'cn', to: 'tw'});
const endpoint = 'wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate';

// One translation session per connection. Only the current display line is mutable.
export function bridge(client, {apiKey, upstreamUrl = endpoint, agent, now = Date.now, tickMs = 100}) {
  const upstream = new WebSocket(upstreamUrl, {
    agent, headers: {Authorization: `Bearer ${apiKey}`}, handshakeTimeout: 10000,
    maxPayload: 1024 * 1024, perMessageDeflate: false
  });
  const started = now();
  let state = 'creating', lastAudio = started, rotateAt = started + 50 * 60_000;
  let bytes = 0, credit = 48000, drainDeadline, reason;
  let line = '', length = 0, id = 1, lastDelta, alignment, receivedAudioMs;
  let lastPing = started, waitingForPong = false;

  function finish(code, retryable = true) {
    if (state === 'ended') return;
    state = 'ended';
    clearInterval(timer);
    if (client.readyState === WebSocket.OPEN) {
      if (client.bufferedAmount <= 65536) {
        client.send(JSON.stringify({type: 'usage', sentAudioMs: Math.round(bytes / 48)}));
        client.send(JSON.stringify({type: 'status', state: code, retryable}));
      }
      client.close(code === 'stopped' ? 1000 : retryable ? 1012 : 1008, code);
      const deadline = setTimeout(() => client.terminate(), 1000);
      deadline.unref();
      client.once('close', () => clearTimeout(deadline));
    }
    if (code === 'stopped' || code === 'rotate_session') upstream.close();
    else upstream.terminate();
  }
  function sendClient(event) {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > 65536) return finish('slow_client');
    client.send(JSON.stringify(event));
  }
  function sendUp(event) {
    if (upstream.readyState !== WebSocket.OPEN) return finish('provider_disconnected');
    if (upstream.bufferedAmount > 96000) return finish('upstream_backpressure');
    upstream.send(JSON.stringify(event));
  }
  function drain(why) {
    state = 'draining';
    drainDeadline = now() + 5000;
    reason = why;
    sendUp({type: 'session.close'});
  }
  function publish(final) {
    if (line.trim()) sendClient({type: 'caption', id, text: traditional(line.trim()), final,
      elapsedMs: alignment, receivedAudioMs});
    if (final) { id++; line = ''; length = 0; }
  }
  function append(event) {
    if (typeof event.delta !== 'string' || event.delta.length > 4096) return finish('invalid_transcript');
    if (!event.delta) return;
    const elapsed = event.elapsed_ms;
    alignment = Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : null;
    receivedAudioMs = Math.round(bytes / 48);
    if (alignment !== null && receivedAudioMs - alignment > 6000) {
      // Do not reintroduce discarded text when a newer delta arrives.
      line = ''; length = 0; id++;
      return;
    }
    lastDelta = now();
    for (const char of event.delta) {
      if (!line && !char.trim()) continue;
      line += char;
      if (++length >= 28 || /[。！？!?\n]/u.test(char)) publish(true);
      if (state === 'ended') return;
    }
    if (line) publish(false);
  }

  const timer = setInterval(() => {
    const time = now();
    if (state === 'draining') {
      if (time >= drainDeadline) finish('drain_timeout');
      return;
    }
    if (state !== 'live') {
      if (time - started >= 10000) finish('setup_timeout');
      return;
    }
    if (time - lastAudio >= 10000) return finish('capture_idle');
    if (time >= rotateAt) return drain('rotate_session');
    if (time - lastPing >= 10000) {
      if (waitingForPong || upstream.readyState !== WebSocket.OPEN) return finish('provider_timeout');
      waitingForPong = true; lastPing = time; upstream.ping();
    }
    if (line && time - lastDelta >= 1500) publish(true);
  }, tickMs);
  timer.unref();

  upstream.on('pong', () => { waitingForPong = false; });
  upstream.on('message', raw => {
    if (state === 'ended') return;
    let e;
    try { e = JSON.parse(raw.toString()); } catch { return finish('invalid_upstream_event'); }
    if (!e?.type) return finish('invalid_upstream_event');
    if (e.type === 'error') {
      const error = e.error;
      if (error?.code === 'insufficient_quota') return finish('quota_exhausted', false);
      if (error?.code === 'rate_limit_exceeded') return finish('rate_limited');
      if (error?.type === 'server_error') return finish('provider_error');
      return finish('provider_rejected', false);
    }
    if (e.type === 'session.created' || e.type === 'session.updated') {
      const expiry = e.session?.expires_at;
      if (Number.isSafeInteger(expiry)) rotateAt = expiry * 1000 - 15000;
      if (e.type === 'session.created' && state === 'creating') {
        state = 'configuring';
        sendUp({type: 'session.update', session: {audio: {
          input: {transcription: null, noise_reduction: null}, output: {language: 'zh'}
        }}});
      } else if (e.type === 'session.updated' && state === 'configuring') {
        if (e.session?.audio?.output?.language !== 'zh') return finish('target_unconfirmed', false);
        if (rotateAt <= now()) return finish('session_expiring');
        state = 'live'; lastAudio = now();
        sendClient({type: 'ready'});
      }
    } else if (e.type === 'session.closed') {
      if (state !== 'draining') return finish('provider_disconnected');
      if (line) publish(true);
      finish(reason, reason === 'rotate_session');
    } else if (e.type === 'session.output_transcript.delta' && (state === 'live' || state === 'draining')) {
      append(e);
    }
    // Ignore synthesized speech and source-language transcript events.
  });
  upstream.on('unexpected-response', (request, response) => {
    const status = response.statusCode;
    response.resume();
    if (status === 429) finish('rate_limited');
    else if (status >= 400 && status < 500) finish('provider_rejected', false);
    else finish('provider_error');
  });
  upstream.on('error', () => finish('provider_error'));
  upstream.on('close', () => finish('provider_disconnected'));

  client.on('message', (data, binary) => {
    if (state === 'ended') return;
    if (!binary) {
      let cmd;
      try { cmd = JSON.parse(data.toString()); } catch { return finish('invalid_command', false); }
      if (cmd?.type !== 'stop') return finish('invalid_command', false);
      if (state === 'live') return drain('stopped');
      if (state === 'draining') { reason = 'stopped'; return; }
      return finish('cancelled', false);
    }
    if (state === 'draining') return;
    if (state !== 'live' || !data.length || data.length % 2 || data.length > 9600)
      return finish('invalid_audio', false);
    const time = now();
    credit = Math.min(48000, credit + (time - lastAudio) * 48) - data.length;
    if (credit < 0) return finish('audio_rate_exceeded');
    lastAudio = time;
    bytes += data.length;
    sendUp({type: 'session.input_audio_buffer.append', audio: data.toString('base64')});
  });
  client.on('error', () => finish('client_error'));
  client.on('close', () => finish('client_disconnected'));
  return {close: () => finish('shutdown')};
}
