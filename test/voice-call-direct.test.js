import assert from 'node:assert/strict';
import test from 'node:test';
import {
  preferSpeechProfile, selectedRoute, createVoiceCallClient,
} from '../frontend/src/calls/client.ts';
import { createRemoteAudio } from '../frontend/src/calls/remote-audio.ts';

const callerClient = '00000000-0000-0000-0000-000000000002';
const calleeClient = '00000000-0000-0000-0000-000000000003';
const callId = '00000000-0000-0000-0000-000000000001';

const AUDIO_SDP = [
  'v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 0 8',
  'a=rtpmap:111 opus/48000/2',
  'a=rtpmap:0 PCMU/8000',
  'a=fmtp:111 minptime=10;useinbandfec=0',
  'a=sendrecv',
].join('\r\n');

test('opus is tuned for speech: FEC on, DTX off, mono, 20ms ptime', () => {
  const sdp = preferSpeechProfile(AUDIO_SDP);
  const fmtp = /a=fmtp:111 (.*)/.exec(sdp)[1];
  // 已有值必须被覆盖，而不是重复追加成两个 useinbandfec。
  assert.equal(fmtp.match(/useinbandfec=/g).length, 1);
  assert.match(fmtp, /useinbandfec=1/);
  assert.match(fmtp, /usedtx=0/);
  assert.match(fmtp, /stereo=0/);
  assert.match(fmtp, /maxaveragebitrate=32000/);
  // PCMU 不受影响。
  assert.match(sdp, /a=rtpmap:0 PCMU\/8000/);
  assert.match(sdp, /a=ptime:20/);
  // 只插一次 ptime。
  assert.equal(sdp.match(/a=ptime:/g).length, 1);
  // 换行风格保持原样（浏览器对 CRLF 敏感）。
  assert.ok(sdp.includes('\r\n'));
});

test('ptime is rewritten rather than duplicated and non-opus SDP is untouched', () => {
  const withPtime = `${AUDIO_SDP}\r\na=ptime:10`;
  const tuned = preferSpeechProfile(withPtime);
  assert.equal(tuned.match(/a=ptime:/g).length, 1);
  assert.match(tuned, /a=ptime:20/);
  assert.doesNotMatch(tuned, /a=ptime:10/);
  // 没有 opus（纯 PCMU）时保持原样，避免把不认识的参数塞进协商。
  const pcmu = 'v=0\r\nm=audio 9 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000';
  assert.equal(preferSpeechProfile(pcmu), pcmu);
  assert.equal(preferSpeechProfile(''), '');
  assert.equal(preferSpeechProfile(undefined), undefined);
});

test('selectedRoute reads the nominated candidate pair instead of guessing', () => {
  const relayPair = new Map([
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: 'relay' }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: 'host' }],
    ['P1', { id: 'P1', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'L1', remoteCandidateId: 'R1' }],
  ]);
  assert.equal(selectedRoute(relayPair), 'TURN');
  const directPair = new Map([
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: 'srflx' }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: 'host' }],
    ['P1', { id: 'P1', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'L1', remoteCandidateId: 'R1' }],
  ]);
  assert.equal(selectedRoute(directPair), 'P2P');
  assert.equal(selectedRoute(new Map([['out', { type: 'outbound-rtp' }]])), '');
  assert.equal(selectedRoute(null), '');
});

function harness({ turnAvailable = true, userId = 1 } = {}) {
  const actions = [];
  const states = [];
  const peers = [];
  const track = { kind: 'audio', readyState: 'live', enabled: true, stop() { this.stopped = true; } };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const api = {
    callConfig: async () => ({ turnAvailable }),
    callIce: async () => ({ iceServers: turnAvailable
      ? [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'turn:turn.cloudflare.com:3478', username: 'u', credential: 'c' }]
      : [{ urls: 'stun:stun.cloudflare.com:3478' }] }),
    callAction: async (_room, body) => { actions.push(body); },
  };
  const createPeer = config => {
    const peer = {
      config, connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable',
      remoteDescription: null, senders: [], receivers: [], closed: false, params: null,
      configured: [],
      setConfiguration(next) { this.configured.push(next); this.config = next; },
      addTrack(next) {
        const sender = {
          track: next, params: { encodings: [{}] },
          getParameters() { return this.params; },
          async setParameters(next) { this.params = next; peer.params = next; },
          async replaceTrack(t) { this.track = t; },
        };
        this.senders.push(sender);
      },
      getSenders() { return this.senders; },
      getReceivers() { return this.receivers; },
      getStats: async () => new Map([
        ['out', { type: 'outbound-rtp', kind: 'audio', bytesSent: 100 }],
        ['in', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 100 }],
      ]),
      close() { this.closed = true; },
      createOffer: async () => ({ type: 'offer', sdp: AUDIO_SDP }),
      createAnswer: async () => ({ type: 'answer', sdp: AUDIO_SDP }),
      async setLocalDescription(value) { this.localDescription = value; },
      async setRemoteDescription(value) { this.remoteDescription = value; },
      addIceCandidate: async () => {},
    };
    peers.push(peer);
    return peer;
  };
  const client = createVoiceCallClient({
    api, userId, clientId: userId === 1 ? callerClient : calleeClient,
    getMedia: async () => stream, createPeer,
    onChange: value => states.push(value), onError: () => {},
  });
  return { client, actions, states, peers, track, stream };
}

