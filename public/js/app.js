import QRCode from "qrcode";
import { ICE_SERVERS, MAX_VIEWERS_PER_ROOM, SIGNALING_URL } from "./config.js";

const PHOTO_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const CHUNK_BYTES = 24 * 1024;
const BUFFER_HIGH_WATER = 512 * 1024;
const DATABASE_NAME = "christmas-warm-station";
const PHOTO_STORE = "photos";
const faces = ["😢", "😢", "😞", "😞", "😐", "😐", "😊", "😊", "🤩", "🤩"];
const moodNames = ["心情非常糟糕", "心情非常糟糕", "有點低落", "有點低落", "普通", "普通", "還不錯", "還不錯", "心情超好", "心情超好"];
// 對應實體小卡的文案保留在程式資料中，結果頁只顯示幸運號碼與拿卡提示。
const luckyCardMessages = {
  1: { theme: "聖誕放假模式 🎅", message: "今天的煩惱先放著，聖誕老人都要放假了，你還不趕快休息！" },
  2: { theme: "追劇人生 🍿", message: "人生沒有跳過鍵，遇到不想看的劇情就先深呼吸，下一集說不定有反轉！" },
  3: { theme: "網路連線 📶", message: "就算今天有點 Lag，也不代表你的人生跑不動。" },
  4: { theme: "人生不排名 🏃", message: "別人的人生開外掛，不代表你也要跟著爆肝。自己的進度自己掌握！" },
  5: { theme: "隱藏角色 🥷", message: "你可能不是全場最亮眼的角色，但你一定有自己的隱藏技能。" },
  6: { theme: "考試生存術 📚", message: "考試不一定每次都會，至少今天的幸運值幫你加滿了！" },
  7: { theme: "社交電量 🪫", message: "不用勉強自己當氣氛組，安靜充電也是一種超能力。" },
  8: { theme: "人生更新 🔄", message: "今天的你可能還有 Bug，但請相信自己會持續更新。" },
  9: { theme: "歐皇降臨 ✨", message: "金光一閃！恭喜你一發入魂，SSR 直接帶回家！今天的你根本是歐皇本人！" },
  10: { theme: "最終 BOSS 👑", message: "生活偶爾很像打魔王，但別忘了，你也是自己人生的主角！" }
};

const screens = {
  home: document.getElementById("homeScreen"),
  camera: document.getElementById("cameraScreen"),
  result: document.getElementById("resultScreen")
};
const slider = document.getElementById("moodSlider");
const video = document.getElementById("cameraVideo");
const placeholder = document.getElementById("cameraPlaceholder");
const cameraStatus = document.getElementById("cameraStatus");
const takePhotoButton = document.getElementById("takePhoto");
const retryCameraButton = document.getElementById("retryCamera");
const countdown = document.getElementById("countdown");
const resultPhoto = document.getElementById("resultPhoto");
const qrStatus = document.getElementById("qrStatus");
const retryQrButton = document.getElementById("retryQr");

let databasePromise;
let mediaStream = null;
let cameraFacingMode = "user";
let selectedMood = 5;
let selectedFrame = "pine";
let currentState = "home";
let currentPhotoRecord = null;
let currentPhotoUrl = null;
let testPhotoBlob = null;
let countdownTimer = null;
let takingPhoto = false;
let activityId = 0;
let wakeLock = null;
let signalSocket = null;
let signalConnectionPromise = null;
let signalReconnectTimer = null;
let pageIsClosing = false;
const roomSessions = new Map();

function randomHex(byteLength) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function randomLuckyNumber() {
  const values = new Uint8Array(1);
  let value;
  do {
    crypto.getRandomValues(values);
    value = values[0];
  } while (value >= 250);
  return (value % 10) + 1;
}

function openDatabase() {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(PHOTO_STORE)) {
        const store = database.createObjectStore(PHOTO_STORE, { keyPath: "photoId" });
        store.createIndex("byToken", "token", { unique: true });
        store.createIndex("byExpiresAt", "expiresAt", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("無法開啟 iPad 本機照片資料庫"));
    request.onblocked = () => reject(new Error("照片資料庫正在由另一個分頁使用，請關閉重複的活動分頁後再試。"));
  });
  return databasePromise;
}

async function photoStoreRequest(mode, action) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(PHOTO_STORE, mode);
    const store = transaction.objectStore(PHOTO_STORE);
    const request = action(store);
    let result;
    request.onsuccess = () => { result = request.result; };
    request.onerror = () => reject(request.error || new Error("無法讀取 iPad 本機照片資料庫"));
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error || new Error("照片資料庫交易失敗"));
    transaction.onabort = () => reject(transaction.error || new Error("照片資料庫交易中斷"));
  });
}

