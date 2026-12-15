// Set this to the actual WSS endpoint assigned by your deployed signaling service, including /signal.
export const SIGNALING_URL = "wss://christmas-warm-helper.onrender.com/signal";

// STUN assists direct connectivity checks. No TURN server is configured.
export const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" }
];

export const MAX_VIEWERS_PER_ROOM = 8;
