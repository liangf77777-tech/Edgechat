export type CallMode = 'auto' | 'relay';
export type CallIceCandidate = { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; usernameFragment?: string | null };
export interface CallAction {
  type: string; callId: string; clientId: string; mode?: CallMode;
  revision?: number; sdp?: string;
  candidate?: CallIceCandidate;
  // 候选批量上报：每个候选单独一次 HTTP 往返会把建连拖到数秒，合并后通常只需 1-3 次请求。
  candidates?: CallIceCandidate[];
}
export const CALL_RING_MS = 45_000;
export const CALL_MAX_MS = 3_600_000;
export const CALL_HEARTBEAT_MS = 75_000;
// 单批候选上限，避免异常浏览器一次性塞入过量数据。
export const CALL_ICE_BATCH_MAX = 24;
// 候选合批窗口：等一小会儿把同一轮 gathering 的候选一起发出去。
export const CALL_ICE_BATCH_DELAY_MS = 30;
// 连接判定窗口：失败后尽快降级/重启，而不是让用户对着"连接中"干等十几秒。
export const CALL_CONNECT_TIMEOUT_MS = 7_000;
export const CALL_RELAY_CONNECT_TIMEOUT_MS = 14_000;
export const CALL_STUN = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

export function validCallId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
}

export function validCallMode(value: unknown): value is CallMode {
  return value === 'auto' || value === 'relay';
}