function savePhotoRecord(record) {
  return photoStoreRequest("readwrite", (store) => store.put(record));
}

function getPhotoByToken(token) {
  return photoStoreRequest("readonly", (store) => store.index("byToken").get(token));
}

function getAllPhotoRecords() {
  return photoStoreRequest("readonly", (store) => store.getAll());
}

function deletePhotoRecord(photoId) {
  return photoStoreRequest("readwrite", (store) => store.delete(photoId));
}

function showScreen(state) {
  currentState = state;
  Object.entries(screens).forEach(([name, element]) => {
    element.hidden = name !== state;
  });
}

function setCameraStatus(message, isError = false) {
  cameraStatus.textContent = message;
  cameraStatus.classList.toggle("error", isError);
}

function setQrStatus(message, isError = false) {
  qrStatus.textContent = message;
  qrStatus.classList.toggle("error", isError);
}

function updateMood() {
  const score = Number(slider.value);
  document.getElementById("moodNumber").textContent = String(score);
  document.getElementById("moodFace").textContent = faces[score - 1];
  slider.setAttribute("aria-valuetext", `${score} 分，${moodNames[score - 1]}`);
}

function selectFrame(frame) {
  selectedFrame = frame;
  document.querySelectorAll(".frame-option").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.frame === frame));
  });
  document.getElementById("cameraFrame").className = `camera-frame frame-${frame}`;
  document.querySelector(".photo-frame").className = `photo-frame frame-${frame}`;
}

function cameraErrorMessage(error) {
  if (error?.name === "NotAllowedError" || error?.name === "PermissionDeniedError") {
    return "無法使用攝影機。請在 Safari 網址列旁允許攝影機權限，再按「重新嘗試」。";
  }
  if (error?.name === "NotFoundError" || error?.name === "DevicesNotFoundError") {
    return "找不到可用的攝影機，請確認 iPad 攝影機可正常使用。";
  }
  if (error?.name === "NotReadableError" || error?.name === "TrackStartError") {
    return "攝影機目前無法啟動，請關閉其他正在使用攝影機的 App 後再試。";
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return "攝影機需要 HTTPS 網址，請從 GitHub Pages 的安全網址開啟活動頁。";
  }
  return "攝影機暫時無法使用，請檢查權限與 iPad 設備後重新嘗試。";
}

async function requestWakeLock() {
  if (!navigator.wakeLock || document.visibilityState !== "visible") return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => { wakeLock = null; }, { once: true });
  } catch {
    wakeLock = null;
  }
}

function releaseWakeLock() {
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

async function openCamera() {
  const requestId = ++activityId;
  stopCamera();
  retryCameraButton.hidden = true;
  placeholder.hidden = false;
  placeholder.innerHTML = '<span class="camera-icon">📸</span><p>正在準備 iPad 攝影機…</p>';
  setCameraStatus("正在請求攝影機權限，請在 Safari 提示中選擇允許。");

  if (!navigator.mediaDevices?.getUserMedia) {
    setCameraStatus(cameraErrorMessage(), true);
    placeholder.innerHTML = '<span class="camera-icon">🔒</span><p>請透過 HTTPS 開啟網頁</p>';
    retryCameraButton.hidden = false;
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: cameraFacingMode },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      }
    });
    if (requestId !== activityId || currentState !== "camera") {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    mediaStream = stream;
    video.srcObject = stream;
    video.hidden = false;
    video.style.transform = cameraFacingMode === "user" ? "scaleX(-1)" : "none";
    await video.play();
    placeholder.hidden = true;
    takePhotoButton.disabled = false;
    setCameraStatus("攝影機已準備好！大家靠近一點，準備拍下聖誕合照吧。🎄");
  } catch (error) {
    if (requestId !== activityId || currentState !== "camera") return;
    stopCamera();
    placeholder.hidden = false;
    placeholder.innerHTML = '<span class="camera-icon">📷</span><p>暫時無法連上 iPad 攝影機</p>';
    setCameraStatus(cameraErrorMessage(error), true);
    retryCameraButton.hidden = false;
  }
}

function stopCamera() {
  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }
  video.srcObject = null;
  video.hidden = true;
  takePhotoButton.disabled = true;
}

