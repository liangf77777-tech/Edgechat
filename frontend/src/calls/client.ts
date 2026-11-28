import {
  CALL_RING_MS, CALL_ICE_BATCH_DELAY_MS, CALL_CONNECT_TIMEOUT_MS,
  CALL_RELAY_CONNECT_TIMEOUT_MS, CALL_DIRECT_CONNECT_TIMEOUT_MS, CALL_ICE_RESTART_DELAY_MS,
  CALL_INBAND_RESTART_LIMIT, CALL_OPUS_FMTP, CALL_OPUS_PTIME, CALL_JITTER_BUFFER_TARGET_MS,
  CALL_MAX_AUDIO_BITRATE, normalizeCallMode, type CallMode, type CallAction,
} from '../../../shared/voice-call.ts';
import { enterCallAudioSession, exitCallAudioSession, reassertCallAudioSession } from './audio-session.ts';
import { createRemoteAudio } from './remote-audio.ts';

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
// 接收侧状态：waiting = 连接上了但对方 RTP 还没到，silent = 多次重协商后仍未收到。
export type CallRxIssue = '' | 'waiting' | 'silent';
export interface CallSnapshot {
  call: CallSession | null; phase: string; muted: boolean; route: string;
  needsPlay: boolean; duration: number; micIssue: CallMicIssue; rxIssue: CallRxIssue;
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
// 移动网络抖动会连续触发 disconnected；每次重连都要花时间，
// 不加冷却会打成一串重连，反而把已经建立的媒体通道拆掉。
const RESTART_COOLDOWN_MS = 1_500;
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

/**
 * 把 SDP 里的 opus 调到"语音档"：
 * - useinbandfec=1  带内 FEC，丢包时用前一个包冗余重建，移动网络最有效的一项
 * - usedtx=0        关闭静音不连续发送，避免对方听到"忽有忽无"的断续感
 * - stereo=0        语音不需要立体声，省一半码率
 * - maxaveragebitrate=32000  语音清晰度足够，弱网下不会把上行塞满造成排队抖动
 * - a=ptime:20      20ms 打包，兼顾延迟与包头开销
 * 两端都是本应用，参数一致，不会产生协商不一致。
 */
export function preferSpeechProfile(sdp: string): string {
  if (typeof sdp !== 'string' || !sdp.startsWith('v=0')) return sdp;
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r\n|\n/);
  const opus = new Set<string>();
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/\d+)?/i.exec(line);
    if (match) opus.add(match[1]);
  }
  if (!opus.size) return sdp;
  const wanted = new Map<string, string>();
  for (const item of CALL_OPUS_FMTP) {
    const [key, value] = item.split('=');
    wanted.set(key, value ?? '');
  }
  let hasPtime = false;
  const out = lines.map(line => {
    if (/^a=ptime:/i.test(line)) {
      hasPtime = true;
      return `a=ptime:${CALL_OPUS_PTIME}`;
    }
    const match = /^a=fmtp:(\d+)\s*(.*)$/i.exec(line);
    if (!match || !opus.has(match[1])) return line;
    const params = new Map<string, string>();
    for (const part of match[2].split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const [key, value = ''] = trimmed.split('=');
      params.set(key, value);
    }
    for (const [key, value] of wanted) params.set(key, value);
    const merged = [...params].map(([key, value]) => (value ? `${key}=${value}` : key)).join(';');
    return `a=fmtp:${match[1]} ${merged}`;
  });
  if (!hasPtime) {
    const index = out.findIndex(line => /^m=audio\s/i.test(line));
    if (index >= 0) out.splice(index + 1, 0, `a=ptime:${CALL_OPUS_PTIME}`);
  }
  return out.join(newline);
}

/**
 * 从 getStats 的 candidate-pair 判断媒体实际走的是直连还是中继。
 * 只连上不代表走直连：ICE 可能选了 relay 候选对。用户看到的 "P2P / TURN" 必须是真的。
 */
