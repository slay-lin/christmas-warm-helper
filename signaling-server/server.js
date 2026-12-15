import "dotenv/config";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 3000);
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const configuredRoomTtl = Number(process.env.ROOM_TTL_MS || ROOM_TTL_MS);
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 1000);
const MAX_VIEWERS_PER_ROOM = 8;
const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_MESSAGES_PER_MINUTE = 300;
const allowedOrigins = new Set(
  (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
);

if (allowedOrigins.size === 0) {
  throw new Error("Configure ALLOWED_ORIGINS with the exact GitHub Pages origin and local test origins.");
}
if (!Number.isFinite(configuredRoomTtl) || configuredRoomTtl <= 0 || configuredRoomTtl > ROOM_TTL_MS) {
  throw new Error("ROOM_TTL_MS must be between 1 and 86400000 milliseconds.");
}

const rooms = new Map();
const socketMemberships = new Map();
const viewerMemberships = new Map();
const socketRateLimits = new WeakMap();

const httpServer = http.createServer((request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  if (request.method === "GET" && request.url === "/health") {
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ status: "ok", signalingOnly: true }));
    return;
  }
  response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  response.end("Not found");
});

const webSocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_MESSAGE_BYTES,
  perMessageDeflate: false
});

httpServer.on("upgrade", (request, socket, head) => {
  const requestUrl = new URL(request.url || "/", "http://localhost");
  const origin = request.headers.origin;
  if (requestUrl.pathname !== "/signal" || !origin || !allowedOrigins.has(origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
    webSocketServer.emit("connection", webSocket, request);
  });
});

function send(webSocket, message) {
  if (webSocket.readyState === WebSocket.OPEN) webSocket.send(JSON.stringify(message));
}

function sendStatus(webSocket, roomId, status, details = {}) {
  send(webSocket, { type: "CONNECTION_STATUS", roomId, status, ...details });
}

function isAllowedShape(message, fields) {
  return Object.keys(message).every((key) => fields.includes(key));
}

function validRoomId(roomId) {
  return typeof roomId === "string" && /^[a-f0-9]{32}$/.test(roomId);
}

function validToken(token) {
  return typeof token === "string" && /^[a-f0-9]{48}$/.test(token);
}

function validPeerId(peerId) {
  return typeof peerId === "string" && /^[a-f0-9]{24}$/.test(peerId);
}

function rateAllowed(webSocket) {
  const now = Date.now();
  const state = socketRateLimits.get(webSocket);
  if (!state || now - state.startedAt >= 60_000) {
    socketRateLimits.set(webSocket, { startedAt: now, count: 1 });
    return true;
  }
  state.count += 1;
  return state.count <= MAX_MESSAGES_PER_MINUTE;
}

function memberRole(webSocket, room) {
  if (room.host === webSocket) return { role: "host" };
  const viewer = room.viewers.get(webSocket);
  return viewer ? { role: "viewer", peerId: viewer.peerId } : null;
}

function addMembership(webSocket, roomId) {
  let memberships = socketMemberships.get(webSocket);
  if (!memberships) {
    memberships = new Set();
    socketMemberships.set(webSocket, memberships);
  }
  memberships.add(roomId);
}

function removeMembership(webSocket, roomId) {
  const memberships = socketMemberships.get(webSocket);
  if (!memberships) return;
  memberships.delete(roomId);
  if (memberships.size === 0) socketMemberships.delete(webSocket);
}

function leaveViewer(webSocket, room, peerId, notifyPeer = true) {
  room.viewers.delete(webSocket);
  viewerMemberships.delete(webSocket);
  removeMembership(webSocket, room.roomId);
  if (notifyPeer && room.host) {
    sendStatus(room.host, room.roomId, "peer-left", { peerId });
  }
}

function deleteRoom(roomId, status = "room-expired") {
  const room = rooms.get(roomId);
  if (!room) return;
  rooms.delete(roomId);

  if (room.host) {
    removeMembership(room.host, roomId);
    sendStatus(room.host, roomId, status);
  }
  for (const [viewer, membership] of room.viewers) {
    viewerMemberships.delete(viewer);
    removeMembership(viewer, roomId);
    sendStatus(viewer, roomId, status, { peerId: membership.peerId });
  }
}