function drawSelectedFrame(context, width, height) {
  const drawBand = (offset, size, color) => {
    context.fillStyle = color;
    context.fillRect(offset, offset, width - offset * 2, size);
    context.fillRect(offset, height - offset - size, width - offset * 2, size);
    context.fillRect(offset, offset + size, size, height - offset * 2 - size * 2);
    context.fillRect(width - offset - size, offset + size, size, height - offset * 2 - size * 2);
  };

  if (selectedFrame === "candy") {
    drawBand(0, 12, "#fff8e8");
    drawBand(12, 12, "#d86d73");
    drawBand(24, 12, "#fff8e8");
  } else if (selectedFrame === "snow") {
    drawBand(0, 36, "#285a69");
    drawBand(10, 3, "#f0d27c");
  } else {
    drawBand(0, 36, "#194a38");
    drawBand(10, 3, "#edcc70");
  }

  context.save();
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.font = "34px sans-serif";
  const ornament = selectedFrame === "candy" ? "🍬" : selectedFrame === "snow" ? "❄" : "✦";
  context.fillStyle = selectedFrame === "snow" ? "#fff8e8" : "#f6da87";
  for (const [x, y] of [[24, 24], [width - 24, 24], [24, height - 24], [width - 24, height - 24]]) {
    context.fillText(ornament, x, y);
  }
  context.restore();
}

function capturePhoto() {
  if (takingPhoto || !mediaStream || currentState !== "camera") return;
  takingPhoto = true;
  takePhotoButton.disabled = true;
  retryCameraButton.hidden = true;
  setCameraStatus("準備好了嗎？微笑一下，倒數開始！");
  let remaining = 3;
  countdown.textContent = String(remaining);
  countdown.hidden = false;
  countdownTimer = window.setInterval(() => {
    remaining -= 1;
    if (remaining > 0) {
      countdown.textContent = String(remaining);
      countdown.classList.remove("countdown");
      void countdown.offsetWidth;
      countdown.classList.add("countdown");
      return;
    }

    window.clearInterval(countdownTimer);
    countdownTimer = null;
    countdown.hidden = true;
    try {
      if (!video.videoWidth || !video.videoHeight || !mediaStream) throw new Error("Camera frame unavailable");
      const canvas = document.createElement("canvas");
      canvas.width = 1200;
      canvas.height = 900;
      const sourceAspect = video.videoWidth / video.videoHeight;
      const targetAspect = canvas.width / canvas.height;
      let sx = 0;
      let sy = 0;
      let sw = video.videoWidth;
      let sh = video.videoHeight;
      if (sourceAspect > targetAspect) {
        sw = video.videoHeight * targetAspect;
        sx = (video.videoWidth - sw) / 2;
      } else {
        sh = video.videoWidth / targetAspect;
        sy = (video.videoHeight - sh) / 2;
      }
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas unavailable");
      if (cameraFacingMode === "user") {
        context.translate(canvas.width, 0);
        context.scale(-1, 1);
      }
      context.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      drawSelectedFrame(context, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (!blob || currentState !== "camera") {
          if (currentState === "camera") handlePhotoError("拍照時發生問題，請再試一次。");
          return;
        }
        stopCamera();
        takingPhoto = false;
        void finishPhoto(blob);
      }, "image/jpeg", 0.92);
    } catch {
      handlePhotoError("這次沒有成功拍下照片，請重新連接攝影機後再試一次。");
    }
  }, 1000);
}

function showCareNotices() {
  const shouldShow = selectedMood <= 2;
  document.getElementById("cameraCareNotice").hidden = !shouldShow;
  document.getElementById("resultCareNotice").hidden = !shouldShow;
}

async function registerPhotoRoom(record) {
  const session = roomSessions.get(record.roomId);
  if (!session) throw new Error("本機下載房間不存在。");
  const readyPromise = prepareRoomWaiter(session);
  const socket = await connectSignaling();
  sendHostJoin(session, socket);
  if (session.isReady) return;
  await readyPromise;
}

async function renderQrCode(record) {
  const url = buildDownloadUrl(record);
  const canvas = document.createElement("canvas");
  const qrCode = document.getElementById("qrCode");
  qrCode.replaceChildren(canvas);
  await QRCode.toCanvas(canvas, url, {
    width: 180,
    margin: 2,
    errorCorrectionLevel: "H",
    color: { dark: "#153d32", light: "#ffffff" }
  });
  const qrLink = document.getElementById("qrLink");
  qrLink.href = url;
  qrLink.hidden = false;
  const expiryText = new Date(record.expiresAt).toLocaleString("zh-TW", { dateStyle: "short", timeStyle: "short" });
  setQrStatus(`QR Code 已準備好。照片保存在 iPad 本機，下載期限至 ${expiryText}。`);
  retryQrButton.hidden = true;
}

