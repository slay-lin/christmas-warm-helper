# WebSocket Signaling Server

此服務只協調 WebRTC 連線，不提供照片上傳、下載或儲存功能。WebSocket 訊息只允許房間加入、SDP Offer/Answer、ICE Candidate、離開與連線狀態。二進位 WebSocket frame、照片欄位及超過訊息大小限制的內容會被拒絕。

## 本機啟動

```sh
npm install
cp .env.example .env
npm start
```

Windows PowerShell 可用 `Copy-Item .env.example .env` 複製範例。請在 `.env` 設定 `ALLOWED_ORIGINS`，本機 Vite 測試可包含 `http://localhost:5173`。

## 部署

部署到支援 Node.js、WebSocket Upgrade 及 TLS termination 的平台。平台需提供 HTTPS/WSS，並設定下列環境變數：

- `PORT`：由平台指定的 port。
- `ALLOWED_ORIGINS`：GitHub Pages origin，例如 `https://YOUR-ACCOUNT.github.io`，不要加 repo path。
- `ROOM_TTL_MS`：預設 86400000，最大 86400000。
- `MAX_ROOMS`：預設 1000。

部署完成後，前端 `public/js/config.js` 的 `SIGNALING_URL` 設為 `wss://YOUR-HOST/signal`。以 `/health` 測試服務存活。

## 隱私與限制

房間 Map 暫存 room ID、隨機 Token、到期時間及 WebSocket 連線參照，最長 24 小時。Offer/Answer/ICE 只即時轉送，不寫入磁碟或日誌。程式沒有照片 API、檔案寫入或資料庫。服務主機網路仍可能看到連線 IP、Origin、room/token 與暫時協商資料。Token 與 SDP 不會寫入應用程式日誌。

WebRTC 使用 STUN 協助直接連線，不設定 TURN。若兩台裝置所在網路不允許 P2P，下載會失敗，不會改用雲端照片儲存或 relay。Signaling Server 本身不轉送照片 DataChannel 內容。