# 聖誕暖心補給站 iPad Web App

這個專案將拍照活動頁部署在 GitHub Pages，照片保存在活動 iPad 的 IndexedDB，並透過 WebRTC DataChannel 直接送到學生手機。Signaling Server 只交換房間、Token、SDP 與 ICE 連線資訊，不接收或轉發照片。

## 專案結構

```text
public/
  index.html                 iPad 活動頁
  download.html              手機下載頁
  manifest.webmanifest       加入主畫面的 Web App 設定
  css/download.css           手機下載頁樣式
  js/app.js                  攝影機、IndexedDB、WebRTC 與 QR Code
  js/config.js               WSS 網址與 STUN 設定
  js/download.js             手機 WebRTC 接收、預覽與 PNG 下載
signaling-server/
  server.js                  僅處理 WebSocket signaling
  package.json               signaling server 套件
  .env.example               環境變數範例
  README.md                  signaling 部署說明
.github/workflows/pages.yml  GitHub Pages 自動建置與部署
package.json                 Vite 與本機 QR Code 套件
vite.config.js               相對路徑建置設定
.gitignore                   忽略相依套件、建置輸出與本機環境檔
README.md                    完整安裝及活動說明
```

## 建置 GitHub Pages 前端

需要 Node.js 20 或更新版本。

```powershell
npm install
npm run build
```

建置結果輸出到 `dist/`。`vite.config.js` 使用 `base: "./"`，頁面連結與資源採相對路徑，可用於 GitHub Pages project site 子路徑。

### 在 Windows 本機操作

請勿直接雙擊 `public/index.html` 或 `dist/index.html`。這些頁面使用 JavaScript 模組，瀏覽器以 `file://` 開啟時會阻擋互動程式，攝影機也需要安全來源。先在專案資料夾執行一次 `npm install`，之後雙擊 `啟動聖誕暖心補給站.bat`，或在終端機執行 `npm run dev`，再以瀏覽器開啟 `http://localhost:5173/`。`localhost` 可提供攝影機所需的安全環境。

### 部署到 GitHub Pages

1. 將專案推送至 GitHub repository 的 `main` 分支。
2. 在 repository 的 **Settings → Pages → Build and deployment** 將來源設為 **GitHub Actions**。
3. `.github/workflows/pages.yml` 會安裝依賴、執行 Vite build，並發布 `dist/`。
4. 在 `public/js/config.js` 設定已部署的 signaling 端點，例如 `wss://your-signaling-host.example/signal`，再推送一次讓 Pages 重新建置。
5. 用 iPad Safari 開啟 GitHub Pages 提供的 HTTPS 網址。

相同 GitHub Pages 網域的不同 repository 使用不同子路徑，Vite 的相對路徑設定會將 `download.html` 留在相同 project site。QR Code 由前端 `qrcode` npm 套件產生，不呼叫 QR Code API。房間識別碼、Token 與期限放在 QR 網址的 fragment（`#`）中，瀏覽器不會把它們附在下載頁面的 HTTP 請求上。

GitHub Pages 僅提供前端靜態頁面。Signaling Server 必須部署到支援 WebSocket Upgrade 並提供 HTTPS/WSS 的服務。

## 部署 WebSocket Signaling Server

進入 `signaling-server/`，安裝並啟動：

```powershell
cd signaling-server
npm install
npm start
```

正式活動請將這個 Node.js 服務部署到支援 WebSocket 的主機，並由主機的 TLS termination 提供 `wss://`。將 `.env.example` 複製為部署環境變數，至少設定：

- `ALLOWED_ORIGINS` 設為 GitHub Pages 網域來源，例如 `https://YOUR-ACCOUNT.github.io`。Origin 不含 repository 子路徑。
- `PORT` 使用部署平台指定的連接埠。
- `ROOM_TTL_MS` 保持不超過 86400000 毫秒。

更新 `public/js/config.js` 的 `SIGNALING_URL` 為部署後的 WSS 網址，重新建置並部署 GitHub Pages。`.env` 不可提交到 GitHub。

Signal Server 只允許 `JOIN_ROOM`、`OFFER`、`ANSWER`、`ICE_CANDIDATE`、`LEAVE_ROOM` 與 `CONNECTION_STATUS` 訊息，拒絕二進位 WebSocket 訊息和多餘欄位。它會暫存房間 Token、連線 socket 與到期時間，並即時轉送 SDP/ICE，不保存照片、Blob、Base64 或 Data URL，也不記錄 Token 或完整 SDP。服務主機本身仍可能接觸連線 IP、Origin、房間識別碼及暫時性的連線資訊。

## iPad Safari 活動步驟

