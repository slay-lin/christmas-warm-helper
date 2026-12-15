import { ICE_SERVERS, SIGNALING_URL } from "./config.js";

const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const query = new URLSearchParams(window.location.hash.slice(1));
const legacyQuery = new URLSearchParams(window.location.search);
const roomId = query.get("room") || legacyQuery.get("room") || "";
const token = query.get("token") || legacyQuery.get("token") || "";
const expiresAt = Number(query.get("expires") || legacyQuery.get("expires") || 0);
const photo = document.getElementById("photo");
const status = document.getElementById("status");
const expiry = document.getElementById("expiry");
const progressWrap = document.getElementById("transferProgress");
const progressBar = document.getElementById("progressBar");
const progressText = document.getElementById("progressText");
const downloadButton = document.getElementById("downloadButton");
const retryButton = document.getElementById("retryButton");
const iphoneHelp = document.getElementById("iphoneHelp");
const expiredMessage = "這張聖誕合照的保存期限已經結束囉！感謝你參與聖誕暖心補給站，祝你聖誕快樂！🎄";

let socket = null;
let peerConnection = null;
let dataChannel = null;
let peerId = null;
let pendingCandidates = [];
let receivedChunks = [];
let receivedBytes = 0;
let expectedBytes = 0;
let mimeType = "image/jpeg";
let photoUrl = null;
let pngUrl = null;
let pngBlob = null;
let expiryTimer = null;
let connectionTimer = null;
let expired = false;
let transferComplete = false;

if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) iphoneHelp.hidden = false;

function setStatus(message, isError = false) {
  status.textContent = message;
  status.classList.toggle("error", isError);
}

function cleanupPeer() {
  try { dataChannel?.close(); } catch {}
  try { peerConnection?.close(); } catch {}
  dataChannel = null;
  peerConnection = null;
}

function cleanupConnection(sendLeave = false) {
  window.clearTimeout(connectionTimer);
  if (sendLeave && socket?.readyState === WebSocket.OPEN) {
    try { socket.send(JSON.stringify({ type: "LEAVE_ROOM", roomId, peerId })); } catch {}
  }
  const oldSocket = socket;
  socket = null;
  if (oldSocket) {
    oldSocket.onopen = null;
    oldSocket.onmessage = null;
    oldSocket.onerror = null;
    oldSocket.onclose = null;
    try { oldSocket.close(1000, "download session finished"); } catch {}
  }
  cleanupPeer();
}

function showExpired() {
  if (expired) return;
  expired = true;
  setStatus(expiredMessage, true);
  expiry.textContent = "";
  progressWrap.hidden = true;
  downloadButton.disabled = true;
  photo.hidden = true;
  photo.removeAttribute("src");
  pngBlob = null;
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  if (pngUrl) URL.revokeObjectURL(pngUrl);
  photoUrl = null;
  pngUrl = null;
  cleanupConnection(true);
}

function validateLink() {
  if (!/^[a-f0-9]{32}$/.test(roomId) || !/^[a-f0-9]{48}$/.test(token) || !Number.isSafeInteger(expiresAt)) {
    setStatus("QR Code 連結格式無效，請回到 iPad 重新掃描。", true);
    return false;
  }
  if (Date.now() >= expiresAt) {
    showExpired();
    return false;
  }
  window.clearTimeout(expiryTimer);
  const formatted = new Date(expiresAt).toLocaleString("zh-TW", { dateStyle: "long", timeStyle: "short" });
  expiry.textContent = "照片下載期限：" + formatted;
  expiryTimer = window.setTimeout(showExpired, Math.max(0, expiresAt - Date.now()));
  return true;
}

function signalingUrlIsAllowed() {
  if (!SIGNALING_URL) return false;
  try {
    const url = new URL(SIGNALING_URL);
    return url.protocol === "wss:" || (url.protocol === "ws:" && ["localhost", "127.0.0.1"].includes(url.hostname));
  } catch {
    return false;
  }
}