function buildDownloadUrl(record) {
  const url = new URL("./download.html", window.location.href);
  const credentials = new URLSearchParams({
    room: record.roomId,
    token: record.token,
    expires: String(record.expiresAt)
  });
  url.hash = credentials.toString();
  return url.href;
}

function randomRoom() {
  return { roomId: randomHex(16), token: randomHex(24) };
}

function prepareRoomWaiter(session) {
  if (session.isReady) return Promise.resolve();
  if (session.readyPromise) return session.readyPromise;
  session.readyPromise = new Promise((resolve, reject) => {
    session.resolveReady = resolve;
    session.rejectReady = reject;
    session.readyTimeout = window.setTimeout(() => {
      session.joinedSocket = null;
      session.readyPromise = null;
      session.resolveReady = null;
      session.rejectReady = null;
      reject(new Error("Signaling room did not acknowledge in time."));
    }, 12_000);
  });
  session.readyPromise.catch(() => {});
  return session.readyPromise;
}

function sendHostJoin(session, socket) {
  if (socket.readyState !== WebSocket.OPEN || session.joinedSocket === socket) return;
  session.joinedSocket = socket;
  session.isReady = false;
  prepareRoomWaiter(session);
  socket.send(JSON.stringify({
    type: "JOIN_ROOM",
    roomId: session.record.roomId,
    token: session.record.token,
    role: "host",
    expiresAt: session.record.expiresAt
  }));
}

function signalUrlIsAllowed() {
  if (!SIGNALING_URL) return false;
  try {
    const url = new URL(SIGNALING_URL);
    return url.protocol === "wss:" || (url.protocol === "ws:" && ["localhost", "127.0.0.1"].includes(url.hostname));
  } catch {
    return false;
  }
}

function connectSignaling() {
  if (!SIGNALING_URL) return Promise.reject(new Error("請先在 public/js/config.js 設定 WSS Signaling Server 網址。"));
  if (!signalUrlIsAllowed()) return Promise.reject(new Error("正式活動必須使用 WSS 安全連線。"));
  if (signalSocket?.readyState === WebSocket.OPEN) return Promise.resolve(signalSocket);
  if (signalConnectionPromise) return signalConnectionPromise;

  signalConnectionPromise = new Promise((resolve, reject) => {
    const socket = new WebSocket(SIGNALING_URL);
    signalSocket = socket;
    let opened = false;
    const timer = window.setTimeout(() => {
      if (!opened) {
        socket.close();
        signalConnectionPromise = null;
        reject(new Error("無法連線至 Signaling Server，請確認 WSS 網址與網路。"));
      }
    }, 12_000);

    socket.addEventListener("open", () => {
      opened = true;
      window.clearTimeout(timer);
      signalConnectionPromise = null;
      for (const session of roomSessions.values()) sendHostJoin(session, socket);
      resolve(socket);
    }, { once: true });

    socket.addEventListener("message", (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      void handleSignalingMessage(message);
    });

    socket.addEventListener("error", () => {
      if (!opened) {
        window.clearTimeout(timer);
        signalConnectionPromise = null;
        reject(new Error("Signaling Server 連線失敗，請確認 WSS 設定。"));
      }
    });

    socket.addEventListener("close", () => {
      window.clearTimeout(timer);
      if (signalSocket === socket) signalSocket = null;
      signalConnectionPromise = null;
      for (const session of roomSessions.values()) {
        if (session.joinedSocket !== socket) continue;
        session.joinedSocket = null;
        session.isReady = false;
        session.peers.forEach(closePeer);
        session.peers.clear();
        if (session.rejectReady) session.rejectReady(new Error("Signaling Server 連線中斷。"));
        session.readyPromise = null;
        session.resolveReady = null;
        session.rejectReady = null;
        window.clearTimeout(session.readyTimeout);
      }
      if (!pageIsClosing && roomSessions.size && SIGNALING_URL) {
        window.clearTimeout(signalReconnectTimer);
        signalReconnectTimer = window.setTimeout(() => {
          void connectSignaling().catch(() => {});
        }, document.visibilityState === "visible" ? 2500 : 8000);
      }
    });
  });
  return signalConnectionPromise;
}

