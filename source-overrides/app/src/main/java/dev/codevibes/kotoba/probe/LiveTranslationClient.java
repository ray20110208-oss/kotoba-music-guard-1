package dev.codevibes.kotoba.probe;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import org.json.JSONObject;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import okio.ByteString;

/** Owns one bounded live connection; all reconnects discard old audio and captions. */
final class LiveTranslationClient {
    static volatile String status = "尚未連線", caption = "";
    static volatile long captionAt;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final OkHttpClient http = new OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS).readTimeout(0, TimeUnit.SECONDS)
            .pingInterval(10, TimeUnit.SECONDS).build();
    private final String endpoint, token;
    private final java.util.function.Consumer<String> onTerminal;
    private WebSocket socket;
    private boolean stopped, ready;
    private int generation, retries;
    private long audioBytes, readyAt;
    private SubtitleBuffer subtitles = new SubtitleBuffer();
    private LiveAudioAdapter adapter;
    LiveTranslationClient(String endpoint, String token, java.util.function.Consumer<String> onTerminal) {
        this.endpoint = endpoint; this.token = token; this.onTerminal = onTerminal;
    }
    synchronized void start() { connect(); }
    private synchronized void connect() {
        if (stopped) return;
        final int epoch = ++generation;
        ready = false; audioBytes = 0; subtitles = new SubtitleBuffer(); caption = "";
        status = "連線中（尚未上傳音訊）";
        Request request = new Request.Builder().url(endpoint).header("Authorization", "Bearer " + token).build();
        handler.postDelayed(() -> {
            synchronized (LiveTranslationClient.this) {
                if (!ready) retry(epoch, "等待翻譯服務逾時", true);
            }
        }, 20000);
        socket = http.newWebSocket(request, new WebSocketListener() {
            @Override public void onMessage(WebSocket ws, String text) {
                synchronized (LiveTranslationClient.this) {
                    if (stopped || epoch != generation) return;
                    try {
                        JSONObject e = new JSONObject(text);
                        String type = e.optString("type");
                        if (type.equals("ready")) {
                            adapter = new LiveAudioAdapter(); ready = true;
                            readyAt = SystemClock.elapsedRealtime();
                            status = "翻譯中：未篩選音訊正在上傳";
                        } else if (type.equals("caption")) {
                            long id = e.getLong("id");
                            long frameMs = e.optLong("elapsedMs", e.getLong("receivedAudioMs"));
                            String current = e.optString("text");
                            if (current.length() > 2048) { retry(epoch, "字幕超出上限", false); return; }
                            long now = SystemClock.elapsedRealtime();
                            String display = subtitles.accept(id, frameMs, audioBytes / 48,
                                    current, e.optBoolean("final"), now);
                            if (display != null) { caption = display; captionAt = now; }
                        } else if (type.equals("status")) {
                            String state = e.getString("state");
                            String message;
                            switch (state) {
                                case "rotate_session": message = "翻譯連線即將到期"; break;
                                case "quota_exhausted": message = "請檢查 API 額度"; break;
                                case "target_unconfirmed": message = "服務未確認中文翻譯"; break;
                                case "provider_rejected": message = "請檢查後端金鑰及翻譯模型權限"; break;
                                case "rate_limited": message = "翻譯服務流量受限"; break;
                                default: message = "翻譯中斷（" + state + "）";
                            }
                            retry(epoch, message, e.getBoolean("retryable"));
                        }
                    } catch (Exception ignored) { retry(epoch, "字幕通訊格式錯誤", false); }
                }
            }
            @Override public void onClosed(WebSocket ws, int code, String reason) {
                synchronized (LiveTranslationClient.this) {
                    retry(epoch, "連線中斷，音訊缺口不補送", true);
                }
            }
            @Override public void onClosing(WebSocket ws, int code, String reason) { ws.close(code, reason); }
            @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
                int code = response == null ? 0 : response.code();
                retry(epoch, code == 401 ? "後端驗證失敗" : code == 503 ? "後端尚未設定憑證" : "連線失敗",
                        code == 0 || code == 429 || (code >= 500 && code != 503));
            }
        });
    }
    synchronized void accept(short[] pcm48, int count) {
        if (stopped || !ready) return; // No offline/pre-connect replay queue.
        final int epoch = generation;
        adapter.accept(pcm48, count, pcm -> {
            if (!ready || epoch != generation) return;
            if (socket.queueSize() > 48000 || !socket.send(ByteString.of(pcm))) {
                retry(epoch, "網路過慢，已捨棄過期音訊", true); return;
            }
            audioBytes += pcm.length;
        });
    }
    private synchronized void retry(int epoch, String message, boolean recoverable) {
        if (stopped || epoch != generation) return;
        if (ready && SystemClock.elapsedRealtime() - readyAt >= 30000) retries = 0;
        ++generation; ready = false; caption = ""; subtitles = new SubtitleBuffer();
        if (socket != null) socket.cancel();
        handler.removeCallbacksAndMessages(null);
        if (!recoverable || retries >= 5) {
            status = message;
            handler.post(() -> onTerminal.accept(message));
            return;
        }
        int delay = Math.min(16000, 1000 << retries++);
        status = message + "；" + delay / 1000 + " 秒後重連";
        handler.postDelayed(this::connect, delay);
    }
    synchronized void stop() {
        if (stopped) return;
        boolean wasReady = ready;
        stopped = true; ++generation; ready = false;
        handler.removeCallbacksAndMessages(null);
        // Stop displaying immediately. Give the relay bounded time to close the session.
        if (socket != null) {
            if (wasReady && socket.send("{\"type\":\"stop\"}")) handler.postDelayed(socket::cancel, 6500);
            else socket.cancel();
        }
        caption = ""; status = "已停止翻譯";
        http.dispatcher().executorService().shutdown(); http.connectionPool().evictAll();
    }
}