function connect() {
  if (!validateLink()) return;
  if (!signalingUrlIsAllowed()) {
    setStatus("照片下載服務尚未設定安全的 WSS Signaling Server 網址。", true);
    retryButton.hidden = false;
    return;
  }

  cleanupConnection(false);
  peerId = null;
  pendingCandidates = [];
  receivedChunks = [];
  receivedBytes = 0;
  expectedBytes = 0;
  transferComplete = false;
  progressWrap.hidden = true;
  retryButton.hidden = true;
  downloadButton.disabled = !pngBlob;
  setStatus("正在連線至活動 iPad…");
  connectionTimer = window.setTimeout(() => {
    if (!transferComplete && !expired) {
      setStatus("目前無法建立直接點對點連線。請確認 iPad 保持開啟、兩台設備可互相連線後再試。", true);
      retryButton.hidden = false;
    }
  }, 45_000);

  try {
    socket = new WebSocket(SIGNALING_URL);
  } catch {
    setStatus("無法開啟安全連線，請檢查 WSS 網址與網路後重試。", true);
    retryButton.hidden = false;
    return;
  }
  const activeSocket = socket;
  activeSocket.addEventListener("open", () => {
    activeSocket.send(JSON.stringify({ type: "JOIN_ROOM", role: "viewer", roomId, token, expiresAt }));
  });
  activeSocket.addEventListener("message", (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    void handleSignalMessage(message);
  });
  activeSocket.addEventListener("error", () => {
    setStatus("下載協調服務暫時無法連線，請檢查 Wi-Fi 後重試。", true);
    retryButton.hidden = false;
  });
  activeSocket.addEventListener("close", () => {
    if (activeSocket === socket && !transferComplete && !expired) {
      setStatus("與下載協調服務的連線中斷，請重新連線。", true);
      retryButton.hidden = false;
    }
  });
}

async function handleSignalMessage(message) {
  if (message.roomId !== roomId) return;
  if (message.type === "CONNECTION_STATUS") {
    if (["room-expired", "photo-expired"].includes(message.status)) return showExpired();
    if (["invalid-token", "invalid-room"].includes(message.status)) {
      setStatus("這個下載連結無效，請回到 iPad 重新掃描 QR Code。", true);
      return;
    }
    if (message.status === "room-full") {
      setStatus("目前有太多手機同時下載，請稍後再掃描一次。", true);
      retryButton.hidden = false;
      return;
    }
    if (message.status === "host-offline") {
      peerId = message.peerId || peerId;
      setStatus("正在等待活動 iPad 回到前景並建立直接連線…");
      retryButton.hidden = false;
      return;
    }
    if (message.status === "joined") {
      peerId = message.peerId;
      setStatus("已找到活動房間，正在與 iPad 建立直接點對點連線…");
      return;
    }
  }
  if (message.type === "OFFER") {
    await acceptOffer(message.sdp, message.peerId);
    return;
  }
  if (message.type === "ICE_CANDIDATE" && message.peerId === peerId && message.candidate) {
    if (peerConnection?.remoteDescription) await peerConnection.addIceCandidate(message.candidate).catch(() => {});
    else pendingCandidates.push(message.candidate);
  }
}

async function acceptOffer(sdp, offeredPeerId) {
  cleanupPeer();
  peerId = offeredPeerId;
  peerConnection = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceTransportPolicy: "all" });
  peerConnection.onicecandidate = ({ candidate }) => {
    if (candidate && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "ICE_CANDIDATE", roomId, peerId, candidate: candidate.toJSON() }));
    }
  };
  peerConnection.ondatachannel = ({ channel }) => attachDataChannel(channel);
  peerConnection.onconnectionstatechange = () => {
    if (["failed", "disconnected"].includes(peerConnection?.connectionState)) {
      setStatus("無法建立直接點對點連線。請確認兩台設備網路允許互相連線後重試。", true);
      retryButton.hidden = false;
    }
  };

  try {
    await peerConnection.setRemoteDescription({ type: "offer", sdp });
    for (const candidate of pendingCandidates.splice(0)) await peerConnection.addIceCandidate(candidate).catch(() => {});
    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);
    socket.send(JSON.stringify({ type: "ANSWER", roomId, peerId, sdp: peerConnection.localDescription.sdp }));
    setStatus("已建立加密的 WebRTC 點對點連線，正在準備照片…");
  } catch {
    setStatus("直接連線協商失敗，請重新掃描 QR Code。", true);
    retryButton.hidden = false;
  }
}

function attachDataChannel(channel) {
  dataChannel = channel;
  channel.binaryType = "arraybuffer";
  channel.addEventListener("open", () => {
    if (Date.now() >= expiresAt) return showExpired();
    setStatus("點對點連線已建立，正在接收照片…");
    channel.send(JSON.stringify({ type: "PHOTO_REQUEST", token }));
  });
  channel.addEventListener("message", (event) => { void handlePhotoData(event.data); });
  channel.addEventListener("close", () => {
    if (!transferComplete && !expired) {
      setStatus("照片傳輸連線中斷，請重新連線。", true);
      retryButton.hidden = false;
    }
  });
  channel.addEventListener("error", () => {
    setStatus("照片直接傳輸失敗，請重新連線。", true);
    retryButton.hidden = false;
  });
}