function sendSignal(message) {
  if (signalSocket?.readyState !== WebSocket.OPEN) return false;
  try {
    signalSocket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function createPeerConnection() {
  return new RTCPeerConnection({ iceServers: ICE_SERVERS, iceTransportPolicy: "all" });
}

function closePeer(peer) {
  if (!peer) return;
  try { peer.channel?.close(); } catch {}
  try { peer.pc?.close(); } catch {}
}

function closeRoomSession(roomId, notifySignal = true) {
  const session = roomSessions.get(roomId);
  if (!session) return;
  if (notifySignal) sendSignal({ type: "LEAVE_ROOM", roomId });
  session.peers.forEach(closePeer);
  session.peers.clear();
  roomSessions.delete(roomId);
}

async function createHostPeer(session, peerId) {
  closePeer(session.peers.get(peerId));
  const pc = createPeerConnection();
  const channel = pc.createDataChannel("photo-transfer", { ordered: true });
  const peer = { pc, channel, pendingCandidates: [], remoteDescriptionReady: false, transferStarted: false };
  session.peers.set(peerId, peer);
  channel.binaryType = "arraybuffer";
  channel.bufferedAmountLowThreshold = 128 * 1024;
  channel.addEventListener("open", () => showPeerStatus(`手機已直接連線，準備傳送照片…（${session.peers.size}/${MAX_VIEWERS_PER_ROOM}）`));
  channel.addEventListener("close", () => {
    if (session.peers.get(peerId) === peer) {
      session.peers.delete(peerId);
      try { peer.pc.close(); } catch {}
      showPeerStatus(`手機下載連線已結束，目前 ${session.peers.size} 部設備連線。`);
    }
  });
  channel.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let request;
    try { request = JSON.parse(event.data); } catch { return; }
    if (request.type === "PHOTO_REQUEST" && !peer.transferStarted) {
      peer.transferStarted = true;
      void sendPhotoToPeer(session, peer, request.token);
    }
  });
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) sendSignal({ type: "ICE_CANDIDATE", roomId: session.record.roomId, peerId, candidate: candidate.toJSON() });
  };
  pc.onconnectionstatechange = () => {
    if (["failed", "disconnected"].includes(pc.connectionState)) {
      showPeerStatus("無法建立直接點對點連線。請確認兩台設備網路允許互相連線，再重新掃描 QR Code。", true);
    }
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  if (!sendSignal({ type: "OFFER", roomId: session.record.roomId, peerId, sdp: pc.localDescription.sdp })) {
    throw new Error("Signaling connection closed before offer was sent");
  }
}

async function handleSignalingMessage(message) {
  const session = roomSessions.get(message.roomId);
  if (!session) return;

  if (message.type === "CONNECTION_STATUS") {
    if (message.status === "room-ready") {
      session.isReady = true;
      window.clearTimeout(session.readyTimeout);
      session.resolveReady?.();
      session.readyPromise = null;
      session.resolveReady = null;
      session.rejectReady = null;
      return;
    }
    if (message.status === "peer-joined" && message.peerId) {
      void createHostPeer(session, message.peerId).catch(() => showPeerStatus("手機的點對點連線建立失敗，請重新掃描 QR Code。", true));
      return;
    }
    if (message.status === "peer-left" && message.peerId) {
      closePeer(session.peers.get(message.peerId));
      session.peers.delete(message.peerId);
      showPeerStatus(`手機已離線，目前 ${session.peers.size} 部設備連線。`);
      return;
    }
    if (["room-expired", "room-closed"].includes(message.status)) {
      session.isReady = false;
      if (currentPhotoRecord?.roomId === message.roomId) setQrStatus("照片已到期，下載 QR Code 已失效。", true);
      return;
    }
    if (["invalid-token", "invalid-room", "server-busy", "host-replaced"].includes(message.status)) {
      session.isReady = false;
      session.rejectReady?.(new Error(`Signaling room error: ${message.status}`));
      session.joinedSocket = null;
      session.readyPromise = null;
      session.resolveReady = null;
      session.rejectReady = null;
      window.clearTimeout(session.readyTimeout);
      if (currentPhotoRecord?.roomId === message.roomId) setQrStatus("無法建立安全下載房間，請重新連線。", true);
    }
    return;
  }

  const peer = session.peers.get(message.peerId);
  if (!peer) return;
  if (message.type === "ANSWER") {
    try {
      await peer.pc.setRemoteDescription({ type: "answer", sdp: message.sdp });
      peer.remoteDescriptionReady = true;
      for (const candidate of peer.pendingCandidates.splice(0)) await peer.pc.addIceCandidate(candidate);
    } catch {
      showPeerStatus("手機的 WebRTC 回覆無效，請重新掃描 QR Code。", true);
    }
  } else if (message.type === "ICE_CANDIDATE" && message.candidate) {
    try {
      if (peer.remoteDescriptionReady) await peer.pc.addIceCandidate(message.candidate);
      else peer.pendingCandidates.push(message.candidate);
    } catch {
      // Ignore stale ICE candidates while the direct connection is being retried.
    }
  }
}

