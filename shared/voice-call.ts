export type CallMode = 'auto' | 'relay';
export type CallIceCandidate = { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; usernameFragment?: string | null };
export interface CallAction {
  type: string; callId: string; clientId: string; mode?: CallMode;
  revision?: number; sdp?: string;
  candidate?: CallIceCandidate;
  // 候选批量上报：每个候选单独一次 HTTP 往返会把建连拖到数秒，合并后通常只需 1-3 次请求。
  candidates?: CallIceCandidate[];
}
// 连接的两种形态：
// - auto  = 优先 P2P 直连（延迟最低、不经中继、不消耗中继带宽），直连不上再自动降级中继。
// - relay = 强制中继（对称 NAT、企业网络、直连被策略封禁时用）。
// 默认 auto：绝大多数网络下直连能通，且比中继少一跳，抖动和断线都更少。
export const CALL_DEFAULT_MODE: CallMode = 'auto';
// 保留旧名字：历史代码/旧客户端仍会 import 这个常量，语义改为"默认模式"。
export const CALL_FORCED_MODE: CallMode = CALL_DEFAULT_MODE;

export function normalizeCallMode(mode?: unknown): CallMode {
  return mode === 'relay' ? 'relay' : 'auto';
}

export const CALL_RING_MS = 45_000;
export const CALL_MAX_MS = 3_600_000;
export const CALL_HEARTBEAT_MS = 75_000;
// 单批候选上限，避免异常浏览器一次性塞入过量数据。
export const CALL_ICE_BATCH_MAX = 24;
// 首个候选立即发出，其余用这个窗口合批：30ms 在真实网络下也会被感知成"慢半拍"。
export const CALL_ICE_BATCH_DELAY_MS = 15;
// 直连判定窗口：到点仍未 connected 就把中继候选补进同一条连接（就地 ICE restart），
// 而不是重建 peer。5 秒太短：移动网络下收集候选 + 6 次信令往返常常就要 5-8 秒，
// 旧逻辑正好在"快连上"的瞬间把整条连接拆掉重来，于是永远连不上。
export const CALL_DIRECT_CONNECT_TIMEOUT_MS = 6_000;
// 中继判定窗口：中继候选少、握手链路长，给它更宽的窗口。
export const CALL_RELAY_CONNECT_TIMEOUT_MS = 9_000;
// 纯 P2P（无 TURN 可用）时的判定窗口。
export const CALL_CONNECT_TIMEOUT_MS = 7_000;
// 连接窗口总次数：直连 → 中继 → 最后再试一次，之后才判定失败。
// 总时长上限约 22 秒，仍远小于用户"以为断线"的耐心，但足够跨过一次基站切换。
export const CALL_CONNECT_STAGE_LIMIT = 3;
// disconnected 后的观察窗口；仍不恢复就立刻做 in-band ICE restart。
// 1.2s 足够覆盖基站切换的瞬时中断，又不会让用户听出明显的"断线"。
export const CALL_ICE_RESTART_DELAY_MS = 1_200;
// 同一通电话内 in-band ICE restart 的次数上限，超过才退化到完整重协商。
export const CALL_INBAND_RESTART_LIMIT = 6;
// 同一条 PeerConnection 上 ICE restart 的次数上限：连续失败说明候选对本身坏了，
// 必须换新连接，否则用户会一直停在"连接中"。
export const CALL_ICE_RETRY_LIMIT = 2;
// 语音档位的 opus 参数：带内 FEC 抗丢包、关闭 DTX 避免"忽有忽无"、单声道、32kbps 足够清晰。
export const CALL_OPUS_FMTP = ['useinbandfec=1', 'usedtx=0', 'stereo=0', 'sprop-stereo=0', 'maxaveragebitrate=32000', 'minptime=10'];
export const CALL_OPUS_PTIME = 20;
// 抖动缓冲目标（毫秒）：太小会卡顿，太大延迟高。语音 120-200ms 是舒适区。
export const CALL_JITTER_BUFFER_TARGET_MS = 140;
// 发送码率上限（bps）：语音 40k 足够，弱网下也不会把上行塞满导致排队抖动。
export const CALL_MAX_AUDIO_BITRATE = 40_000;
// 多组 STUN 并行探测：单一 STUN 被墙/超时是"直连失败"的头号原因。
// 浏览器会同时对每个 STUN 发包，先回来的候选先用于建连，失败的不会阻塞。
export const CALL_STUN_SERVERS: RTCIceServer[] = [
  // 端口 53 会被浏览器拦截，只保留 3478。
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];
// 旧客户端兜底用，等价于上面的第一组。
export const CALL_STUN = CALL_STUN_SERVERS;

export function validCallId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
}

export function validCallMode(value: unknown): value is CallMode {
  return value === 'auto' || value === 'relay';
}
