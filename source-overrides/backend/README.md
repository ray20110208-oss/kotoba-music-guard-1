# 即時音訊翻譯後端

Node 22+。主線只有 `/v1/live` WebSocket；舊 ASR `/v1/process`、文字 `/v1/retranslate` 已移除。

## 安全設定

將 `OPENAI_API_KEY` 放入部署平台的 secret/environment 設定。不要貼到聊天、寫入 APK、Gradle、Git 或 URL。
另產生至少 32 個 ASCII 可見字元且不以 `sk-` 開頭的隨機 `KOTOBA_APP_TOKEN`，用於這個單人原型的後端驗證；App 只輸入這個存取碼。
可以在受保護的本地終端產生，例如 `openssl rand -hex 32`，再存入部署平台 secrets。不要把實際值放進命令歷史。

```sh
npm ci
npm test
# 由部署平台注入 OPENAI_API_KEY 和 KOTOBA_APP_TOKEN 後：
npm start
```

固定使用 `gpt-realtime-translate`。可選 `PORT`（預設 8787）。
server 綁定 127.0.0.1。以具有效 TLS 憑證且支援 WebSocket 的反向代理公開，App 必須使用 `wss://host/v1/live`。
若環境設定 `HTTPS_PROXY`（或 `https_proxy`），provider WebSocket 與重播工具會使用該代理，沿用 Node 的 CA 信任設定。不要關閉 TLS 驗證。缺 key／存取碼時 upgrade 回 503；錯誤存取碼回 401；同時多連線回 429。
健康檢查 `GET /health` 只表示程序與設定存在，不表示 API 可用。
升級時請同步更新 App 和後端，alpha1 與 alpha2 協定不同。

例如 Caddy 在同一主機：

```caddy
translate.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

多租戶登入、使用者帳務與跨機擴展不在首版範圍。正式公開服務前需改成逐使用者短期授權；目前不要把存取碼分享給不受信任的人。

## 協定

- 客戶端帶 `Authorization: Bearer <KOTOBA_APP_TOKEN>`，等待 JSON `ready`。
- 二進位資料：PCM16 little-endian、mono、24000 Hz；200 ms = 9600 bytes。不要送 WAV header，不做 VAD 篩選。
- 每個 `caption` 包含 `id`、`text`（目前整行）、`final`（顯示定稿）、`elapsedMs`（可空）與 `receivedAudioMs`（收到譯文時已傳音訊長度）。同 id 覆蓋，重連清除。
- 傳 `{"type":"stop"}` 後等待收尾。後端發送 `session.close`，等待 `session.closed` 最多 5 秒。直接斷線會立即終止上游。
- 結束時的 `usage.sentAudioMs` 由 PCM 位元組推算，實際費用以 API 帳單為準。`status` 提供結束原因和 `retryable`。後端不存原始音訊、字幕或完整 API 錯誤。

## 使用未經 VAD 篩選的素材重播

請從完整原音訊／影片轉換，只做格式轉換，不裁出 VAD 片段：

```sh
ffmpeg -i original.mp4 -vn -ac 1 -ar 24000 -f s16le original.pcm
# 透過環境安全設定 KOTOBA_RELAY_URL 和 KOTOBA_APP_TOKEN
node tools/replay.mjs original.pcm > replay.ndjson
```

重播會實際上傳並產生 API 費用；目前尚未執行真實重播。
NDJSON 含字幕與 usage，請存於本地 `work/`，不要提交私人素材或結果。
`receivedMs` 從後端就緒時計算。`frameAgeMs` 為接收時間減去模型提供的音訊幀時間，需另外用人工對齊的日文語意單位衡量延遲。
重播依真實時間傳送到最後一個樣本，無額外靜音，並等待最後字幕與正常結束。輪替、逾時、未完成或時長不符會回傳失敗。請先用短片驗證，再做長時間實測。