export function selectedRoute(report: RTCStatsReport | Map<string, any> | null | undefined): string {
  if (!report || typeof (report as any).forEach !== 'function') return '';
  const entries: any[] = [];
  (report as any).forEach((entry: any) => { if (entry) entries.push(entry); });
  const locals = new Map<string, any>();
  const remotes = new Map<string, any>();
  for (const entry of entries) {
    if (entry.type === 'local-candidate') locals.set(entry.id, entry);
    else if (entry.type === 'remote-candidate') remotes.set(entry.id, entry);
  }
  let pair: any = null;
  for (const entry of entries) {
    if (entry.type !== 'candidate-pair') continue;
    if (entry.state === 'succeeded' && entry.nominated) { pair = entry; break; }
    if (!pair && (entry.selected || entry.state === 'succeeded')) pair = entry;
  }
  if (!pair) return '';
  const local = locals.get(pair.localCandidateId);
  const remote = remotes.get(pair.remoteCandidateId);
  const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
  return relay ? 'TURN' : 'P2P';
}

export function createVoiceCallClient({ api, userId, onChange, onError,
  getMedia = () => navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    video: false,
  }),
  getRelaxedMedia = () => navigator.mediaDevices.getUserMedia({ audio: true, video: false }),
  createPeer = config => new RTCPeerConnection(config),
  createAudio,
  clientId = createClientId() }: CallClientOptions) {
  let call: CallSession | null = null;
  let peer: RTCPeerConnection | null = null;
  let stream: MediaStream | null = null;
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
  let rxIssue: CallRxIssue = '';
  let inboundSeen = false;
  let rxSamples = 0;
  let rxRestarts = 0;
  let lastSentBytes = 0;
  let stallSamples = 0;
  let silentSamples = 0;
  let zeroByteSamples = 0;
  let repairCount = 0;
  let repairPromise: Promise<void> | null = null;
  let lastRestartAt = 0;
  let restartCount = 0;
  let inbandCount = 0;
  let timeoutStage = 0;
  let heartbeatMisses = 0;
  let lastTuneAt = 0;

  // 远端播放器由 remote-audio 统一管理：手势内预热、守护续播、失败上报。
  const remoteAudio = createRemoteAudio({ createAudio });
  const change = () => onChange({ call, phase, muted, route, needsPlay, micIssue, rxIssue,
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
    // 本轮第一条候选直接发：直连候选先到就先尝试，等满 15ms 窗口纯属额外延迟。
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
    if (peer) {
      peer.onicecandidate = null; peer.onconnectionstatechange = null;
      peer.oniceconnectionstatechange = null; peer.ontrack = null;
      peer.onicegatheringstatechange = null;
      peer.close();
    }
    peer = null;
    candidates = [];
    // 不要在这里清空 audio.srcObject：ICE restart 会新建 peer，新轨道到达前
    // 保留旧声音比瞬间静音更自然；真正的清理放在 reset()。
  }
  function releaseAudio() {
    // 只解绑，不销毁播放器：销毁后再打第二通电话会没有远端声音。
    remoteAudio.detach();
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
    rxIssue = '';
    inboundSeen = false;
    rxSamples = 0;
    rxRestarts = 0;
    zeroByteSamples = 0;
    repairCount = 0;
    lastRestartAt = 0;
    restartCount = 0;
    inbandCount = 0;
    timeoutStage = 0;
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
  // 麦克风授权（首次要等用户在弹窗点确认）与 ICE 能力查询并行，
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
    // 只有显式要求中继且中继确实不可用时才拒绝；直连不需要中继凭据。
    if (needsTurn && !turnAvailable && normalizeCallMode(call.mode) === 'relay') {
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
    // 必须在点击的同一任务里：给远端播放器登记播放许可，否则安卓会静默拒绝远端流。
    remoteAudio.unlock();
    try {
      if (!await prepareMedia(epoch, forced === 'relay')) return;
      phase = 'calling'; change();
      await action('start', { mode: forced });
      if (epoch === generation) startTimers();
    } catch (error) { if (epoch === generation) await fail(error); }
  }
  async function accept(mode: CallMode) {
    if (phase !== 'incoming') return;
    const epoch = generation;
    phase = 'permission'; change();
    remoteAudio.unlock();
    try {
      const forced = normalizeCallMode(mode);
      if (!await prepareMedia(epoch, forced === 'relay')) return;
      call.mode = forced;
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
  // 发送侧参数：语音档码率上限 + 高优先级，弱网下浏览器会优先保音频而不是排队。
  async function tuneSender(current: RTCPeerConnection, sender?: RTCRtpSender | null) {
    const target = sender || (current.getSenders?.() || []).find(item => item?.track?.kind === 'audio');
    if (!target?.getParameters || !target?.setParameters) return;
    try {
      const params = target.getParameters();
      if (!params) return;
      if (!Array.isArray(params.encodings) || !params.encodings.length) params.encodings = [{} as RTCRtpEncodingParameters];
      const encoding = params.encodings[0];
      encoding.maxBitrate = CALL_MAX_AUDIO_BITRATE;
      // dtx/priority 在不同内核上支持度不同，逐项赋值失败不影响其它项。
      try { encoding.priority = 'high'; } catch { /* 忽略 */ }
      try { (encoding as any).networkPriority = 'high'; } catch { /* 忽略 */ }
      try { (encoding as any).dtx = 'disabled'; } catch { /* 忽略 */ }
      await target.setParameters(params);
      lastTuneAt = Date.now();
    } catch { /* 老浏览器不支持 setParameters 时不阻断通话 */ }
  }
  // 接收侧：抖动缓冲目标值。太小在移动网络下会卡顿，太大延迟明显。
  function tuneReceiver(receiver: RTCRtpReceiver | undefined) {
    if (!receiver) return;
    try { (receiver as any).jitterBufferTarget = CALL_JITTER_BUFFER_TARGET_MS; } catch { /* 忽略 */ }
    // Safari 走的是秒为单位的 playoutDelayHint。
    try { (receiver as any).playoutDelayHint = CALL_JITTER_BUFFER_TARGET_MS / 1000; } catch { /* 忽略 */ }
  }
  function tunePeer(current: RTCPeerConnection, mode: 'sender' | 'receiver' | 'all' = 'all') {
    if (mode !== 'receiver') for (const sender of current.getSenders?.() || []) void tuneSender(current, sender);
    if (mode !== 'sender') for (const receiver of current.getReceivers?.() || []) tuneReceiver(receiver);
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
        void tuneSender(current, sender);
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
  // 接收侧看门狗：连接上了但 inbound-rtp 一直是 0，说明对方的声音根本没到本机。
  // 只看 connectionState 是看不出来的（它只代表 ICE/DTLS 通了），这正是
  // "拨通了、对方在说话、自己一点声音都没有" 的典型形态。
  function trackInbound(received: number) {
    if (received > 0) {
      inboundSeen = true;
      rxSamples = 0;
      if (rxIssue) { rxIssue = ''; change(); }
      return;
    }
    if (inboundSeen) return;
    rxSamples += 1;
    // 2s 采一次：8s 没有任何 RTP 就先重协商，20s 还没到才判定为持续异常。
    if (rxSamples === 4) {
      if (rxIssue !== 'waiting') { rxIssue = 'waiting'; change(); }
      if (rxRestarts < 2) { rxRestarts += 1; requestRestart(); }
    } else if (rxSamples >= 10 && rxIssue !== 'silent') {
      rxIssue = 'silent'; change();
    }
  }
  async function sampleStats(current: RTCPeerConnection) {
    if (peer !== current || !call || phase !== 'connected') return;
    let report: RTCStatsReport;
    try {
      if (!current.getStats) return;
      report = await current.getStats();
    } catch { return; }
    if (peer !== current) return;
    let bytes = 0;
    let received = 0;
    let level = 0;
    let hasLevel = false;
    let loss = 0;
    report.forEach(entry => {
      const isAudio = entry.kind === 'audio' || entry.mediaType === 'audio';
      if (entry.type === 'outbound-rtp' && isAudio) bytes += Number(entry.bytesSent || 0);
      if (entry.type === 'inbound-rtp' && isAudio) {
        received += Number(entry.bytesReceived || 0);
        loss += Number(entry.packetsLost || 0);
      }
      if (entry.type === 'media-source' && isAudio && typeof entry.audioLevel === 'number') {
        level = Math.max(level, entry.audioLevel); hasLevel = true;
      }
    });
    // 实际路由（P2P / TURN）只能从候选对上读，连上不等于直连。
    const nextRoute = selectedRoute(report);
    if (nextRoute && nextRoute !== route) { route = nextRoute; change(); }
    // 丢包持续偏高时降低发送码率，宁可音质略降也不要卡成一串。
    if (loss > 0 && Date.now() - lastTuneAt > 20_000) {
      void tuneSender(current);
    }
    // 接收与播放状态不依赖本地是否静音，必须在 muted 早退之前处理。
    trackInbound(received);
    syncPlayback();
    if (muted) { stallSamples = 0; silentSamples = 0; zeroByteSamples = 0; return; }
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
  // 连接窗口：直连优先，窗口用完自动降级中继，而不是把已拨通的电话挂掉。
  function connectionTimeout() {
    clearTimeout(fallbackTimer);
    if (!call) return;
    const relay = normalizeCallMode(call.mode) === 'relay';
    const wait = relay ? CALL_RELAY_CONNECT_TIMEOUT_MS
      : timeoutStage === 0 ? CALL_DIRECT_CONNECT_TIMEOUT_MS : CALL_CONNECT_TIMEOUT_MS;
    fallbackTimer = setTimeout(() => {
      if (!call || peer?.connectionState === 'connected') return;
      if (!relay && turnAvailable && timeoutStage === 0) {
        timeoutStage = 1;
        // 只有主叫发起降级：两边同时 restart 会让 revision 连跳两次，多一轮打断。
        if (userId === call.callerId) {
          call.mode = 'relay'; change();
          void action('restart', { mode: 'relay' }).catch(error => void fail(error));
        }
        // 给对端足够的时间收到 negotiate 再重建，不要抢先挂断。
        connectionTimeout();
        return;
      }
      void fail(new Error('call.connectionFailed'));
    }, wait);
  }
  // in-band ICE restart：在原 PeerConnection 上重新协商 ICE，媒体通道不拆，
  // 声音最多顿几十毫秒。这是"移动网络下通话一卡就断"的关键修复点。
  async function inbandRestart(): Promise<boolean> {
    const current = peer;
    if (!call || !current) return false;
    // have-local-offer / have-remote-offer 期间再发 offer 会产生 glare，等对方回答即可。
    if (current.signalingState && current.signalingState !== 'stable') return false;
    if (!current.createOffer || !current.setLocalDescription) return false;
    const epoch = generation;
    try {
      const offer = await current.createOffer({ iceRestart: true } as RTCOfferOptions);
      if (peer !== current || epoch !== generation) return false;
      const sdp = preferSpeechProfile(offer.sdp || '');
      await current.setLocalDescription({ type: 'offer', sdp });
      if (peer !== current) return false;
      await action('offer', { revision, sdp });
      return true;
    } catch {
      return false;
    }
  }
  function hardRestart() {
    if (!call) return;
    restartCount += 1;
    if (restartCount > MAX_RESTARTS) { void fail(new Error('call.connectionFailed')); return; }
    void action('restart', { mode: normalizeCallMode(call.mode) }).catch(() => {});
  }
  function requestRestart() {
    if (!call) return;
    const now = Date.now();
    if (now - lastRestartAt < RESTART_COOLDOWN_MS) return;
    lastRestartAt = now;
    // 先试无损的 in-band restart，连续失败才升级为完整重协商（会短暂断音）。
    if (inbandCount < CALL_INBAND_RESTART_LIMIT) {
      inbandCount += 1;
      void inbandRestart().then(ok => { if (!ok) hardRestart(); });
      return;
    }
    hardRestart();
  }
  // disconnected 常是短暂抖动，WebRTC 自己会恢复；给它一个短窗口，
  // 仍然不通就立刻在原连接上做 ICE restart，而不是干等整个连接超时。
  function scheduleRecover(current: RTCPeerConnection, delay: number) {
    clearTimeout(recoverTimer);
    recoverTimer = setTimeout(() => {
      if (peer !== current) return;
      if (current.connectionState === 'connected') return;
      requestRestart();
    }, delay);
  }
  function attachRemote() {
    // 新建 peer 后 ontrack 一定会再来，但先把已有的远端流挂回去，
    // 避免 restart 窗口里"声音突然断一下"。
    if (!remoteStream) return;
    const live = remoteStream.getTracks?.().some(track => track.readyState === 'live');
    if (!live) return;
    remoteAudio.attach(remoteStream);
  }
  // play() 失败不再当成致命错误：远端声音放不出来时通话本身是好的，
  // 直接把"点击开启声音"交给 UI，比挂断电话好得多。
  function syncPlayback() {
    const status = remoteAudio.status();
    const blocked = status.blocked;
    if (blocked !== needsPlay) { needsPlay = blocked; change(); }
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
    // 新一轮协商等于新连接，允许重新尝试麦克风自愈与 in-band 重连次数。
    repairCount = 0;
    inbandCount = 0;
    timeoutStage = 0;
    inboundSeen = false;
    rxSamples = 0;
    clearTimeout(ringTimer);
    // 服务端在接听时已随 negotiate 下发 ICE 配置（STUN + TURN）。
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
    const relayOnly = normalizeCallMode(call.mode) === 'relay';
    const current = createPeer({
      iceServers,
      // 直连优先：主机/反射/中继候选一起收，浏览器自己挑最优路径。
      // 只有显式选了"中继"才限制成 relay，用来兜对称 NAT / 封 UDP 的网络。
      iceTransportPolicy: relayOnly ? 'relay' : 'all',
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      // 预生成候选池，接听瞬间就能用，少一次 gathering 的 0.3-1s。
      iceCandidatePoolSize: relayOnly ? 0 : 4,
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
    tunePeer(current);
    attachRemote();
    current.onicecandidate = e => {
      if (peer === current && e.candidate) queueCandidate(e.candidate.toJSON(), event.revision);
    };
    // gathering 结束立刻把最后一批候选推出去，别等 15ms 定时器留下尾巴。
    current.onicegatheringstatechange = () => {
      if (peer === current && current.iceGatheringState === 'complete') flushCandidates(event.revision);
    };
    current.ontrack = e => {
      if (peer !== current) return;
      remoteStream = e.streams[0] || new MediaStream([e.track]);
      tuneReceiver(e.receiver);
      // 远端流一到就挂上播放器；attach 内部会重试并启动守护续播。
      remoteAudio.attach(remoteStream);
      // 开始放远端声音后立刻把会话拉回"边放边录"，否则麦克风会被顶成静音。
      reassertCallAudioSession();
      needsPlay = false;
      change();
      // 播放被策略拦住时 paused 会一直是 true，稍后再确认一次并提示用户。
      setTimeout(() => { if (peer === current) syncPlayback(); }, 600);
    };
    current.onconnectionstatechange = () => {
      if (peer !== current) return;
      if (current.connectionState === 'connected') {
        clearTimeout(fallbackTimer);
        clearTimeout(recoverTimer);
        phase = 'connected';
        restartCount = 0;
        inbandCount = 0;
        if (!connectedAt) connectedAt = Date.now();
        // 强制中继时一定是 TURN；直连模式先按中继标记，等 stats 读出候选对再纠正。
        route = normalizeCallMode(call.mode) === 'relay' ? 'TURN' : '';
        if (micIssue === 'recovering') micIssue = '';
        reassertCallAudioSession();
        change();
        startWatchdog(current);
        remoteAudio.ensurePlaying();
        setTimeout(() => { if (peer === current) { syncPlayback(); void sampleStats(current); } }, 300);
      } else if (current.connectionState === 'failed') {
        // failed 已经无法自愈，必须重新协商。
        if (phase !== 'connecting') { phase = 'connecting'; change(); }
        scheduleRecover(current, 0);
      } else if (current.connectionState === 'disconnected') {
        // 关键：disconnected 时不要改 phase。移动网络一秒的抖动很常见，
        // 一抖就显示"连接中"会让用户以为断了，实际上声音还在。
        scheduleRecover(current, CALL_ICE_RESTART_DELAY_MS);
      }
    };
    // 部分浏览器 ICE 状态比连接状态更早给出失败信号，两个都监听。
    current.oniceconnectionstatechange = () => {
      if (peer !== current) return;
      if (current.iceConnectionState === 'failed') scheduleRecover(current, 0);
    };
    connectionTimeout();
    if (userId === call.callerId) {
      const offer = await current.createOffer();
      if (peer !== current) return;
      const sdp = preferSpeechProfile(offer.sdp || '');
      await current.setLocalDescription({ type: 'offer', sdp });
      if (peer === current) await action('offer', { revision, sdp });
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
    // 双向 in-band restart 可能撞车（双方同时发 offer）。此时由本地让路：
    // 回滚自己的本地 offer，应答对方的，避免协商死在 glare 上。
    if (signal.type === 'offer' && (current.signalingState as string) === 'have-local-offer') {
      try { await current.setLocalDescription({ type: 'rollback' } as RTCSessionDescriptionInit); } catch { /* 老内核不支持回滚，直接覆盖 */ }
    }
    await current.setRemoteDescription({ type: signal.type, sdp: preferSpeechProfile(signal.sdp || '') });
    if (peer !== current) return;
    for (const candidate of candidates) await current.addIceCandidate(candidate);
    candidates = [];
    if (signal.type === 'offer') {
      const answer = await current.createAnswer();
      if (peer !== current) return;
      const sdp = preferSpeechProfile(answer.sdp || '');
      await current.setLocalDescription({ type: 'answer', sdp });
      if (peer === current) await action('answer', { revision, sdp });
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
  // 手动切连接方式：切中继用于"直连被网络策略封掉"的场景。
  async function switchMode(mode: CallMode) {
    if (!call || !['connecting', 'connected'].includes(phase)) return;
    const forced = normalizeCallMode(mode);
    if (forced === 'relay' && !turnAvailable) { onError(new Error('call.turnUnavailable')); return; }
    clearTimeout(fallbackTimer);
    await action('restart', { mode: forced }).catch(fail);
  }
  // Inbox WebSocket 重连后调用：手机切后台/锁屏会静默断开 WS，
  // 期间错过的信令不会补发，这里主动把媒体通道拉回来。
  function recover() {
    if (!call || !peer) return;
    if (!['connecting', 'connected'].includes(phase)) return;
    const state = (peer.connectionState || '') as string;
    if (state && state !== 'connected' && state !== 'connecting') {
      requestRestart();
      return;
    }
    remoteAudio.ensurePlaying();
    syncPlayback();
    void sampleStats(peer);
    // 连着但一直没有入站 RTP（切后台被系统掐流）也补一次无损重连。
    if (phase === 'connected' && rxIssue === 'silent') requestRestart();
  }
  function toggleMute() {
    muted = !muted;
    stream?.getAudioTracks().forEach(track => { track.enabled = !muted; });
    if (!muted) { stallSamples = 0; silentSamples = 0; zeroByteSamples = 0; lastSentBytes = 0; }
    change();
  }
  // 用户点了"开启声音"：这次 play() 落在手势里，浏览器一定会放行。
  // 仍然不行就把播放器摊开成可见控件，让用户按系统播放键。
  async function play() {
    remoteAudio.ensurePlaying();
    await new Promise(resolve => setTimeout(resolve, 300));
    syncPlayback();
    if (needsPlay) remoteAudio.expose();
  }
  // 网络切换（Wi-Fi ↔ 蜂窝、断网恢复）时立刻重建媒体路径，
  // 不等浏览器把旧候选耗到超时——那通常要 10-30 秒，用户早就以为掉线了。
  function onNetworkChange() {
    if (!call || !peer) return;
    if (!['connecting', 'connected'].includes(phase)) return;
    if (peer.connectionState === 'connected') { void sampleStats(peer); return; }
    requestRestart();
  }
  const network = (globalThis.navigator as any)?.connection;
  try { network?.addEventListener?.('change', onNetworkChange); } catch { /* 忽略 */ }
  try { globalThis.addEventListener?.('online', onNetworkChange); } catch { /* 忽略 */ }
  return { start, accept, hangup, switchMode, receive, recover, toggleMute, play, reset };
}