const room = { id: 4, kind: 'dm', name: 'Bob', otherUser: { id: 2 } };

// negotiate 里的 offer 走的是独立微任务（故意不阻塞事件队列），resume 需要多轮
// 微任务冲刷才能落到 action 上；mock timer 下 await 一次只推进一层，容易误判。
async function settle(rounds = 12) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

test('a direct call that never connects adds relay to the same peer instead of rebuilding it', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = harness({ turnAvailable: true });
  try {
    await h.client.start(room, 'auto');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' });
    assert.equal(h.peers[0].config.iceTransportPolicy, 'all');
    const offersBefore = h.actions.filter(item => item.type === 'offer').length;
    // 直连窗口（6s）内没连上：把中继服务器补进同一条连接，就地 ICE restart。
    context.mock.timers.tick(6_000);
    await settle();
    const peer = h.peers[0];
    assert.equal(h.peers.length, 1, '不重建 PeerConnection，已收集的候选与 DTLS 都保留');
    assert.equal(peer.closed, false);
    assert.ok(peer.configured.length >= 1, '把中继配置热更新进现有连接');
    assert.ok(peer.configured.at(-1).iceServers.some(server => /^turns?:/.test(String(server.urls))), '新配置里带中继服务器');
    assert.equal(peer.configured.at(-1).iceTransportPolicy, 'all', '主机/反射候选继续有效，只是多一条中继退路');
    assert.equal(h.actions.some(item => item.type === 'restart'), false, '不推进 revision，不让两端重建连接');
    assert.ok(h.actions.filter(item => item.type === 'offer').length > offersBefore, '就地重新协商 ICE');
    assert.equal(h.states.at(-1).call.mode, 'relay');
    assert.equal(h.states.at(-1).phase, 'connecting');
  } finally { h.client.reset(); }
});

test('without TURN the direct call keeps trying instead of claiming relay fallback', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = harness({ turnAvailable: false });
  try {
    await h.client.start(room, 'auto');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' });
    context.mock.timers.tick(5_000);
    await Promise.resolve(); await Promise.resolve();
    assert.equal(h.actions.some(action => action.type === 'restart'), false, '没有中继就不做无意义的降级');
  } finally { h.client.reset(); }
});

test('local audio is tuned: 40kbps speech bitrate and a 140ms jitter buffer', async () => {
  const h = harness();
  try {
    await h.client.start(room, 'auto');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' });
    const peer = h.peers[0];
    assert.equal(peer.params.encodings[0].maxBitrate, 40_000);
    assert.equal(peer.params.encodings[0].priority, 'high');
    // 远端轨道到达时同步设置接收侧抖动缓冲。
    const receiver = {};
    peer.receivers.push(receiver);
    peer.ontrack({ streams: [new MediaStreamLike()], track: { kind: 'audio' }, receiver });
    assert.equal(receiver.jitterBufferTarget, 140);
    assert.equal(receiver.playoutDelayHint, 0.14);
  } finally { h.client.reset(); }
});