async function handlePhotoData(data) {
  if (typeof data === "string") {
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message.type === "PHOTO_META") {
      if (!Number.isSafeInteger(message.size) || message.size <= 0 || message.size > MAX_PHOTO_BYTES || !["image/jpeg", "image/png", "image/webp"].includes(message.mimeType)) {
        setStatus("iPad 傳來的照片資訊無效。", true);
        retryButton.hidden = false;
        return;
      }
      expectedBytes = message.size;
      mimeType = message.mimeType;
      receivedChunks = [];
      receivedBytes = 0;
      progressWrap.hidden = false;
      progressBar.value = 0;
      progressText.textContent = "0%";
      return;
    }
    if (message.type === "PHOTO_ERROR") {
      if (message.reason === "expired") showExpired();
      else {
        setStatus("iPad 暫時無法提供這張照片，請重新掃描 QR Code。", true);
        retryButton.hidden = false;
      }
      return;
    }
    if (message.type === "PHOTO_END") {
      if (receivedBytes !== expectedBytes) {
        setStatus("照片接收不完整，請重新連線下載。", true);
        retryButton.hidden = false;
        return;
      }
      await showReceivedPhoto(new Blob(receivedChunks, { type: mimeType }));
    }
    return;
  }

  let chunk;
  if (data instanceof ArrayBuffer) chunk = data;
  else if (data instanceof Blob) chunk = await data.arrayBuffer();
  else return;
  if (!expectedBytes || receivedBytes + chunk.byteLength > expectedBytes) {
    setStatus("收到超出照片大小的資料，已中止傳輸。", true);
    cleanupConnection(true);
    return;
  }
  receivedChunks.push(chunk);
  receivedBytes += chunk.byteLength;
  const percent = Math.floor((receivedBytes / expectedBytes) * 100);
  progressBar.value = percent;
  progressText.textContent = percent + "%";
  setStatus("正在透過 WebRTC 直接接收照片 " + percent + "%…");
}

function createPng(image) {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context || !canvas.width || !canvas.height) return reject(new Error("無法轉換照片格式"));
    context.drawImage(image, 0, 0);
    canvas.toBlob((png) => png ? resolve(png) : reject(new Error("無法準備 PNG 下載")), "image/png");
  });
}

async function showReceivedPhoto(blob) {
  if (Date.now() >= expiresAt) return showExpired();
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photoUrl = URL.createObjectURL(blob);
  photo.onload = async () => {
    photo.hidden = false;
    try {
      pngBlob = await createPng(photo);
      if (pngUrl) URL.revokeObjectURL(pngUrl);
      pngUrl = URL.createObjectURL(pngBlob);
      downloadButton.disabled = false;
      transferComplete = true;
      setStatus("成功收到 iPad 直接傳送的照片，可以下載或分享。Merry Christmas! 🎄");
      progressText.textContent = "100%";
      window.clearTimeout(connectionTimer);
      cleanupConnection(true);
    } catch {
      setStatus("照片已收到，但無法準備下載檔案。請重新掃描 QR Code 再試一次。", true);
      retryButton.hidden = false;
    }
  };
  photo.onerror = () => {
    setStatus("照片檔案無法顯示，請重新掃描 QR Code 再試一次。", true);
    retryButton.hidden = false;
  };
  photo.src = photoUrl;
}

async function shareOrDownload() {
  if (!pngBlob || expired || Date.now() >= expiresAt) return showExpired();
  try {
    const file = new File([pngBlob], "聖誕合照.png", { type: "image/png" });
    if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: "聖誕合照", text: "Merry Christmas!" });
    } else {
      const link = document.createElement("a");
      link.href = pngUrl;
      link.download = "聖誕合照.png";
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
    setStatus("成功收藏你的聖誕回憶！Merry Christmas! 🎅");
  } catch (error) {
    if (error.name !== "AbortError") setStatus("分享或下載沒有完成，請再按一次按鈕。", true);
  }
}

retryButton.addEventListener("click", connect);
downloadButton.addEventListener("click", shareOrDownload);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && Date.now() >= expiresAt) showExpired();
});
window.addEventListener("pageshow", () => {
  if (Date.now() >= expiresAt) showExpired();
});
window.addEventListener("pagehide", () => {
  window.clearTimeout(expiryTimer);
  cleanupConnection(true);
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  if (pngUrl) URL.revokeObjectURL(pngUrl);
});

connect();
