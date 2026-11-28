import {
  CALL_RING_MS, CALL_ICE_BATCH_DELAY_MS, CALL_CONNECT_TIMEOUT_MS,
  CALL_RELAY_CONNECT_TIMEOUT_MS, CALL_ICE_RESTART_DELAY_MS,
  normalizeCallMode, type CallMode, type CallAction,
} from '../../../shared/voice-call.ts';
import { enterCallAudioSession, exitCallAudioSession, reassertCallAudioSession } from './audio-session.ts';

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
export type CallMicIssue = '' | 'blocked' | 'silent' | 'recovering';
export interface CallSnapshot {
  call: CallSession | null; phase: string; muted: boolean; route: string;
  needsPlay: boolean; duration: number; micIssue: CallMicIssue;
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
  // 部分安卓机型/老 iOS 会拒绝 audio 约束里的 channelCount 等字段，兜底再要一次最宽松的麦克风。
  getRelaxedMedia?: () => Promise<MediaStream>;
}

// 麦克风自检节奏：2s 采一次，连续 2 次发不出去就换一条新轨道，
// 连续 3 次电平为 0 才提示用户（安静房间也可能接近 0，必须给足观察窗口）。
const MIC_WATCH_INTERVAL_MS = 2_000;
const MIC_STALL_LIMIT = 2;
const MIC_SILENT_LIMIT = 3;
const MIC_SILENT_LEVEL = 0.0005;
// 移动网络抖动会连续触发 disconnected；每次 restart 都是完整重协商，
// 不加冷却会打成一串 restart，反而把已经建立的媒体通道拆掉。
const RESTART_COOLDOWN_MS = 2_500;
const MAX_RESTARTS = 5;