test('a glare offer rolls back the local offer instead of deadlocking', async () => {
  const h = harness({ userId: 2 });
  try {
    await h.client.receive({ type: 'call_invite', callId: '00000000-0000-0000-0000-000000000001', roomId: 4, callerId: 1, calleeId: 2,
      mode: 'auto', users: [{ id: 1, name: 'Alice' }], expiresAt: Date.now() + 30_000 });
    await h.client.accept('auto');
    await h.client.receive({ type: 'call_negotiate', callId: '00000000-0000-0000-0000-000000000001', roomId: 4, callerId: 1, calleeId: 2,
      callerClient, calleeClient, revision: 1, mode: 'auto' });
    const peer = h.peers[0];
    peer.signalingState = 'have-local-offer';
    const types = [];
    const original = peer.setLocalDescription;
    peer.setLocalDescription = async value => { types.push(value.type); return original(value); };
    await h.client.receive({ type: 'call_signal', callId: '00000000-0000-0000-0000-000000000001', roomId: 4, callerId: 1, calleeId: 2,
      callerClient, calleeClient, revision: 1, mode: 'auto', signal: { type: 'offer', sdp: AUDIO_SDP } });
    assert.equal(types[0], 'rollback', '先回滚自己的 offer，再应答对方');
    assert.equal(types[1], 'answer');
  } finally { h.client.reset(); }
});

test('the remote player survives a reset so the next call still has sound', () => {
  const created = [];
  const audio = createRemoteAudio({ createAudio: () => {
    const element = {
      src: '', srcObject: null, loop: false, muted: false, paused: true, volume: 1, controls: false,
      style: {}, plays: 0, removed: false,
      setAttribute() {}, removeAttribute() {},
      play() { this.paused = false; this.plays += 1; return Promise.resolve(); },
      pause() { this.paused = true; },
      load() {},
      remove() { this.removed = true; },
    };
    created.push(element);
    return element;
  } });
  const stream = { getTracks: () => [{ readyState: 'live' }] };
  audio.unlock();
  audio.attach(stream);
  const element = created[0];
  assert.equal(element.srcObject, stream);
  // 挂断：解绑但保留播放器与播放许可。
  audio.detach();
  assert.equal(element.srcObject, null);
  assert.equal(element.removed, false);
  assert.equal(audio.status().attached, false);
  // 第二通电话仍然能放。
  const next = { getTracks: () => [{ readyState: 'live' }] };
  audio.attach(next);
  assert.equal(element.srcObject, next);
  assert.equal(audio.status().attached, true);
  audio.dispose();
});

class MediaStreamLike {
  constructor() { this.tracks = [{ kind: 'audio', readyState: 'live' }]; }
  getTracks() { return this.tracks; }
}

// —— 第 8 轮：通话"一接通就断"的回归覆盖 ——
// 三个线上真实踩过的坑：
// 1) negotiate 把 createOffer + POST 串在事件队列上 → 候选全被堵住，永远连不上；
// 2) 接听方先收到 negotiate、本地还没有会话 → 直接 reset，等于点接听就挂断；
// 3) 空会话里给假 peer 的事件属性赋值抛错 → 整通电话在 negotiate 里失败。
function fakePeer() {
  return {
    connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable',
    remoteDescription: null, localDescription: null, senders: [], receivers: [], closed: false,
    addTrack(next) { this.senders.push({ track: next }); },
    getSenders() { return this.senders; },
    getReceivers() { return this.receivers; },
    getStats: async () => new Map([['out', { type: 'outbound-rtp', kind: 'audio', bytesSent: 10 }]]),
    close() { this.closed = true; },
    createOffer: async () => ({ type: 'offer', sdp: AUDIO_SDP }),
    createAnswer: async () => ({ type: 'answer', sdp: AUDIO_SDP }),
    async setLocalDescription(value) { this.localDescription = value; },
    async setRemoteDescription(value) { this.remoteDescription = value; },
    addIceCandidate: async () => {},
  };
}
function u8Track() { return { kind: 'audio', readyState: 'live', enabled: true, stop() {} }; }
function u8Stream() { const track = u8Track(); return { getTracks: () => [track], getAudioTracks: () => [track] }; }

test('negotiate never blocks the signal queue behind the outgoing offer', async () => {
  const actions = [];
  const peers = [];
  const errors = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const client = createVoiceCallClient({
    api: {
      callConfig: async () => ({ turnAvailable: true }),
      callIce: async () => ({ iceServers: [] }),
      // offer 的往返故意挂住：弱网下它可能几百毫秒到十秒才回来。
      callAction: async (_room, body) => { if (body.type === 'offer') await gate; actions.push(body); },
    },
    userId: 1, clientId: callerClient,
    getMedia: async () => u8Stream(),
    createPeer: () => { const peer = fakePeer(); peers.push(peer); return peer; },
    onChange: () => {}, onError: error => errors.push(error.message),
  });
  try {
    await client.receive({ type: 'call_negotiate', callId, roomId: 4, callerId: 1, calleeId: 2,
      mode: 'auto', revision: 1, callerClient, calleeClient, iceServers: [] });
    // offer 还没回来，但对端 answer 已经到了：事件队列必须是通的。
    await client.receive({ type: 'call_signal', callId, roomId: 4, callerId: 1, calleeId: 2,
      mode: 'auto', revision: 1, callerClient, calleeClient, signal: { type: 'answer', sdp: AUDIO_SDP } });
    assert.equal(peers[0].remoteDescription?.type, 'answer', 'answer 不能在 offer 返回后才被处理');
    release();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(errors, []);
  } finally { client.reset(); }
});

