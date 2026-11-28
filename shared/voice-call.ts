export type CallMode = 'auto' | 'relay';
export type CallIceCandidate = { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; usernameFragment?: string | null };
export interface CallAction {
  type: string; callId: string; clientId: string; mode?: CallMode;
  revision?: number; sdp?: string;
  candidate?: CallIceCandidate;
  // 候选批量上报：每个候选单独一次 HTTP 往返会把建连拖到数秒，合并后通常只需 1-3 次请求。
  candidates?: CallIceCandidate[];
}
// 产品口径：通话固定走 TURN 中继。移动网络、对称 NAT、企业网络下 P2P 直连
// 失败率高，且要等候选/超时才知道失败，用户体感就是"打不通、接通慢"。
// 'auto' 只作为旧客户端入参保留，服务端与客户端都会归一到 'relay'。
export const CALL_FORCED_MODE: CallMode = 'relay';

export function normalizeCallMode(_mode?: unknown): CallMode {
  return CALL_FORCED_MODE;
}

export const CALL_RING_MS = 45_000;
export const CALL_MAX_MS = 3_600_000;
export const CALL_HEARTBEAT_MS = 75_000;
// 单批候选上限，避免异常浏览器一次性塞入过量数据。
export const CALL_ICE_BATCH_MAX = 24;
// 首个候选立即发出，其余用这个窗口合批：30ms 在真实网络下也会被感知成"慢半拍"。
export const CALL_ICE_BATCH_DELAY_MS = 15;
// 连接判定窗口：中继候选数量少，超过这个时间基本可以判定失败，直接重连而不是干等。
export const CALL_CONNECT_TIMEOUT_MS = 6_000;
export const CALL_RELAY_CONNECT_TIMEOUT_MS = 9_000;
// disconnected 后的观察窗口；仍不恢复就立刻 ICE restart。
export const CALL_ICE_RESTART_DELAY_MS = 1_200;
// 仅旧客户端兜底用，服务端不再下发 STUN。
export const CALL_STUN = [
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export function validCallId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
}

export function validCallMode(value: unknown): value is CallMode {
  return value === 'auto' || value === 'relay';
}
