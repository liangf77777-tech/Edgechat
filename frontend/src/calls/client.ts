import {
  CALL_RING_MS, CALL_ICE_BATCH_DELAY_MS, CALL_CONNECT_TIMEOUT_MS,
  CALL_RELAY_CONNECT_TIMEOUT_MS, CALL_ICE_RESTART_DELAY_MS,
  normalizeCallMode, type CallMode, type CallAction,
} from '../../../shared/voice-call.ts';

interface CallSession {
  callId: string; roomId: number; callerId: number; calleeId: number; name: string;
  mode: CallMode; callerClient?: string; calleeClient?: string;
}
interface CallEvent extends CallSession {
  type: string; revision: number; expiresAt: number; reason?: string;
  users?: { id: number; name: string }[];
  iceServers?: RTCIceServer[];
  signal?: { type: 'offer' | 'answer' | 'ice'; sdp?: string; candidate?: RTCIceCandidateInit; candidates?: RTCIceCandidateInit[] };
}
export interface CallSnapshot {
  call: CallSession | null; phase: string; muted: boolean; route: string; needsPlay: boolean; duration: number;
}
interface CallApi {
  callConfig(roomId: number): Promise<{ turnAvailable: boolean }>;
  callAction(roomId: number, action: CallAction): Promise<unknown>;
  callIce(roomId: number, callId: string, clientId: string): Promise<{ iceServers: RTCIceServer[] }>;
}
interface CallClientOptions {
  api: CallApi; userId: number; onChange(state: CallSnapshot): void; onError(error: Error): void;
  getMedia?: () => Promise<MediaStream>; createPeer?: (config: RTCConfiguration) => RTCPeerConnection;
  createAudio?: () => HTMLAudioElement; clientId?: string;
}

