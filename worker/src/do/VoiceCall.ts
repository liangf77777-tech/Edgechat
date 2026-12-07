import { parseVerifiedUserId } from '../verified-identity.js';
import { notifyUserInbox, updateCallLease } from '../do-bridge.js';
import { durableObjectHealth } from '../maintenance/do-health.ts';
import { errorResponse } from '../utils.js';
import { ApiError } from '../errors.js';
import { authorizeVoiceCall } from '../calls/access.ts';
import { callIceServers } from '../calls/turn.ts';
import { callExpired, nextCallState, type CallState } from '../calls/state.ts';
import { CALL_RING_MS, CALL_MAX_MS, CALL_HEARTBEAT_MS, type CallAction } from '../../../shared/voice-call.ts';

export class VoiceCall {
  call: CallState | null = null;
  queue: Promise<unknown> = Promise.resolve();
  state;
  env;
  loaded = false;
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }
  async load() {
    if (this.loaded) return;
    this.call = await this.state.storage.get('call') || null;
    this.loaded = true;
  }
  // ICE 配置在通话周期内复用：接听、重协商、/ice 兜底都读同一份，
  // 避免每次建连都多打一次 Cloudflare API。STUN 无凭据、TURN 有 1 小时 TTL。
  async cachedIceConfig() {
    const cached = await this.state.storage.get('ice');
    // 凭据 TTL 为 1 小时，留出余量后仍可给下一通电话复用，省掉一次 API 往返。
    if (cached?.iceServers && Date.now() - Number(cached.cachedAt || 0) < 50 * 60 * 1000) {
      return { iceServers: cached.iceServers, turnAvailable: Boolean(cached.turnAvailable) };
    }
    // 中继生成失败不抛错：退回 STUN-only，让直连仍能建立。
    const generated = await callIceServers(this.env);
    await this.state.storage.put('ice', { ...generated, cachedAt: Date.now() });
    return generated;
  }
  // 外部投递会 await；串行化整个动作，避免接听和取消在这些 I/O 间交错。
  serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => {});
    return next;
  }
  async emit(call: CallState, type: string, extra = {}, target?: number) {
    const payload = { type, callId: call.id, roomId: call.roomId, callerId: call.callerId,
      calleeId: call.calleeId, callerClient: call.callerClient, calleeClient: call.calleeClient,
      mode: call.mode, revision: call.revision, expiresAt: call.createdAt + CALL_RING_MS, ...extra };
    // 投递失败不是状态失败：一次 DO 抖动不能让"接听"本身返回 5xx，
    // 否则用户看到的就是"点了接通立刻断"。信令丢了由客户端的重协商兜底。
    await Promise.all((target ? [target] : [call.callerId, call.calleeId]).map(async id => {
      try { await notifyUserInbox(this.env, id, payload); }
      catch (error) { console.error('call notify failed', type, id, error instanceof Error ? error.message : String(error)); }
    }));
  }
  async end(reason: string) {
    const call = this.call;
    this.call = null;
    await this.state.storage.delete(['call', 'callerIce', 'calleeIce']);
    await this.state.storage.deleteAlarm();
    if (call) {
      await Promise.all([call.callerId, call.calleeId].map(id => updateCallLease(this.env, id, { callId: call.id }, true)));
      await this.emit(call, 'call_ended', { reason });
    }
  }
  async fetch(request) {
    const health = durableObjectHealth(request, 'VoiceCall');
    if (health) return health;
    return this.serial(async () => {
      try {
        await this.load();
        const userId = parseVerifiedUserId(request);
        if (!userId) return errorResponse('未登录', 401);
        const url = new URL(request.url);
        const roomId = Number(url.searchParams.get('roomId'));
        if (this.call && callExpired(this.call, Date.now())) await this.end(this.call.phase === 'accepted' && Date.now() >= this.call.createdAt + CALL_MAX_MS ? 'limit' : 'timeout');
        if (url.pathname === '/ice') {
          // 客户端身份已经能证明归属：这条路径每通电话只走一次，鉴权留在下面按需做。
          if (!this.call || this.call.id !== url.searchParams.get('callId') || this.call.phase !== 'accepted') return errorResponse('通话已结束', 410);
          const client = userId === this.call.callerId ? this.call.callerClient : this.call.calleeClient;
          if (client !== url.searchParams.get('clientId')) return errorResponse('通话已被其他窗口接听', 409);
          const config = await this.cachedIceConfig();
          return Response.json({ iceServers: config.iceServers, turnAvailable: config.turnAvailable }, { headers: { 'Cache-Control': 'no-store' } });
        }
        let action: CallAction;
        try { action = await request.json(); } catch { return errorResponse('无效的通话请求', 400); }
        if (!action || typeof action !== 'object') return errorResponse('无效的通话请求', 400);
        // 一通电话里 offer/answer/ice/heartbeat 会来十几次，每次都查 3 条 D1
        // （房间成员 + 拉黑）只会把信令拖慢、把建连窗口吃掉。成员关系与拉黑
        // 在通话建立时校验一次即可，后续信令由 clientId 绑定身份。
        const access = !this.call || this.call.id !== action.callId
          ? await authorizeVoiceCall(this.env.DB, roomId, userId)
          : null;
        // 不再强制要求 TURN：直连优先，中继只是兜底。缺少中继凭据时通话照常发起，
        // 客户端会在直连失败后按需降级；直接 503 只会让原本能打通的通话打不出去。
        const previous = this.call;
        const next = nextCallState(previous, action, userId, access?.peerId ?? 0, roomId, Date.now());
        if (!next) { await this.end(action.type === 'reject' ? 'rejected' : 'hangup'); return Response.json({ ok: true }); }
        if (['start', 'accept', 'heartbeat'].includes(action.type)) {
          const expiresAt = next.phase === 'ringing' ? next.createdAt + CALL_RING_MS
            : Math.min(next.createdAt + CALL_MAX_MS, Math.min(next.callerSeen, next.calleeSeen) + CALL_HEARTBEAT_MS);
          const lease = { callId: next.id, roomId, expiresAt };
          const claims = await Promise.all([next.callerId, next.calleeId].map(id => updateCallLease(this.env, id, lease)));
          if (claims.some(response => !response.ok)) {
            await Promise.all([next.callerId, next.calleeId].map(id => updateCallLease(this.env, id, { callId: next.id }, true)));
            if (previous) await this.end('unavailable');
            return errorResponse('对方正在通话', 409);
          }
        }
        this.call = next;
        if (next !== previous) {
          await this.state.storage.put('call', next);
          await this.state.storage.setAlarm(next.phase === 'ringing' ? next.createdAt + CALL_RING_MS : Math.min(next.createdAt + CALL_MAX_MS, Date.now() + 35_000));
        }
        if (action.type === 'start') {
          // 主叫发起的同时就把 ICE 配置预热到 DO 存储：对方接听时直接命中缓存，
          // 省掉接听后第一次调用 Cloudflare API 的 0.3~1.5 秒。
          if (previous === null) {
            const warm = this.cachedIceConfig().catch(() => null);
            this.state.waitUntil?.(warm);
          }
          await this.emit(next, 'call_invite', { users: access?.users ?? [] });
        }
        else if (action.type === 'accept' || action.type === 'restart') {
          if (next !== previous) {
            // 接听这一趟就把 ICE 配置带上：客户端拿到 negotiate 后可直接建 peer，
            // 不必再等一次 /ice 往返（这是 "接听后迟迟连不上" 的主要耗时）。
            let iceServers: unknown = null;
            try {
              // 首次生成要走 Cloudflare API，给它一个上限：超时就先让客户端用 STUN 建连，
              // 由 /ice 兜底，不能因为 TURN 慢把"接听"本身拖住。
              iceServers = await Promise.race([
                this.cachedIceConfig().then(config => config.iceServers),
                new Promise(resolve => setTimeout(() => resolve(null), 800)),
              ]);
            } catch { /* 失败不阻塞，客户端仍可走 /ice 兜底 */ }
            await this.emit(next, 'call_negotiate', iceServers ? { iceServers } : {});
          }
        }
        else if (action.type !== 'heartbeat') {
          const signal = action.type === 'ice'
            ? {
                type: 'ice',
                candidates: (action.candidates || (action.candidate ? [action.candidate] : [])).map(candidate => ({
                  candidate: candidate.candidate, sdpMid: candidate.sdpMid,
                  sdpMLineIndex: candidate.sdpMLineIndex, usernameFragment: candidate.usernameFragment
                }))
              }
            : { type: action.type, sdp: action.sdp };
          await this.emit(next, 'call_signal', { signal }, userId === next.callerId ? next.calleeId : next.callerId);
        }
        return Response.json({ ok: true, call: next });
      } catch (error) {
        if (error instanceof ApiError) return errorResponse(error.message, error.status);
        console.error('voice call action failed');
        return errorResponse('通话暂时不可用', 503);
      }
    });
  }
  async alarm() {
    await this.serial(async () => {
      await this.load();
      if (!this.call) return;
      try { await authorizeVoiceCall(this.env.DB, this.call.roomId, this.call.callerId); }
      catch { await this.end('unavailable'); return; }
      if (callExpired(this.call, Date.now())) await this.end(this.call.phase === 'accepted' && Date.now() >= this.call.createdAt + CALL_MAX_MS ? 'limit' : 'timeout');
      else await this.state.storage.setAlarm(Math.min(this.call.createdAt + CALL_MAX_MS, Date.now() + 35_000));
    });
  }
}
