// 端到端回归：两个真实 client 实例 + 真实 nextCallState 服务端状态机 + 模拟 WebRTC。
// 这条链路覆盖"发起 → 接听 → offer/answer/候选交换 → 双方 connected"，
// 任何一环（信令修订号、事件顺序、peer 建立时机）被改坏都会直接红。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoiceCallClient } from '../frontend/src/calls/client.ts';
import { nextCallState } from '../worker/src/calls/state.ts';

const CALLER = { id: 1, client: '00000000-0000-0000-0000-0000000000c1' };
const CALLEE = { id: 2, client: '00000000-0000-0000-0000-0000000000c2' };
const ROOM = 4;

function sdp(_kind, ufrag) {
  return ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
    `a=ice-ufrag:${ufrag}`, 'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1', 'a=sendrecv', 'a=mid:0'].join('\r\n');
}

// 模拟 PeerConnection：描述交换 + 候选到达后自连，触发 connectionstatechange 与 ontrack。
function createPeerFactory(label) {
  return function createPeer(config) {
    const pc = {
      label, config, signalingState: 'stable', connectionState: 'new',
      iceConnectionState: 'new', iceGatheringState: 'new',
      localDescription: null, remoteDescription: null,
      senders: [], receivers: [], remoteCandidates: [], closed: false,
      ufrag: Math.random().toString(36).slice(2, 8),
      addTrack(track) {
        this.senders.push({
          track,
          getParameters() { return { encodings: [{}] }; },
          async setParameters() {},
          async replaceTrack(next) { this.track = next; },
        });
      },
      getSenders() { return this.senders; },
      getReceivers() { return this.receivers; },
      async getStats() {
        return new Map([
          ['out', { type: 'outbound-rtp', kind: 'audio', bytesSent: 1000 }],
          ['in', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 1000 }],
        ]);
      },
      close() { this.closed = true; },
      async createOffer() { return { type: 'offer', sdp: sdp('offer', this.ufrag) }; },
      async createAnswer() { return { type: 'answer', sdp: sdp('answer', this.ufrag) }; },
      async setLocalDescription(desc) {
        if (desc.type === 'rollback') { this.signalingState = 'stable'; return; }
        this.localDescription = desc;
        this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
        this.gather();
        this.tryConnect();
      },
      async setRemoteDescription(desc) {
        this.remoteDescription = desc;
        this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
        this.tryConnect();
      },
      async addIceCandidate(candidate) {
        this.remoteCandidates.push(candidate);
        this.tryConnect();
      },
      gather() {
        if (this._gathered) return;
        this._gathered = true;
        setTimeout(() => {
          for (const port of [5000, 5001]) {
            const candidate = { candidate: `candidate:1 1 udp 2122260223 10.0.0.${label} ${port} typ host`, sdpMid: '0', sdpMLineIndex: 0 };
            this.onicecandidate?.({ candidate: { toJSON: () => candidate } });
          }
          this.iceGatheringState = 'complete';
          this.onicegatheringstatechange?.();
        }, 2);
      },
      tryConnect() {
        if (this.connectionState === 'connected' || this.closed) return;
        const hasOffer = this.localDescription?.type === 'offer' || this.remoteDescription?.type === 'offer';
        const hasAnswer = this.localDescription?.type === 'answer' || this.remoteDescription?.type === 'answer';
        if (!hasOffer || !hasAnswer || !this.remoteCandidates.length) return;
        setTimeout(() => {
          if (this.closed || this.connectionState === 'connected') return;
          this.connectionState = 'connected';
          this.iceConnectionState = 'connected';
          this.onconnectionstatechange?.();
          const remoteTrack = { kind: 'audio', readyState: 'live' };
          this.ontrack?.({
            streams: [{ getTracks: () => [remoteTrack], getAudioTracks: () => [remoteTrack] }],
            track: remoteTrack, receiver: {},
          });
        }, 5);
      },
    };
    return pc;
  };
}