export function createVoiceCallClient({ api, userId, onChange, onError,
  getMedia = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false }),
  createPeer = config => new RTCPeerConnection(config),
  createAudio = () => {
    const element = new Audio();
    // 部分移动浏览器只允许已挂载到文档的媒体元素播放远端流；
    // 隐藏挂载可避免"通话已接通但听不到对方声音"。
    element.style.display = 'none';
    globalThis.document?.body?.appendChild(element);
    return element;
  },
  clientId = crypto.randomUUID() }: CallClientOptions) {
  let call: CallSession | null = null;
  let peer: RTCPeerConnection | null = null;
  let stream: MediaStream | null = null;
  let audio: HTMLAudioElement | null = null;
  let generation = 0;
  let revision = 0;
  let candidates: RTCIceCandidateInit[] = [];
  let pendingCandidates: RTCIceCandidateInit[] = [];
  // 每轮 gathering 只在第一条候选上抢发，后续必须合批，否则又退化成一条一请求。
  let firstCandidateSent = false;
  let candidateTimer: ReturnType<typeof setTimeout>;
  let recoverTimer: ReturnType<typeof setTimeout>;
  let fallbackTimer: ReturnType<typeof setTimeout>;
  let ringTimer: ReturnType<typeof setTimeout>;
  let heartbeat: ReturnType<typeof setInterval>;
  let clock: ReturnType<typeof setInterval>;
  let connectedAt = 0;
  let turnAvailable = false;
  let eventQueue = Promise.resolve();
  let actionQueue = Promise.resolve();
  let phase = 'idle';
  let muted = false;
  let route = '';
  let needsPlay = false;
  const change = () => onChange({ call, phase, muted, route, needsPlay,
    duration: connectedAt ? Math.floor((Date.now() - connectedAt) / 1000) : 0 });
  const action = (type: string, extra: Partial<CallAction> = {}) => {
    if (!call) return Promise.reject(new Error('call.ended'));
    const roomId = call.roomId;
    const payload = { type, callId: call.callId, clientId, ...extra };
    const pending = actionQueue.then(() => api.callAction(roomId, payload)).catch(error => {
      // 重协商已推进时，旧候选/SDP 只需丢弃，不能把新连接一起挂断。
      if (['ice', 'offer', 'answer'].includes(type) && error.status === 409 && error.rawMessage === '通话协商已更新') return;
      throw error;
    });
    actionQueue = pending.catch(() => {});
    return pending;
  };
  // 音频元素提前建好并挂到文档：放到 ontrack 里才创建会让首帧声音再晚几十毫秒。
  function ensureAudio() {
    if (!audio) {
      try {
        audio = createAudio();
        audio.autoplay = true;
        audio.setAttribute?.('playsinline', '');
      } catch {
        // 非浏览器环境（测试/SSR）没有 Audio 构造器，静默跳过。
        audio = null;
        return null;
      }
    }
    return audio;
  }
  function flushCandidates(rev = revision) {
    clearTimeout(candidateTimer);
    if (!pendingCandidates.length) return;
    const batch = pendingCandidates;
    pendingCandidates = [];
    void action('ice', { revision: rev, candidates: batch }).catch(error => {
      // 通话已结束时残留批次直接丢弃，不要反过来触发一次错误上抛。
      if (!call || error.status === 409) return;
      void fail(error);
    });
  }
  function queueCandidate(candidate: RTCIceCandidateInit, rev: number) {
    // 一次 gathering 往往连出十几条候选；逐条 POST 会在信令队列里排成数秒，
    // 合批后通常 1-3 次请求就能发完。
    pendingCandidates.push(candidate);
    // 本轮第一条候选直接发：中继只有少量候选，等满 15ms 窗口纯属额外延迟。
    if (!firstCandidateSent) {
      firstCandidateSent = true;
      flushCandidates(rev);
      return;
    }
    if (pendingCandidates.length >= 8) flushCandidates(rev);
    else {
      clearTimeout(candidateTimer);
      candidateTimer = setTimeout(() => flushCandidates(rev), CALL_ICE_BATCH_DELAY_MS);
    }
  }
  function closePeer() {
    clearTimeout(fallbackTimer);
    clearTimeout(recoverTimer);
    clearTimeout(candidateTimer);
    pendingCandidates = [];
    firstCandidateSent = false;
    if (peer) { peer.onicecandidate = null; peer.onconnectionstatechange = null; peer.ontrack = null; peer.close(); }
    peer = null;
    candidates = [];
    if (audio) { audio.pause(); audio.srcObject = null; }
  }
  function reset() {
    generation++;
    clearTimeout(ringTimer);
    clearInterval(heartbeat);
    clearInterval(clock);
    closePeer();
    audio?.remove?.();
    audio = null;
    stream?.getTracks().forEach(track => { track.stop(); });
    stream = null;
    call = null;
    revision = 0;
    phase = 'idle';
    route = '';
    muted = false;
    connectedAt = 0;
    needsPlay = false;
    change();
  }
  async function hangup() {
    const pending = call ? action(userId !== call.callerId && !call.calleeClient ? 'reject' : 'hangup') : Promise.resolve();
    reset();
    await pending.catch(() => {});
  }
  async function fail(error) {
    onError(error);
    await hangup();
  }
  // 麦克风授权（首次要等用户在弹窗点确认）与 TURN 能力查询并行，
  // 拨打/接听都少一个串行往返。
  async function prepareMedia(epoch: number, needsTurn: boolean) {
    const [config, media] = await Promise.all([api.callConfig(call.roomId), getMedia()]);
    if (epoch !== generation) {
      // 用户可在授权弹窗仍打开时取消，迟到的媒体流不能留在后台采集。
      media.getTracks().forEach(track => { track.stop(); });
      return false;
    }
    turnAvailable = config.turnAvailable;
    if (needsTurn && !turnAvailable) {
      media.getTracks().forEach(track => { track.stop(); });
      throw new Error('call.turnUnavailable');
    }
    stream = media;
    return true;
  }
  function startTimers() {
    clearTimeout(ringTimer);
    if (phase === 'calling') ringTimer = setTimeout(() => { void fail(new Error('call.noAnswer')); }, CALL_RING_MS);
    heartbeat = setInterval(() => { void action('heartbeat').catch(fail); }, 25_000);
    clock = setInterval(change, 1000);
  }
  async function start(room, mode: CallMode) {
    if (call || room.kind !== 'dm' || room.isBlockedByMe) return;
    const epoch = ++generation;
    const forced = normalizeCallMode(mode);
    call = { callId: crypto.randomUUID(), roomId: Number(room.id), callerId: userId,
      calleeId: room.otherUser.id, name: room.otherUser.displayName || room.otherUser.username || room.name, mode: forced };
    phase = 'permission'; change();
    ensureAudio();
    try {
      if (!await prepareMedia(epoch, true)) return;
      phase = 'calling'; change();
      await action('start', { mode: forced });
      if (epoch === generation) startTimers();
    } catch (error) { if (epoch === generation) await fail(error); }
  }
  async function accept(mode: CallMode) {
    if (phase !== 'incoming') return;
    const epoch = generation;
    phase = 'permission'; change();
    ensureAudio();
    try {
      if (!await prepareMedia(epoch, true)) return;
      call.mode = normalizeCallMode(mode);
      phase = 'connecting'; change();
      await action('accept', { mode: call.mode });
      if (epoch === generation) startTimers();
    } catch (error) { if (epoch === generation) await fail(error); }
  }
  // 已固定 TURN，这个方法保留为"手动重连"：同模式 restart 即 ICE restart。
  async function switchMode(mode: CallMode) {
    if (!call || !['connecting', 'connected'].includes(phase)) return;
    const forced = normalizeCallMode(mode);
    if (!turnAvailable) { onError(new Error('call.turnUnavailable')); return; }
    clearTimeout(fallbackTimer);
    await action('restart', { mode: forced }).catch(fail);
  }
  function connectionTimeout() {
    clearTimeout(fallbackTimer);
    fallbackTimer = setTimeout(() => {
      // 中继不通时没有 P2P 退路，直接报错让用户重试，比卡在"连接中"更诚实。
      void fail(new Error('call.connectionFailed'));
    }, call?.mode === 'relay' ? CALL_RELAY_CONNECT_TIMEOUT_MS : CALL_CONNECT_TIMEOUT_MS);
  }
  // disconnected 常是短暂抖动，WebRTC 自己会恢复；给它一个短窗口，
  // 仍然不通就立刻降级/重协商，而不是干等整个连接超时。
  function scheduleRecover(current: RTCPeerConnection, delay: number) {
    clearTimeout(recoverTimer);
    recoverTimer = setTimeout(() => {
      if (peer !== current || current.connectionState === 'connected') return;
      if (call) void action('restart', { mode: normalizeCallMode(call.mode) }).catch(() => {});
    }, delay);
  }
  async function negotiate(event: CallEvent) {
    if (event.revision <= revision) return;
    const epoch = generation;
    closePeer();
    revision = event.revision;
    call.mode = event.mode;
    call.callerClient = event.callerClient;
    call.calleeClient = event.calleeClient;
    phase = 'connecting'; route = ''; change();
    clearTimeout(ringTimer);
    // 固定 TURN：不保留 STUN/P2P 分支。服务端接听时已随 negotiate 下发凭据，
    // 只有旧服务端才需要再走一次 /ice 兜底。
    const iceServers = event.iceServers
      || (await api.callIce(call.roomId, call.callId, clientId)).iceServers;
    if (epoch !== generation || event.revision !== revision) return;
    if (epoch !== generation) return;
    const current = createPeer({
      iceServers,
      // 只收集中继候选：少了主机/反射候选的探测，候选数量从十几条降到 1-2 条。
      iceTransportPolicy: 'relay',
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    peer = current;
    stream.getTracks().forEach(track => { current.addTrack(track, stream); });
    current.onicecandidate = e => {
      if (peer === current && e.candidate) queueCandidate(e.candidate.toJSON(), event.revision);
    };
    current.ontrack = e => {
      if (peer !== current) return;
      const element = ensureAudio();
      if (!element) return;
      element.srcObject = e.streams[0] || new MediaStream([e.track]);
      void element.play().catch(() => { needsPlay = true; change(); });
    };
    current.onconnectionstatechange = () => {
      if (peer !== current) return;
      if (current.connectionState === 'connected') {
        clearTimeout(fallbackTimer);
        clearTimeout(recoverTimer);
        phase = 'connected';
        if (!connectedAt) connectedAt = Date.now();
        route = 'TURN'; change();
      } else if (current.connectionState === 'failed') {
        phase = 'connecting'; change(); scheduleRecover(current, 0);
      } else if (current.connectionState === 'disconnected') {
        phase = 'connecting'; change(); scheduleRecover(current, CALL_ICE_RESTART_DELAY_MS);
      }
    };
    connectionTimeout();
    if (userId === call.callerId) {
      await current.setLocalDescription(await current.createOffer());
      if (peer === current) await action('offer', { revision, sdp: current.localDescription.sdp });
    }
  }
  async function handleEvent(event: CallEvent) {
    if (event.type === 'call_invite') {
      if (event.calleeId !== userId || event.expiresAt <= Date.now()) return;
      if (call) {
        if (call.callId !== event.callId) {
          await api.callAction(event.roomId, { type: 'reject', callId: event.callId, clientId });
        }
        return;
      }
      generation++;
      call = { ...event, name: event.users?.find(user => user.id === event.callerId)?.name || '' };
      phase = 'incoming'; change();
      ringTimer = setTimeout(reset, Math.max(0, event.expiresAt - Date.now()));
      return;
    }
    if (!call || event.callId !== call.callId) return;
    if (event.type === 'call_ended') {
      if (event.reason === 'rejected') onError(new Error('call.rejected'));
      if (event.reason === 'timeout') onError(new Error('call.noAnswer'));
      if (event.reason === 'limit') onError(new Error('call.limit'));
      reset(); return;
    }
    if (event.type === 'call_negotiate') {
      if ((userId === event.callerId ? event.callerClient : event.calleeClient) !== clientId) { reset(); return; }
      await negotiate(event); return;
    }
    if (event.type !== 'call_signal' || !peer || event.revision !== revision) return;
    const signal = event.signal;
    const current = peer;
    if (signal.type === 'ice') {
      const batch = signal.candidates?.length ? signal.candidates : (signal.candidate ? [signal.candidate] : []);
      for (const candidate of batch) {
        try {
          if (current.remoteDescription) await current.addIceCandidate(candidate);
          else candidates.push(candidate);
        } catch { /* 单条重复/过期候选不影响其余候选 */ }
      }
      return;
    }
    await current.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
    if (peer !== current) return;
    for (const candidate of candidates) await current.addIceCandidate(candidate);
    candidates = [];
    if (signal.type === 'offer') {
      const answer = await current.createAnswer();
      if (peer !== current) return;
      await current.setLocalDescription(answer);
      if (peer === current) await action('answer', { revision, sdp: current.localDescription.sdp });
    }
  }
  function receive(event: CallEvent) {
    const epoch = generation;
    eventQueue = eventQueue.then(() => handleEvent(event)).catch(error => {
      if (epoch === generation) return fail(error);
    });
    return eventQueue;
  }
  function toggleMute() {
    muted = !muted;
    stream?.getAudioTracks().forEach(track => { track.enabled = !muted; }); change();
  }
  async function play() {
    try { await audio?.play(); needsPlay = false; change(); }
    catch { onError(new Error('call.playFailed')); }
  }
  return { start, accept, hangup, switchMode, receive, toggleMute, play, reset };
}