async function waitForBufferedAmount(channel) {
  while (channel.readyState === "open" && channel.bufferedAmount > BUFFER_HIGH_WATER) {
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        channel.removeEventListener("bufferedamountlow", onLow);
        if (error) reject(error);
        else resolve();
      };
      const onLow = () => finish();
      const timer = window.setTimeout(() => finish(new Error("DataChannel buffer timeout")), 30_000);
      channel.addEventListener("bufferedamountlow", onLow, { once: true });
      if (channel.readyState !== "open") finish(new Error("DataChannel closed"));
      else if (channel.bufferedAmount <= BUFFER_HIGH_WATER) finish();
    });
  }
  if (channel.readyState !== "open") throw new Error("DataChannel closed");
}

async function sendPhotoToPeer(session, peer, requestedToken) {
  const channel = peer.channel;
  if (requestedToken !== session.record.token) {
    channel.send(JSON.stringify({ type: "PHOTO_ERROR", reason: "invalid-token" }));
    return;
  }
  try {
    const record = await getPhotoByToken(session.record.token);
    if (!record || Date.now() >= record.expiresAt) {
      if (record) await deletePhotoRecord(record.photoId);
      channel.send(JSON.stringify({ type: "PHOTO_ERROR", reason: "expired" }));
      return;
    }
    const bytes = await record.imageBlob.arrayBuffer();
    channel.send(JSON.stringify({ type: "PHOTO_META", size: bytes.byteLength, mimeType: record.imageBlob.type || "image/jpeg" }));
    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
      if (Date.now() >= record.expiresAt) throw new Error("Photo expired during transfer");
      await waitForBufferedAmount(channel);
      channel.send(bytes.slice(offset, Math.min(offset + CHUNK_BYTES, bytes.byteLength)));
      if (currentPhotoRecord?.photoId === record.photoId) {
        const progress = Math.floor((Math.min(offset + CHUNK_BYTES, bytes.byteLength) / bytes.byteLength) * 100);
        showPeerStatus(`正在以 WebRTC 傳送合照 ${progress}%（${session.peers.size}/${MAX_VIEWERS_PER_ROOM}）`);
      }
    }
    await waitForBufferedAmount(channel);
    channel.send(JSON.stringify({ type: "PHOTO_END" }));
  } catch {
    if (channel.readyState === "open") channel.send(JSON.stringify({ type: "PHOTO_ERROR", reason: "transfer-failed" }));
  }
}

function showPeerStatus(message, isError = false) {
  const element = document.getElementById("peerTransferStatus");
  if (!element) return;
  element.textContent = message;
  element.classList.toggle("error", isError);
}

function resetQrDisplay() {
  document.getElementById("qrDownload").hidden = true;
  document.getElementById("qrCode").replaceChildren();
  document.getElementById("qrLink").removeAttribute("href");
  document.getElementById("qrLink").hidden = true;
  retryQrButton.hidden = true;
  setQrStatus("");
  showPeerStatus("請使用手機掃描 QR Code，照片會由 iPad 直接傳送。 ");
}

function expireCurrentPhoto() {
  revokeCurrentPreview();
  resetQrDisplay();
  currentPhotoRecord = null;
  document.getElementById("peerTransferStatus").textContent = "照片已到期，請重新拍攝新的聖誕合照。";
}

async function purgeExpiredPhotos() {
  try {
    const records = await getAllPhotoRecords();
    const now = Date.now();
    for (const record of records) {
      if (now >= record.expiresAt) {
        await deletePhotoRecord(record.photoId);
        closeRoomSession(record.roomId);
        if (currentPhotoRecord?.photoId === record.photoId) expireCurrentPhoto();
      }
    }
  } catch {
    if (currentState === "result") setQrStatus("無法檢查 iPad 本機照片期限，請重新載入活動頁。", true);
  }
}

async function restoreStoredRooms() {
  try {
    const records = await getAllPhotoRecords();
    const now = Date.now();
    for (const record of records) {
      if (now >= record.expiresAt) {
        await deletePhotoRecord(record.photoId);
        closeRoomSession(record.roomId);
        continue;
      }
      if (!roomSessions.has(record.roomId)) {
        roomSessions.set(record.roomId, { record, peers: new Map(), joinedSocket: null, isReady: false, readyPromise: null });
      }
    }
    if (roomSessions.size && SIGNALING_URL) {
      const socket = await connectSignaling();
      for (const session of roomSessions.values()) sendHostJoin(session, socket);
    }
  } catch (error) {
    if (currentState === "result") setQrStatus(`${error.message} 既有 QR Code 可能暫時無法下載。`, true);
  }
}