function joinRoom(webSocket, message) {
  const fields = ["type", "roomId", "token", "role", "expiresAt"];
  if (!isAllowedShape(message, fields) || !validRoomId(message.roomId) || !validToken(message.token)) {
    sendStatus(webSocket, message.roomId || "", "invalid-room");
    return;
  }
  if (!Number.isSafeInteger(message.expiresAt) || message.expiresAt <= Date.now() || message.expiresAt > Date.now() + configuredRoomTtl) {
    sendStatus(webSocket, message.roomId, "room-expired");
    return;
  }

  if (message.role === "host") {
    let room = rooms.get(message.roomId);
    if (room && room.token !== message.token) {
      sendStatus(webSocket, message.roomId, "invalid-token");
      return;
    }
    if (!room) {
      if (rooms.size >= MAX_ROOMS) {
        sendStatus(webSocket, message.roomId, "server-busy");
        return;
      }
      room = {
        roomId: message.roomId,
        token: message.token,
        expiresAt: message.expiresAt,
        host: null,
        viewers: new Map()
      };
      rooms.set(message.roomId, room);
    } else {
      room.expiresAt = Math.min(room.expiresAt, message.expiresAt);
    }

    if (room.host && room.host !== webSocket && room.host.readyState === WebSocket.OPEN) {
      sendStatus(room.host, message.roomId, "host-replaced");
      removeMembership(room.host, message.roomId);
    }
    room.host = webSocket;
    addMembership(webSocket, message.roomId);
    sendStatus(webSocket, message.roomId, "room-ready", { expiresAt: room.expiresAt });
    for (const [viewer, membership] of room.viewers) {
      sendStatus(webSocket, message.roomId, "peer-joined", { peerId: membership.peerId });
      sendStatus(viewer, message.roomId, "host-ready", { peerId: membership.peerId });
    }
    return;
  }

  if (message.role !== "viewer") {
    sendStatus(webSocket, message.roomId, "invalid-role");
    return;
  }

  const room = rooms.get(message.roomId);
  if (!room || Date.now() >= room.expiresAt) {
    if (room) deleteRoom(room.roomId);
    sendStatus(webSocket, message.roomId, "room-expired");
    return;
  }
  if (room.token !== message.token) {
    sendStatus(webSocket, message.roomId, "invalid-token");
    return;
  }
  if (room.viewers.size >= MAX_VIEWERS_PER_ROOM) {
    sendStatus(webSocket, message.roomId, "room-full");
    return;
  }

  const peerId = randomBytes(12).toString("hex");
  room.viewers.set(webSocket, { peerId });
  viewerMemberships.set(webSocket, { roomId: room.roomId, peerId });
  addMembership(webSocket, room.roomId);
  sendStatus(webSocket, room.roomId, room.host ? "joined" : "host-offline", { peerId });
  if (room.host) sendStatus(room.host, room.roomId, "peer-joined", { peerId });
}

function routePeerMessage(webSocket, message) {
  const { roomId, peerId } = message;
  const allowedFields = message.type === "OFFER" || message.type === "ANSWER"
    ? ["type", "roomId", "peerId", "sdp"]
    : message.type === "ICE_CANDIDATE"
      ? ["type", "roomId", "peerId", "candidate"]
      : ["type", "roomId", "peerId", "status"];
  if (!isAllowedShape(message, allowedFields) || !validRoomId(roomId)) {
    sendStatus(webSocket, typeof roomId === "string" ? roomId : "", "invalid-message");
    return;
  }
  const room = rooms.get(roomId);
  if (!room || Date.now() >= room.expiresAt) {
    if (room) deleteRoom(roomId);
    sendStatus(webSocket, roomId, "room-expired");
    return;
  }
  const member = memberRole(webSocket, room);
  if (!member || !validPeerId(peerId)) {
    sendStatus(webSocket, roomId, "invalid-peer");
    return;
  }

  const viewerEntry = [...room.viewers.entries()].find(([, viewer]) => viewer.peerId === peerId);
  if (!viewerEntry) {
    sendStatus(webSocket, roomId, "peer-disconnected", { peerId });
    return;
  }
  const [viewerSocket] = viewerEntry;

  if (message.type === "OFFER" || message.type === "ANSWER") {
    if (typeof message.sdp !== "string" || !message.sdp.startsWith("v=0") || message.sdp.length === 0 || message.sdp.length > 96 * 1024 || /^m=(audio|video)\b/m.test(message.sdp) || /data:image|base64,|imageBlob|photoBlob/i.test(message.sdp)) {
      sendStatus(webSocket, roomId, "invalid-description", { peerId });
      return;
    }
    if (message.type === "OFFER" && member.role !== "host") return sendStatus(webSocket, roomId, "invalid-sender", { peerId });
    if (message.type === "ANSWER" && (member.role !== "viewer" || member.peerId !== peerId)) return sendStatus(webSocket, roomId, "invalid-sender", { peerId });
    const target = member.role === "host" ? viewerSocket : room.host;
    if (!target) return sendStatus(webSocket, roomId, "host-offline", { peerId });
    send(target, { type: message.type, roomId, peerId, sdp: message.sdp });
    return;
  }

  if (message.type === "ICE_CANDIDATE") {
    if (member.role === "viewer" && member.peerId !== peerId) return sendStatus(webSocket, roomId, "invalid-sender", { peerId });
    const candidate = message.candidate;
    const allowedCandidateFields = ["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"];
    const validCandidate = candidate && typeof candidate === "object" && !Array.isArray(candidate)
      && Object.keys(candidate).every((key) => allowedCandidateFields.includes(key))
      && typeof candidate.candidate === "string"
      && candidate.candidate.length <= 4096
      && (candidate.candidate === "" || candidate.candidate.startsWith("candidate:"))
      && (candidate.sdpMid === undefined || candidate.sdpMid === null || (typeof candidate.sdpMid === "string" && candidate.sdpMid.length <= 128))
      && (candidate.sdpMLineIndex === undefined || candidate.sdpMLineIndex === null || Number.isInteger(candidate.sdpMLineIndex))
      && (candidate.usernameFragment === undefined || candidate.usernameFragment === null || (typeof candidate.usernameFragment === "string" && candidate.usernameFragment.length <= 256));
    if (!validCandidate) {
      sendStatus(webSocket, roomId, "invalid-candidate", { peerId });
      return;
    }
    const target = member.role === "host" ? viewerSocket : room.host;
    if (!target) return sendStatus(webSocket, roomId, "host-offline", { peerId });
    send(target, { type: "ICE_CANDIDATE", roomId, peerId, candidate });
    return;
  }

  if (message.type === "CONNECTION_STATUS") {
    if (member.role !== "host" || !["photo-ready", "photo-expired"].includes(message.status)) {
      sendStatus(webSocket, roomId, "invalid-status", { peerId });
      return;
    }
    sendStatus(viewerSocket, roomId, message.status, { peerId });
  }
}

