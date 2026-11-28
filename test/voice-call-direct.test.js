import assert from 'node:assert/strict';
import test from 'node:test';
import {
  preferSpeechProfile, selectedRoute, createVoiceCallClient,
} from '../frontend/src/calls/client.ts';
import { createRemoteAudio } from '../frontend/src/calls/remote-audio.ts';

const callerClient = '00000000-0000-0000-0000-000000000002';
const calleeClient = '00000000-0000-0000-0000-000000000003';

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
    callIce: async () => ({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] }),
    callAction: async (_room, body) => { actions.push(body); },
  };
  const createPeer = config => {
    const peer = {
      config, connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable',
      remoteDescription: null, senders: [], receivers: [], closed: false, params: null,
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

test('a direct call that never connects downgrades to relay instead of hanging up', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = harness({ turnAvailable: true });
  try {
    await h.client.start(room, 'auto');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' });
    assert.equal(h.peers[0].config.iceTransportPolicy, 'all');
    // 直连窗口内没连上：主叫自动切中继，不挂断。
    context.mock.timers.tick(5_000);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const restart = h.actions.find(action => action.type === 'restart');
    assert.ok(restart, '超时后自动发起中继重协商');
    assert.equal(restart.mode, 'relay');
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