function revokeCurrentPreview() {
  if (currentPhotoUrl) URL.revokeObjectURL(currentPhotoUrl);
  currentPhotoUrl = null;
  resultPhoto.removeAttribute("src");
}

async function finishPhoto(blob) {
  if (!(blob instanceof Blob) || blob.size === 0 || blob.size > MAX_PHOTO_BYTES) {
    handlePhotoError("照片檔案無效或超過 20 MB，請重新拍攝或選擇較小的測試圖片。");
    return;
  }
  const photoActivityId = activityId;
  const createdAt = Date.now();
  const luckyNumber = randomLuckyNumber();
  if (!luckyCardMessages[luckyNumber]) {
    handlePhotoError("找不到對應的實體小卡資料，請重新開始體驗。");
    return;
  }
  const record = {
    photoId: randomHex(16),
    imageBlob: blob,
    createdAt,
    expiresAt: createdAt + PHOTO_TTL_MS,
    ...randomRoom(),
    moodScore: selectedMood,
    luckyNumber,
    frame: selectedFrame
  };

  try {
    await savePhotoRecord(record);
  } catch {
    handlePhotoError("無法將照片安全保存至 iPad 本機儲存空間。請檢查 iPad 儲存空間後重試。");
    return;
  }
  if (photoActivityId !== activityId) {
    await deletePhotoRecord(record.photoId).catch(() => {});
    return;
  }

  revokeCurrentPreview();
  currentPhotoRecord = record;
  currentPhotoUrl = URL.createObjectURL(blob);
  resultPhoto.src = currentPhotoUrl;
  document.getElementById("luckyNumber").textContent = String(record.luckyNumber);
  document.getElementById("luckyCardNote").textContent = `🎁 請拿取 ${record.luckyNumber} 號勵志小卡！`;
  document.getElementById("resultCareNotice").hidden = record.moodScore > 2;
  selectFrame(record.frame);
  showScreen("result");
  document.getElementById("qrDownload").hidden = false;
  document.getElementById("qrCode").replaceChildren();
  setQrStatus("正在建立安全的點對點下載房間…");

  const session = { record, peers: new Map(), joinedSocket: null, isReady: false, readyPromise: null };
  roomSessions.set(record.roomId, session);
  try {
    await registerPhotoRoom(record);
    if (currentPhotoRecord?.photoId === record.photoId) await renderQrCode(record);
  } catch (error) {
    if (currentPhotoRecord?.photoId === record.photoId) {
      setQrStatus(`${error.message} 照片仍保存在 iPad 本機，可按「重新建立 QR Code」重試。`, true);
      retryQrButton.hidden = false;
    }
  }
}

function handlePhotoError(message) {
  takingPhoto = false;
  countdown.hidden = true;
  stopCamera();
  placeholder.hidden = false;
  placeholder.innerHTML = '<span class="camera-icon">📷</span><p>這次沒有成功拍下照片，請再試一次。</p>';
  setCameraStatus(message, true);
  retryCameraButton.hidden = false;
}

async function prepareTestImage(file) {
  if (!file || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    document.getElementById("testPhotoStatus").textContent = "請選擇 JPEG、PNG 或 WebP 測試圖片。";
    return;
  }
  if (file.size > MAX_PHOTO_BYTES) {
    document.getElementById("testPhotoStatus").textContent = "測試圖片不可超過 20 MB。";
    return;
  }
  testPhotoBlob = file;
  document.getElementById("testPhotoStatus").textContent = `已選擇測試圖片：${file.name}。此檔案只在 iPad 本機讀取。`;
  document.getElementById("clearTestPhoto").hidden = false;
}

async function decorateTestImage(blob) {
  return mirrorAndFrameBlob(blob);
}

function mirrorAndFrameBlob(sourceBlob) {
  return new Promise((resolve, reject) => {
    const sourceUrl = URL.createObjectURL(sourceBlob);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(sourceUrl);
      const canvas = document.createElement("canvas");
      canvas.width = 1200;
      canvas.height = 900;
      const context = canvas.getContext("2d");
      if (!context) return reject(new Error("無法建立照片畫布"));
      const sourceAspect = image.naturalWidth / image.naturalHeight;
      const targetAspect = canvas.width / canvas.height;
      let sx = 0;
      let sy = 0;
      let sw = image.naturalWidth;
      let sh = image.naturalHeight;
      if (sourceAspect > targetAspect) {
        sw = image.naturalHeight * targetAspect;
        sx = (image.naturalWidth - sw) / 2;
      } else {
        sh = image.naturalWidth / targetAspect;
        sy = (image.naturalHeight - sh) / 2;
      }
      context.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      drawSelectedFrame(context, canvas.width, canvas.height);
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("無法準備測試圖片")), "image/jpeg", 0.92);
    };
    image.onerror = () => {
      URL.revokeObjectURL(sourceUrl);
      reject(new Error("無法讀取測試圖片"));
    };
    image.src = sourceUrl;
  });
}