function buildWorld() {
  const clients = {};
  const call = { current: null };
  const hub = {
    // 与 worker/src/do/VoiceCall.ts 的广播逻辑一致：start → invite，
    // accept/restart → negotiate 给双方，其余信令只发给对手。
    async action(side, body) {
      const peerId = side.id === CALLER.id ? CALLEE.id : CALLER.id;
      const next = nextCallState(call.current, body, side.id, peerId, ROOM, Date.now());
      if (!next) { call.current = null; hub.deliverAll({ type: 'call_ended', reason: 'hangup' }); return { ok: true }; }
      call.current = next;
      if (body.type === 'start') hub.deliver(CALLEE.id, { type: 'call_invite', users: [{ id: 1, name: 'Alice' }] });
      else if (body.type === 'accept' || body.type === 'restart') hub.deliverAll({ type: 'call_negotiate' });
      else if (['offer', 'answer', 'ice'].includes(body.type)) {
        const signal = body.type === 'ice'
          ? { type: 'ice', candidates: body.candidates }
          : { type: body.type, sdp: body.sdp };
        hub.deliver(peerId, { type: 'call_signal', signal });
      }
      return { ok: true, call: next };
    },
    base(extra) {
      const current = call.current;
      return { callId: current.id, roomId: current.roomId, callerId: current.callerId, calleeId: current.calleeId,
        callerClient: current.callerClient, calleeClient: current.calleeClient, mode: current.mode,
        revision: current.revision, expiresAt: current.createdAt + 45_000, ...extra };
    },
    deliver(userId, extra) {
      const target = clients[userId];
      if (!target) return;
      const event = hub.base(extra);
      setTimeout(() => { void target.client.receive(event); }, 1);
    },
    deliverAll(extra) { hub.deliver(CALLER.id, extra); hub.deliver(CALLEE.id, extra); },
  };

  for (const side of [CALLER, CALLEE]) {
    const states = [];
    const errors = [];
    const track = { kind: 'audio', readyState: 'live', enabled: true, stop() {} };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    clients[side.id] = { side, states, errors };
    clients[side.id].client = createVoiceCallClient({
      api: {
        callConfig: async () => ({ turnAvailable: false }),
        callIce: async () => ({ iceServers: [{ urls: 'stun:stun.example:3478' }] }),
        callAction: (_roomId, body) => hub.action(side, body),
      },
      userId: side.id, clientId: side.client,
      getMedia: async () => stream,
      createPeer: createPeerFactory(side.id),
      onChange: value => states.push(value),
      onError: error => errors.push(error),
    });
  }
  return { clients, room: { id: ROOM, kind: 'dm', name: 'Bob', otherUser: { id: 2, displayName: 'Bob' } } };
}

async function until(predicate, timeoutMs = 2_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return predicate();
}

// connecting 只是过渡态：机器快时从 permission 到 connected 可能不到一个轮询间隔，
// 只看“最后一帧”会漏采样。改为检查整条状态历史里是否出现过该阶段。
function sawPhase(states, phase) {
  return states.some(value => value?.phase === phase);
}

test('a full call reaches connected on both sides through real server state transitions', async () => {
  const { clients, room } = buildWorld();
  const caller = clients[CALLER.id];
  const callee = clients[CALLEE.id];
  try {
    await caller.client.start(room, 'auto');
    assert.equal(await until(() => callee.states.at(-1)?.phase === 'incoming'), true, '对方收到来电');
    callee.client.accept('auto');
    assert.equal(await until(() => sawPhase(callee.states, 'connecting')), true, '点接听后进入连接中');
    assert.equal(await until(() => caller.states.at(-1)?.phase === 'connected' && callee.states.at(-1)?.phase === 'connected'), true, '双方都要真正接通');
    assert.deepEqual([...caller.errors, ...callee.errors].map(error => error.message), []);
  } finally {
    caller.client.reset();
    callee.client.reset();
  }
});

test('a callee that receives the offer before its own accept response still completes the call', async () => {
  const { clients, room } = buildWorld();
  const caller = clients[CALLER.id];
  const callee = clients[CALLEE.id];
  try {
    await caller.client.start(room, 'auto');
    await until(() => callee.states.at(-1)?.phase === 'incoming');
    // 接听不 await：accept 的响应还没回来，negotiate 就已经到了。
    const accepting = callee.client.accept('auto');
    assert.equal(await until(() => caller.states.at(-1)?.phase === 'connected', 2_000), true, '主叫不会因为接听响应晚到而卡住');
    await accepting;
  } finally {
    caller.client.reset();
    callee.client.reset();
  }
});