1. iPad 以 Safari 開啟 GitHub Pages 的 HTTPS 網址。
2. 第一次按「確認心情」時，Safari 會詢問攝影機權限，請選擇允許。前置鏡頭預設啟用，可切換前後鏡頭。
3. 保持 iPad 開啟並連接 Wi-Fi。支援 Wake Lock 的瀏覽器會嘗試保持螢幕喚醒。若不支援，請接上電源，並在 iPad 的自動鎖定設定中延長或關閉自動鎖定。
4. 拍照後結果頁會持續顯示 QR Code，直到活動人員按下「完成！返回首頁」。
5. 學生手機掃描 QR Code，開啟下載頁後以 WebRTC DataChannel 直接向 iPad 取得照片。

若先前拒絕攝影機權限，請在 Safari 網址列的頁面設定中將「攝影機」改為允許，再重新載入。要以獨立 Web App 開啟，可在 Safari 分享選單選擇「加入主畫面」。iPad 自動鎖定可在「設定」的「螢幕顯示與亮度」中延長或關閉。Safari 版本不同時，權限選單位置可能略有差異。

攝影機只會在學生按下確認心情後才請求權限。心情 1–2 分仍會顯示關懷提醒並進入拍照，依先前活動流程設計。幸運數字為 1–10 隨機值，小卡內容不顯示，只提示學生拿取對應號碼的小卡。

## 照片保存與傳輸隱私

- 照片以 JPEG Blob 保存於 iPad IndexedDB，欄位包含 `photoId`、`imageBlob`、`createdAt`、`expiresAt`、`roomId` 與隨機 Token。
- 照片到期時間為拍攝後 24 小時。頁面每分鐘清理一次，啟動及恢復前景時也會清理。每次手機請求時，iPad 都會重新檢查期限。過期後 IndexedDB 紀錄與 signaling room 會清除，手機顯示期限結束訊息。
- Safari 被暫停或關閉時，JavaScript 背景清理可能延遲。照片仍以 `expiresAt` 判定不可下載，頁面恢復執行後會清理。清理時間不保證在瀏覽器暫停期間準時發生。
- 伺服器重新啟動會清空 signaling room，舊 QR 可能在 24 小時前失效。iPad IndexedDB 照片仍需通過到期驗證。
- 照片只透過 DTLS 加密的 WebRTC DataChannel 點對點傳送，使用 24 KiB 二進位區塊及 `bufferedAmount` 背壓控制。前端沒有照片 HTTP upload endpoint。
- ICE 設定只有 STUN，沒有 TURN。STUN 服務可看到連線網路位址等 ICE 資訊，但不會收到照片。若網路環境不允許直接 P2P，頁面會顯示無法連線，不會退回 HTTP、雲端上傳或 TURN Relay。
- IndexedDB 是 iPad 的本機瀏覽器儲存。瀏覽器資料遭使用者清除或 iPad 儲存空間被系統回收時，照片可能提早消失。
- 照片下載頁將收到的圖片轉成 PNG，支援 Web Share API 時可用分享選單保存，其他瀏覽器提供一般下載。使用者成功保存到自己手機後，該檔案由使用者自行管理。
- 沒有 Service Worker，因此照片不會進入 Service Worker Cache。專案不使用 Local Storage、雲端照片儲存或資料庫。

## 測試模式

首頁展開「兩台設備測試模式」，選擇 iPad 本機的一張 JPEG、PNG 或 WebP 測試圖片，再按確認即可略過攝影機。照片仍會依相同方式保存在 IndexedDB、建立 QR Code，並經 WebRTC 傳送。測試圖片不會上傳至 Signaling Server。

建議驗證流程：

1. 部署 WSS Signaling Server 並設定 `ALLOWED_ORIGINS`。
2. 在 `public/js/config.js` 設定 WSS URL，重新建置及發布 Pages。
3. iPad Safari 開啟 HTTPS 活動頁，選一張測試圖片並完成活動。
4. 用 Android Chrome 或 iPhone Safari 掃描 QR Code，確認連線、傳輸進度、照片預覽及 PNG 下載。
5. 以不同手機依序掃描同一 QR，確認每部手機有獨立 WebRTC DataChannel。
6. 用測試環境縮短 `PHOTO_TTL_MS` 以驗證到期刪除與過期拒絕，再還原 24 小時設定。

## 網路限制

P2P 連線需要 iPad 與手機能透過 ICE 建立直接連線。校園 Wi-Fi 若啟用 AP Isolation、Client Isolation 或其他裝置隔離，或網路 NAT/防火牆不允許直接連線，照片傳輸可能失敗。請使用測試模式驗證兩台設備。不同網路環境無法保證 P2P 成功，系統不會使用 TURN 作為備援。

## 已知驗證限制

目前專案可執行語法檢查及 Vite 建置，但此工作環境沒有實體 iPad、iPhone 或 Android 設備。iPad Safari 攝影機權限、Wake Lock、實際跨網路 WebRTC、Safari/Chrome 相簿分享及 24 小時真實等待仍需依 README 以兩台實機測試。部署前也必須填入實際的 WSS Signaling URL。