async function handleConfirmMood() {
  ++activityId;
  selectedMood = Number(slider.value);
  showCareNotices();
  resetQrDisplay();
  await requestWakeLock();
  if (testPhotoBlob) {
    showScreen("camera");
    setCameraStatus("測試模式：使用 iPad 本機測試圖片，不會開啟攝影機。", false);
    const testActivityId = activityId;
    try {
      const prepared = await decorateTestImage(testPhotoBlob);
      if (testActivityId !== activityId) return;
      await finishPhoto(prepared);
    } catch (error) {
      handlePhotoError(error.message);
    }
    return;
  }
  showScreen("camera");
  await openCamera();
}

function returnHome() {
  ++activityId;
  window.clearInterval(countdownTimer);
  countdownTimer = null;
  takingPhoto = false;
  stopCamera();
  revokeCurrentPreview();
  currentPhotoRecord = null;
  resetQrDisplay();
  selectedMood = 5;
  slider.value = "5";
  document.getElementById("cameraCareNotice").hidden = true;
  document.getElementById("resultCareNotice").hidden = true;
  document.getElementById("countdown").hidden = true;
  document.getElementById("countdown").textContent = "";
  selectFrame("pine");
  updateMood();
  showScreen("home");
}

async function restoreAfterResume() {
  await purgeExpiredPhotos();
  await requestWakeLock();
  await restoreStoredRooms();
}

slider.addEventListener("input", updateMood);
document.getElementById("confirmMood").addEventListener("click", () => { void handleConfirmMood(); });
document.getElementById("takePhoto").addEventListener("click", capturePhoto);
document.getElementById("retryCamera").addEventListener("click", () => { void openCamera(); });
document.getElementById("cameraHome").addEventListener("click", returnHome);
document.getElementById("finishActivity").addEventListener("click", returnHome);
document.getElementById("toggleCamera").addEventListener("click", () => {
  if (takingPhoto) return;
  cameraFacingMode = cameraFacingMode === "user" ? "environment" : "user";
  void openCamera();
});
document.querySelectorAll(".frame-option").forEach((button) => {
  button.addEventListener("click", () => selectFrame(button.dataset.frame));
});
document.getElementById("chooseTestPhoto").addEventListener("click", () => document.getElementById("testPhotoInput").click());
document.getElementById("testPhotoInput").addEventListener("change", (event) => {
  void prepareTestImage(event.target.files?.[0]);
});
document.getElementById("clearTestPhoto").addEventListener("click", () => {
  testPhotoBlob = null;
  document.getElementById("testPhotoInput").value = "";
  document.getElementById("testPhotoStatus").textContent = "尚未選擇測試圖片";
  document.getElementById("clearTestPhoto").hidden = true;
});
retryQrButton.addEventListener("click", async () => {
  if (!currentPhotoRecord) return;
  retryQrButton.disabled = true;
  try {
    await registerPhotoRoom(currentPhotoRecord);
    await renderQrCode(currentPhotoRecord);
  } catch (error) {
    setQrStatus(`${error.message} 照片仍保存在 iPad 本機；修正設定或連線後可以再試。`, true);
  } finally {
    retryQrButton.disabled = false;
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void restoreAfterResume();
  else releaseWakeLock();
});
window.addEventListener("pageshow", () => {
  pageIsClosing = false;
  void restoreAfterResume();
});
window.addEventListener("pagehide", () => {
  pageIsClosing = true;
  window.clearInterval(countdownTimer);
  stopCamera();
  releaseWakeLock();
  window.clearTimeout(signalReconnectTimer);
  if (signalSocket?.readyState === WebSocket.OPEN) signalSocket.close(1000, "activity page hidden");
  if (currentPhotoUrl) URL.revokeObjectURL(currentPhotoUrl);
});

updateMood();
selectFrame(selectedFrame);
showCareNotices();
window.setInterval(() => { void purgeExpiredPhotos(); }, 60_000);
void restoreAfterResume();
