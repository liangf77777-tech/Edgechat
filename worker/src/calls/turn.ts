import { ApiError } from '../errors.js';
import { CALL_STUN_SERVERS } from '../../../shared/voice-call.ts';

export function turnConfigured(env): boolean {
  return Boolean(env.EDGECHAT_TURN_KEY_ID && env.EDGECHAT_TURN_API_TOKEN);
}

// STUN 不需要凭据，任何环境都能下发。P2P 直连靠它拿到 srflx 候选，
// 少了这一段，两端只能退回中继——这正是"连接总是中断"的根因之一。
export function stunIceServers(): RTCIceServer[] {
  return CALL_STUN_SERVERS.map(server => ({ ...server }));
}

export async function generateCallIceServers(env, fetcher = fetch) {
  if (!turnConfigured(env)) throw new ApiError('TURN 尚未配置', 503);
  const response = await fetcher(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.EDGECHAT_TURN_KEY_ID)}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.EDGECHAT_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: 3600 }),
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new ApiError('TURN 暂时不可用', 503);
  const payload = await response.json();
  if (!Array.isArray(payload.iceServers)) throw new ApiError('TURN 暂时不可用', 503);
  // 浏览器阻止端口 53，移除它可以避免无意义的候选连接超时。
  const relayServers = payload.iceServers.map(server => ({
    urls: (Array.isArray(server.urls) ? server.urls : [server.urls]).filter(url => typeof url === 'string' && !/:53(?:\?|$)/.test(url)),
    ...(server.username ? { username: server.username, credential: server.credential } : {})
  })).filter(server => server.urls.length);
  if (!relayServers.some(server => server.urls.some(url => /^turns?:/.test(url)))) throw new ApiError('TURN 暂时不可用', 503);
  // STUN 在前、TURN 在后：浏览器按顺序并行探测，直连候选先到就先连上，
  // 直连不通时中继候选仍会作为兜底被使用。
  return { iceServers: [...stunIceServers(), ...relayServers] };
}

/**
 * 通话建连用的完整 ICE 配置。
 * TURN 未配置或临时故障时只返回 STUN，让纯 P2P 通话照常进行——
 * 中继是兜底，不是前置条件，缺了它不该直接判定"无法通话"。
 */
export async function callIceServers(env, fetcher = fetch) {
  if (!turnConfigured(env)) return { iceServers: stunIceServers(), turnAvailable: false };
  try {
    const generated = await generateCallIceServers(env, fetcher);
    return { ...generated, turnAvailable: true };
  } catch {
    return { iceServers: stunIceServers(), turnAvailable: false };
  }
}