function createClientId(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
  // randomUUID 需要 Chrome 92 / iOS 15.4+，老安卓 WebView 只能自己拼。
  const bytes = new Uint8Array(16);
  if (typeof cryptoApi?.getRandomValues === 'function') cryptoApi.getRandomValues(bytes);
  else for (let index = 0; index < 16; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function createDefaultAudio(): HTMLAudioElement | null {
  if (typeof Audio === 'undefined' || !globalThis.document?.body) return null;
  const element = new Audio();
  // 移动浏览器只给已挂载的媒体元素播放远端流；display:none 在部分内核里会被判定为不可见，
  // 放到屏幕外 1px 更稳，也避免"接通了但听不到对方"。
  element.style.position = 'fixed';
  element.style.left = '-9999px';
  element.style.width = '1px';
  element.style.height = '1px';
  element.style.opacity = '0.01';
  element.style.pointerEvents = 'none';
  element.autoplay = true;
  element.setAttribute?.('playsinline', '');
  element.setAttribute?.('webkit-playsinline', '');
  element.setAttribute?.('aria-hidden', 'true');
  globalThis.document.body.appendChild(element);
  return element;
}

export function createVoiceCallClient({ api, userId, onChange, onError,
  getMedia = () => navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    video: false,
  }),
  getRelaxedMedia = () => navigator.mediaDevices.getUserMedia({ audio: true, video: false }),
  createPeer = config => new RTCPeerConnection(config),
  createAudio = createDefaultAudio,
  clientId = createClientId() }: CallClientOptions) {
  let call: CallSession | null = null;
  let peer: RTCPeerConnection | null = null;
  let stream: MediaStream | null = null;
  let audio: HTMLAudioElement | null = null;
  let remoteStream: MediaStream | null = null;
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
  let statsTimer: ReturnType<typeof setInterval>;
  let connectedAt = 0;
  let turnAvailable = false;
  let eventQueue = Promise.resolve();
  let actionQueue = Promise.resolve();
  let phase = 'idle';
  let muted = false;
  let route = '';
  let needsPlay = false;
  let micIssue: CallMicIssue = '';
  let lastSentBytes = 0;
  let stallSamples = 0;
  let silentSamples = 0;
  let zeroByteSamples = 0;
  let repairCount = 0;
  let repairPromise: Promise<void> | null = null;
  let lastRestartAt = 0;
  let restartCount = 0;
  let heartbeatMisses = 0;
  let gestureHandler: (() => void) | null = null;

  const change = () => onChange({ call, phase, muted, route, needsPlay, micIssue,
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
  function setMicIssue(next: CallMicIssue) {
    if (micIssue === next) return;
    micIssue = next; change();
  }
  // 音频元素提前建好并挂到文档：放到 ontrack 里才创建会让首帧声音再晚几十毫秒。
  function ensureAudio() {
    if (!audio) {
      try {
        audio = createAudio();
        if (audio) {
          audio.autoplay = true;
          audio.setAttribute?.('playsinline', '');
          audio.setAttribute?.('webkit-playsinline', '');
        }
      } catch {
        // 非浏览器环境（测试/SSR）没有 Audio 构造器，静默跳过。
        audio = null;
        return null;
      }
    }
    return audio;
  }
  // 移动端解锁后仍然可能因为切后台、来电打断而暂停；只要用户碰一下页面就补一次播放。
  function armGestureResume() {
    if (gestureHandler || !globalThis.document?.addEventListener) return;
    gestureHandler = () => {
      if (!needsPlay) { disarmGestureResume(); return; }
      void play();
    };
    globalThis.document.addEventListener('pointerdown', gestureHandler, { capture: true, passive: true });
    globalThis.document.addEventListener('keydown', gestureHandler, { capture: true, passive: true });
  }
  function disarmGestureResume() {
    if (!gestureHandler) return;
    globalThis.document?.removeEventListener?.('pointerdown', gestureHandler, { capture: true });
    globalThis.document?.removeEventListener?.('keydown', gestureHandler, { capture: true });
    gestureHandler = null;
  }
  function flushCandidates(rev = revision) {
    clearTimeout(candidateTimer);
    if (!pendingCandidates.length) return;
    const batch = pendingCandidates;
    pendingCandidates = [];
    void action('ice', { revision: rev, candidates: batch }).catch(error => {
      // 通话已结束时残留批次直接丢弃，不要反过来触发一次错误上抛。
      if (!call || error.status === 409 || error.status === 410) return;
      if (error.status >= 400 && error.status < 500) { void fail(error); return; }
      // 移动网络下超时/5xx 很常见：补发一次即可，不能因为一条候选把整通电话挂掉。
      setTimeout(() => {
        if (!call) return;
        void action('ice', { revision: rev, candidates: batch }).catch(() => {});
      }, 500);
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
  function stopWatchdog() {
    clearInterval(statsTimer);
    lastSentBytes = 0; stallSamples = 0; silentSamples = 0; zeroByteSamples = 0;
  }
  function closePeer() {
    clearTimeout(fallbackTimer);
    clearTimeout(recoverTimer);
    clearTimeout(candidateTimer);
    stopWatchdog();
    pendingCandidates = [];
    firstCandidateSent = false;
    if (peer) { peer.onicecandidate = null; peer.onconnectionstatechange = null; peer.ontrack = null; peer.close(); }
    peer = null;
    candidates = [];
    // 不要在这里清空 audio.srcObject：ICE restart 会新建 peer，新轨道到达前
    // 保留旧声音比瞬间静音更自然；真正的清理放在 reset()。
  }
  function releaseAudio() {
    disarmGestureResume();
    if (audio) {
      try { audio.pause(); audio.srcObject = null; audio.remove?.(); } catch { /* 忽略 */ }
    }
    audio = null;
    remoteStream = null;
  }
  function reset() {
    generation++;
    clearTimeout(ringTimer);
    clearInterval(heartbeat);
    clearInterval(clock);
    stopWatchdog();
    closePeer();
    releaseAudio();
    stream?.getTracks().forEach(track => { track.stop(); });
    stream = null;
    call = null;
    revision = 0;
    phase = 'idle';
    route = '';
    muted = false;
    connectedAt = 0;
    needsPlay = false;
    micIssue = '';
    zeroByteSamples = 0;
    repairCount = 0;
    lastRestartAt = 0;
    restartCount = 0;
    heartbeatMisses = 0;
    repairPromise = null;
    exitCallAudioSession();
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
  function stopMedia(media: MediaStream | null) {
    media?.getTracks?.().forEach(track => { track.stop(); });
  }
  // 真实移动设备上 audio 约束可能被拒（部分国产 ROM 会对 channelCount/采样率报错），
  // 这一层兜底让"能拿到麦克风"永远优先于"参数好看"。
  async function capture() {
    try {
      return await getMedia();
    } catch (error) {
      const recoverable = ['OverconstrainedError', 'NotSupportedError', 'TypeError', 'NotReadableError'];
      if (!recoverable.includes(error?.name)) throw error;
      return getRelaxedMedia();
    }
  }
  function watchLocalTrack(track: MediaStreamTrack, epoch: number) {
    if (!track) return;
    const guard = () => epoch === generation && Boolean(call);
    // 被其它 App 抢走麦克风时（安卓电话、iOS 录音）轨道会 mute/ended，
    // 这时只靠 UI 是看不出来的，必须自动换一条新轨道。
    track.onmute = () => { if (guard()) { setMicIssue('blocked'); void repairMic(); } };
    track.onunmute = () => { if (guard()) setMicIssue(''); };
    track.onended = () => { if (guard()) { setMicIssue('blocked'); void repairMic(); } };
  }
  // 麦克风授权（首次要等用户在弹窗点确认）与 TURN 能力查询并行，
  // 拨打/接听都少一个串行往返。
  async function prepareMedia(epoch: number, needsTurn: boolean) {
    enterCallAudioSession();
    const [config, media] = await Promise.all([api.callConfig(call.roomId), capture()]);
    if (epoch !== generation) {
      // 用户可在授权弹窗仍打开时取消，迟到的媒体流不能留在后台采集。
      stopMedia(media);
      return false;
    }
    turnAvailable = config.turnAvailable;
    if (needsTurn && !turnAvailable) {
      stopMedia(media);
      throw new Error('call.turnUnavailable');
    }
    // 播放提示音/远端声音都可能把会话切回 playback，拿到麦克风后再确认一次。
    reassertCallAudioSession();
    stream = media;
    const track = media.getAudioTracks?.()[0];
    if (!track || track.readyState === 'ended') {
      stopMedia(media);
      stream = null;
      throw new Error('call.noMicrophone');
    }
    watchLocalTrack(track, epoch);
    return true;
  }
  function startTimers() {
    clearTimeout(ringTimer);
    if (phase === 'calling') ringTimer = setTimeout(() => { void fail(new Error('call.noAnswer')); }, CALL_RING_MS);
    heartbeatMisses = 0;
    heartbeat = setInterval(() => {
      void action('heartbeat').then(() => { heartbeatMisses = 0; }).catch(error => {
        if (!call) return;
        // 手机进出电梯/切基站会丢一两次心跳，连续两次才判定真的断了，
        // 否则健康的通话会被一次网络抖动挂断。
        heartbeatMisses += 1;
        if (heartbeatMisses >= 2) void fail(error);
      });
    }, 25_000);
    clock = setInterval(change, 1000);
  }
  async function start(room, mode: CallMode) {
    if (call || room.kind !== 'dm' || room.isBlockedByMe) return;
    const epoch = ++generation;
    const forced = normalizeCallMode(mode);
    call = { callId: createClientId(), roomId: Number(room.id), callerId: userId,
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
  function localAudioTrack(): MediaStreamTrack | null {
    const list = stream?.getAudioTracks?.();
    if (list?.length) return list[0];
    const all = stream?.getTracks?.() || [];
    return all.find(track => track.kind === 'audio') || null;
  }
  // 换一条新采集的轨道挂到现有 sender 上：不重建连接、不重新协商，
  // 用户完全无感，这是"麦克风突然没声"能自愈的关键。
  function repairMic(current: RTCPeerConnection | null = peer) {
    if (!call || !current || repairPromise || repairCount >= 3) return repairPromise || Promise.resolve();
    repairCount += 1;
    const epoch = generation;
    repairPromise = (async () => {
      setMicIssue('recovering');
      try {
        const media = await capture();
        if (epoch !== generation || peer !== current) { stopMedia(media); return; }
        const track = media.getAudioTracks?.()[0] || media.getTracks?.().find(item => item.kind === 'audio');
        if (!track) { stopMedia(media); throw new Error('call.noMicrophone'); }
        track.enabled = !muted;
        watchLocalTrack(track, epoch);
        reassertCallAudioSession();
        const senders = current.getSenders?.() || [];
        const sender = senders.find(item => item.track?.kind === 'audio') || senders.find(item => !item.track);
        if (sender?.replaceTrack) await sender.replaceTrack(track);
        else current.addTrack(track, media);
        stream?.getAudioTracks?.().forEach(old => { if (old !== track) old.stop(); });
        stream = media;
        stallSamples = 0; silentSamples = 0; zeroByteSamples = 0; lastSentBytes = 0;
        setMicIssue('');
      } catch (error) {
        setMicIssue(error?.name === 'NotAllowedError' ? 'blocked' : 'silent');
      } finally {
        repairPromise = null;
      }
    })();
    return repairPromise;
  }
  // 采样本地发送侧的统计：bytesSent 停滞说明 RTP 断了，media-source 电平为 0
  // 说明采集端没声音（设备被占用/音频会话被顶掉）。
  async function sampleStats(current: RTCPeerConnection) {
    if (peer !== current || !call || phase !== 'connected') return;
    if (muted) { stallSamples = 0; silentSamples = 0; zeroByteSamples = 0; return; }
    let report: RTCStatsReport;
    try {
      if (!current.getStats) return;
      report = await current.getStats();
    } catch { return; }
    let bytes = 0;
    let level = 0;
    let hasLevel = false;
    report.forEach(entry => {
      if (entry.type === 'outbound-rtp' && (entry.kind === 'audio' || entry.mediaType === 'audio')) {
        bytes += Number(entry.bytesSent || 0);
      }
      if (entry.type === 'media-source' && (entry.kind === 'audio' || entry.mediaType === 'audio')) {
        if (typeof entry.audioLevel === 'number') { level = Math.max(level, entry.audioLevel); hasLevel = true; }
      }
    });
    if (bytes === 0) {
      // 一条 RTP 都没发出去：轨道看似 live，实际已经被系统掐掉。
      zeroByteSamples += 1;
      if (zeroByteSamples >= 3) {
        zeroByteSamples = 0;
        if (repairCount >= 3) setMicIssue('blocked');
        else void repairMic(current);
      }
      return;
    }
    zeroByteSamples = 0;
    if (bytes > 0) {
      if (lastSentBytes > 0 && bytes <= lastSentBytes) stallSamples += 1;
      else stallSamples = 0;
      lastSentBytes = bytes;
      if (stallSamples >= MIC_STALL_LIMIT) {
        stallSamples = 0;
        if (micIssue !== 'silent') void repairMic(current);
      }
    }
    if (!hasLevel) return;
    if (level < MIC_SILENT_LEVEL) {
      silentSamples += 1;
      if (silentSamples >= MIC_SILENT_LIMIT) setMicIssue('silent');
    } else {
      silentSamples = 0;
      if (micIssue === 'silent') setMicIssue('');
    }
  }
  function startWatchdog(current: RTCPeerConnection) {
    stopWatchdog();
    if (!current.getStats) return;
    statsTimer = setInterval(() => { void sampleStats(current); }, MIC_WATCH_INTERVAL_MS);
  }
  function connectionTimeout() {
    clearTimeout(fallbackTimer);
    fallbackTimer = setTimeout(() => {
      // 中继不通时没有 P2P 退路，直接报错让用户重试，比卡在"连接中"更诚实。
      void fail(new Error('call.connectionFailed'));
    }, call?.mode === 'relay' ? CALL_RELAY_CONNECT_TIMEOUT_MS : CALL_CONNECT_TIMEOUT_MS);
  }
  function requestRestart() {
    if (!call) return;
    const now = Date.now();
    if (now - lastRestartAt < RESTART_COOLDOWN_MS) return;
    lastRestartAt = now;
    restartCount += 1;
    if (restartCount > MAX_RESTARTS) { void fail(new Error('call.connectionFailed')); return; }
    void action('restart', { mode: normalizeCallMode(call.mode) }).catch(() => {});
  }
  // disconnected 常是短暂抖动，WebRTC 自己会恢复；给它一个短窗口，
  // 仍然不通就立刻重协商，而不是干等整个连接超时。
  function scheduleRecover(current: RTCPeerConnection, delay: number) {
    clearTimeout(recoverTimer);
    recoverTimer = setTimeout(() => {
      if (peer !== current || current.connectionState === 'connected') return;
      requestRestart();
    }, delay);
  }
  function attachRemote() {
    // 新建 peer 后 ontrack 一定会再来，但先把已有的远端流挂回去，
    // 避免 restart 窗口里"声音突然断一下"。
    const element = ensureAudio();
    if (!element || !remoteStream) return;
    const live = remoteStream.getTracks?.().some(track => track.readyState === 'live');
    if (!live) return;
    if (element.srcObject !== remoteStream) element.srcObject = remoteStream;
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
    // 新一轮协商等于新连接，允许重新尝试麦克风自愈。
    repairCount = 0;
    clearTimeout(ringTimer);
    // 固定 TURN：不保留 STUN/P2P 分支。服务端接听时已随 negotiate 下发凭据，
    // 只有旧服务端才需要再走一次 /ice 兜底。
    let iceServers = event.iceServers;
    if (!iceServers) {
      try {
        iceServers = (await api.callIce(call.roomId, call.callId, clientId)).iceServers;
      } catch {
        // 手机弱网第一次取凭据失败很常见，给一次重试再判定。
        await new Promise(resolve => setTimeout(resolve, 400));
        if (epoch !== generation || event.revision !== revision) return;
        iceServers = (await api.callIce(call.roomId, call.callId, clientId)).iceServers;
      }
    }
    if (epoch !== generation || event.revision !== revision) return;
    const current = createPeer({
      iceServers,
      // 只收集中继候选：少了主机/反射候选的探测，候选数量从十几条降到 1-2 条。
      iceTransportPolicy: 'relay',
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    peer = current;
    let track = localAudioTrack();
    if (!track) {
      // 极端竞态：接听动作的媒体还没就绪就收到了 negotiate，先补采集再建连，
      // 否则会建出一个只有收、没有发的单向连接（正是"对方听不到我"）。
      await repairMic(current);
      if (peer !== current) return;
      track = localAudioTrack();
    }
    if (track) {
      // repairMic 可能已经挂过一条轨道，重复 addTrack 会多出一条 m-line。
      const alreadySending = (current.getSenders?.() || []).some(sender => sender.track?.kind === 'audio');
      if (!alreadySending) {
        track.enabled = !muted;
        current.addTrack(track, stream);
      }
    }
    attachRemote();
    current.onicecandidate = e => {
      if (peer === current && e.candidate) queueCandidate(e.candidate.toJSON(), event.revision);
    };
    current.ontrack = e => {
      if (peer !== current) return;
      remoteStream = e.streams[0] || new MediaStream([e.track]);
      const element = ensureAudio();
      if (!element) return;
      element.srcObject = remoteStream;
      // 开始放远端声音后立刻把会话拉回"边放边录"，否则麦克风会被顶成静音。
      reassertCallAudioSession();
      const started = element.play?.();
      if (started && typeof started.then === 'function') {
        started.then(() => { needsPlay = false; disarmGestureResume(); change(); })
          .catch(() => { needsPlay = true; armGestureResume(); change(); });
      } else {
        needsPlay = false; change();
      }
    };
    current.onconnectionstatechange = () => {
      if (peer !== current) return;
      if (current.connectionState === 'connected') {
        clearTimeout(fallbackTimer);
        clearTimeout(recoverTimer);
        phase = 'connected';
        restartCount = 0;
        if (!connectedAt) connectedAt = Date.now();
        route = 'TURN';
        if (micIssue === 'recovering') micIssue = '';
        reassertCallAudioSession();
        change();
        startWatchdog(current);
        const element = audio;
        if (element?.paused) {
          const started = element.play?.();
          if (started && typeof started.then === 'function') {
            started.then(() => { needsPlay = false; change(); }).catch(() => { needsPlay = true; armGestureResume(); change(); });
          }
        }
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
      if (epoch !== generation) return;
      // 重协商推进后，旧 revision 的信令到达属于正常竞态，丢弃即可。
      if (typeof event.revision === 'number' && event.revision !== revision) return;
      return fail(error);
    });
    return eventQueue;
  }
  // 已固定 TURN，这个方法保留为"手动重连"：同模式 restart 即 ICE restart。
  async function switchMode(mode: CallMode) {
    if (!call || !['connecting', 'connected'].includes(phase)) return;
    const forced = normalizeCallMode(mode);
    if (!turnAvailable) { onError(new Error('call.turnUnavailable')); return; }
    clearTimeout(fallbackTimer);
    await action('restart', { mode: forced }).catch(fail);
  }
  // Inbox WebSocket 重连后调用：手机切后台/锁屏会静默断开 WS，
  // 期间错过的信令不会补发，这里主动把媒体通道拉回来。
  function recover() {
    if (!call) return;
    if (peer && peer.connectionState !== 'connected' && ['connecting', 'connected'].includes(phase)) {
      requestRestart();
      return;
    }
    if (phase === 'connected' && peer) {
      const element = audio;
      if (element?.paused) void play();
      void sampleStats(peer);
    }
  }
  function toggleMute() {
    muted = !muted;
    stream?.getAudioTracks().forEach(track => { track.enabled = !muted; });
    if (!muted) { stallSamples = 0; silentSamples = 0; zeroByteSamples = 0; lastSentBytes = 0; }
    change();
  }
  async function play() {
    try {
      await audio?.play();
      needsPlay = false; disarmGestureResume(); change();
    } catch {
      needsPlay = true; armGestureResume(); change();
      onError(new Error('call.playFailed'));
    }
  }
  return { start, accept, hangup, switchMode, receive, recover, toggleMute, play, reset };
}