test('a negotiate that arrives before the local session is adopted, not dropped', async () => {
  const actions = [];
  let created = 0;
  const client = createVoiceCallClient({
    api: {
      callConfig: async () => ({ turnAvailable: true }),
      callIce: async () => ({ iceServers: [] }),
      callAction: async (_room, body) => { actions.push(body); },
    },
    userId: 2, clientId: calleeClient,
    getMedia: async () => u8Stream(),
    createPeer: () => { created += 1; return fakePeer(); },
    onChange: () => {}, onError: () => {},
  });
  try {
    // 接听方的 accept 响应与 negotiate 是两条独立通道，negotiate 可能先到。
    await client.receive({ type: 'call_negotiate', callId, roomId: 4, callerId: 1, calleeId: 2,
      mode: 'auto', revision: 1, callerClient, calleeClient, iceServers: [] });
    assert.equal(created, 1, '必须先接纳 negotiate 并建连，而不是丢进空会话里');
    // answer 的 revision 必须等于这一轮，不能被服务端判 409。
    const answered = actions.find(item => item.type === 'answer');
    if (answered) assert.equal(answered.revision, 1);
  } finally { client.reset(); }
});

test('a peer that rejects event handler assignment still answers the call', async () => {
  // 部分老内核里 RTCPeerConnection 的属性是只读的，赋值会抛 TypeError。
  const actions = [];
  const client = createVoiceCallClient({
    api: {
      callConfig: async () => ({ turnAvailable: true }),
      callIce: async () => ({ iceServers: [] }),
      callAction: async (_room, body) => { actions.push(body); },
    },
    userId: 2, clientId: calleeClient,
    getMedia: async () => u8Stream(),
    createPeer: () => {
      const peer = fakePeer();
      Object.defineProperty(peer, 'onicecandidate', { get: () => null, set: () => { throw new TypeError('readonly'); } });
      return peer;
    },
    onChange: () => {}, onError: error => actions.push({ type: `err:${error.message}` }),
  });
  try {
    await client.receive({ type: 'call_negotiate', callId, roomId: 4, callerId: 1, calleeId: 2,
      mode: 'auto', revision: 1, callerClient, calleeClient, iceServers: [] });
    assert.equal(actions.some(item => item.type.startsWith('err:')), false);
  } finally { client.reset(); }
});

test('one broken signal never ends the call', async () => {
  const h = harness();
  try {
    await h.client.start(room, 'auto');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' });
    // 远端 offer 合法，但本端生成 answer 时抛错（内核 OOM、SDP 不兼容）。
    h.peers[0].createAnswer = async () => { throw new Error('answer failed'); };
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_signal', revision: 1,
      signal: { type: 'offer', sdp: AUDIO_SDP } });
    // 一条信令失败只丢这一条；挂断整通电话会让用户觉得"又断了"。
    assert.equal(h.actions.some(item => item.type === 'hangup'), false, '不能因为一条坏信令挂断');
    assert.notEqual(h.states.at(-1).phase, 'idle');
  } finally { h.client.reset(); }
});

test('a peer that gathers no candidate at all rebuilds the connection instead of waiting out', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = harness({ turnAvailable: false });
  try {
    await h.client.start(room, 'auto');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' });
    // 设备/网络不允许 WebRTC（企业策略、VPN、无网络权限的 WebView）：
    // gathering 结束但零候选，这条连接不可能通，只能换一条重新收集。
    h.peers[0].iceGatheringState = 'complete';
    context.mock.timers.tick(6_000);
    await settle();
    const restart = h.actions.find(item => item.type === 'restart');
    assert.ok(restart, '零候选立刻重连，不让用户对着"正在连接"等二十秒');
    assert.equal(restart.mode, 'auto');
  } finally { h.client.reset(); }
});
