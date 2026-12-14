# GPT Realtime Translate 串流字幕

## 2026-11-13 原始碼基線

- main：`c423c6a32b376e91ec2865fd7c68c86ebd3e6155`，alpha5 / code 12。
- fix/battery-monitor：`b2a8d5595acc08060790ea3e419e259f6dd3953c`，battery1 / code 13；不在 main 祖先鏈。
- 根目錄沒有 AGENTS.md，但 alpha5 ZIP 內有；本分支將同份指引放到根目錄，方便後續查閱。
- `.github/workflows/main.yml` 才是遠端建置 workflow。ZIP 裡另有 workflow，不應誤當實際執行入口。
- 分卷合併 SHA256：`df40c2a3b1f06c902168f996a10c900efb017c0bcc4bc8f35f4bdce69c1490d1`。
- alpha5 原 Manifest 沒有 INTERNET。原後端有 `/v1/process`、`/v1/retranslate` 的 ASR→文字翻譯雛形，Android 沒接上。
- YAMNet 不再限制 Top5 分類回傳（畫面仍顯示 Top5）；Fusion 保留加權證據，AMBIGUOUS 放行。
- VadSegmenter `ByteArrayOutputStream` 無上限；持續 SPEAKING 時約每分鐘增加 1.92 MB 原始資料，另有配置容量／複製開銷。
- 翻譯模式完全不建立 VadSegmenter/YAMNet/診斷 WAV 緩衝。離線診斷以 5 分鐘樣本量安全停止，未完成片段捨棄；沒有改核心 VAD、MusicGuard 或 Fusion，也沒有增加翻譯句尾硬切。
- 本分支保留 battery1 的畫面可見時廣播接收；仍未真機驗證。沒有把歷史 Actions 成功當作本次測試證據。

## 2026-12-14 官方協定與實作

- [模型與價格](https://developers.openai.com/api/docs/models/gpt-realtime-translate)列出 `gpt-realtime-translate`，按音訊時長每分鐘 US$0.034。持續送入 10 分鐘約 US$0.34，一小時約 US$2.04，預算包含 BGM 和靜音。忽略合成語音沒有文件承諾的折扣。帳號額度與存取權待驗證。
- [串流指南](https://developers.openai.com/api/docs/guides/realtime-translation)使用 `wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate`。專用翻譯工作階段持續消費音訊，可在說話途中輸出。沒有固定首字期限或句尾保證。
- [用戶端事件](https://developers.openai.com/api/reference/resources/realtime/translation-client-events)定義 `session.update`、`session.input_audio_buffer.append` 和 `session.close`。48 kHz 擷取經現有轉接器轉為 24 kHz PCM16LE 單聲道，每 200 ms 傳送 9600 bytes。無 VAD、手動 commit、response.create 或固定句長。停用來源轉錄與降噪。
- [伺服器事件](https://developers.openai.com/api/reference/resources/realtime/translation-server-events)中，`session.updated` 確認目標語言 `zh` 才開放上傳。文件未保證台灣繁體輸出，實際接受此代碼仍需以帳號測試。後端只讀 `session.output_transcript.delta`，不播放或轉傳合成語音。OpenCC 在後端轉為台灣繁體字形，無第二次模型呼叫。專名、雙關與口吻仍需實測。

## 字幕、斷線與停止

- 模型片段只能追加，不能期待模型回頭修正誤譯。每次重轉目前一行，遇句末標點、28 個字元或 1.5 秒沒有新字便固定顯示。這些規則只控制排版，音訊持續傳送。畫面最多顯示前一行及當前行，6 秒後清除。
- 優先依 `elapsed_ms` 過濾落後音訊超過 6 秒的片段。多筆事件可共用時間，不以此去重。缺少時僅能以已送長度估算傳輸落後，無法檢出模型內部延遲。
- 每個後端程序預設一位使用者。上傳限制為即時速率、最多一秒突發量。兩端設有 WebSocket 排隊上限。後端建立連線或等音訊超過 10 秒會中止，持續傳送的靜音仍算音訊。長時間沒有字幕不會單獨觸發重連。
- 按 `expires_at` 提前 15 秒收尾，未提供時採用 50 分鐘保守輪替。Android 中斷後以 1、2、4、8、16 秒重試，連續穩定 30 秒後重設次數。額度不足、驗證或語言設定失敗會停止擷取。輪替時會中斷上下文，收尾及重連期間可能漏字，沒有排隊補翻。
- Android 停止時立即停傳並清空畫面，未滿 200 ms 的本機尾包會捨棄。後端等待已送音訊收尾最多 5 秒。重播工具則送出短尾包並記錄最後譯文。

## 驗收

建置、音訊轉接器及模擬 WebSocket 測試無法證明實際翻譯效果。使用[重播工具](../source-overrides/backend/README.md)傳入未經篩選的原始素材，分別測純 BGM、雜談、BGM 加人聲、遊戲、長句與多人重疊。核對人名、語尾否定、漏譯、無人聲誤字幕及文字可讀性。人工標記原音語意足夠判斷的時間，對照首次出現正確完整譯意的時間，報告中位數、P95 和超過 6 秒比例，另列漏譯。目標 4 秒左右、盡量在 6 秒內。真機另外驗證分割畫面、停止、斷網重連、電池回報與費用。