function leaveRoom(webSocket, message) {
  if (!isAllowedShape(message, ["type", "roomId", "peerId"]) || !validRoomId(message.roomId)) {
    sendStatus(webSocket, message.roomId || "", "invalid-room");
    return;
  }
  const room = rooms.get(message.roomId);
  if (!room) return;
  const member = memberRole(webSocket, room);
  if (!member) return;
  if (member.role === "host") {
    deleteRoom(room.roomId, "room-closed");
    return;
  }
  leaveViewer(webSocket, room, member.peerId);
  sendStatus(webSocket, room.roomId, "left", { peerId: member.peerId });
}

function handleMessage(webSocket, rawMessage, isBinary) {
  if (isBinary) {
    webSocket.close(1003, "Signaling accepts JSON text messages only");
    return;
  }
  if (!rateAllowed(webSocket)) {
    webSocket.close(1008, "Rate limit exceeded");
    return;
  }

  let message;
  try {
    message = JSON.parse(rawMessage.toString());
  } catch {
    sendStatus(webSocket, "", "invalid-message");
    return;
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    sendStatus(webSocket, "", "invalid-message");
    return;
  }

  switch (message.type) {
    case "JOIN_ROOM":
      joinRoom(webSocket, message);
      break;
    case "OFFER":
    case "ANSWER":
    case "ICE_CANDIDATE":
      routePeerMessage(webSocket, message);
      break;
    case "LEAVE_ROOM":
      leaveRoom(webSocket, message);
      break;
    case "CONNECTION_STATUS":
      routePeerMessage(webSocket, message);
      break;
    default:
      sendStatus(webSocket, message.roomId || "", "unsupported-message");
  }
}

function detachSocket(webSocket) {
  const memberships = socketMemberships.get(webSocket);
  if (!memberships) return;

  for (const roomId of [...memberships]) {
    const room = rooms.get(roomId);
    if (!room) continue;
    if (room.host === webSocket) {
      room.host = null;
      removeMembership(webSocket, roomId);
      for (const [viewer, membership] of room.viewers) {
        sendStatus(viewer, roomId, "host-offline", { peerId: membership.peerId });
      }
      continue;
    }

    const viewer = room.viewers.get(webSocket);
    if (viewer) leaveViewer(webSocket, room, viewer.peerId);
  }
  socketMemberships.delete(webSocket);
}

webSocketServer.on("connection", (webSocket) => {
  webSocket.on("message", (data, isBinary) => handleMessage(webSocket, data, isBinary));
  webSocket.on("close", () => detachSocket(webSocket));
  webSocket.on("error", () => detachSocket(webSocket));
});

setInterval(() => {
  const now = Date.now();
  for (const [roomId, room] of rooms) {
    if (now >= room.expiresAt) deleteRoom(roomId, "room-expired");
  }
}, 60_000).unref();

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`WebSocket signaling server listening on port ${PORT}.`);
  console.log("This service forwards signaling metadata only and has no photo upload/download route.");
});
