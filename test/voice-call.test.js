import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import initSqlJs from 'sql.js';
import { createD1Adapter } from './support/d1.js';
import { authorizeVoiceCall } from '../worker/src/calls/access.ts';
import { generateCallIceServers, callIceServers } from '../worker/src/calls/turn.ts';
import { callExpired, nextCallState } from '../worker/src/calls/state.ts';
import { handleCallLease } from '../worker/src/calls/lease.ts';
import { createVoiceCallClient } from '../frontend/src/calls/client.ts';
import { CALL_RING_MS, CALL_MAX_MS } from '../shared/voice-call.ts';
import { createCallTones } from '../frontend/src/calls/tones.ts';
import { UserInbox } from '../worker/src/do/UserInbox.js';
import { VoiceCall } from '../worker/src/do/VoiceCall.ts';
import { createVerifiedPrincipalHeaders } from '../worker/src/verified-identity.js';

const callId = '00000000-0000-0000-0000-000000000001';
const callerClient = '00000000-0000-0000-0000-000000000002';
const calleeClient = '00000000-0000-0000-0000-000000000003';
const start = { type: 'start', callId, clientId: callerClient, mode: 'auto' };
const ringing = () => nextCallState(null, start, 1, 2, 4, 100);
const accepted = () => nextCallState(ringing(), { type: 'accept', callId, clientId: calleeClient, mode: 'auto' }, 2, 1, 4, 200);

test('calls default to direct P2P and only the callee can accept once', () => {
  // 默认直连（auto）；显式 relay 仍然保留给需要强制中继的网络。
  assert.equal(ringing().mode, 'auto');
  assert.equal(accepted().mode, 'auto');
  assert.equal(nextCallState(null, { ...start, mode: 'relay' }, 1, 2, 4, 100).mode, 'relay');
  assert.equal(accepted().calleeClient, calleeClient);
  assert.equal(accepted().revision, 1);
  assert.throws(() => nextCallState(ringing(), { type: 'accept', callId, clientId: callerClient, mode: 'auto' }, 1, 2, 4, 200), /处理/);
  assert.throws(() => nextCallState(accepted(), { type: 'accept', callId, clientId: calleeClient, mode: 'auto' }, 2, 1, 4, 200), /处理/);
});

test('busy calls, outsiders, and other tabs cannot take over a call', () => {
  assert.throws(() => nextCallState(ringing(), start, 1, 2, 4, 200), /正在通话/);
  assert.throws(() => nextCallState(accepted(), { type: 'hangup', callId, clientId: callerClient }, 3, 1, 4, 200), /双方/);
  assert.throws(() => nextCallState(accepted(), { type: 'hangup', callId, clientId: callerClient }, 2, 1, 4, 200), /其他窗口/);
});

test('either side may renegotiate in-band, and old revisions are refused', () => {
  const offer = { type: 'offer', callId, clientId: callerClient, revision: 1, sdp: 'v=0\r\n' };
  assert.equal(nextCallState(accepted(), offer, 1, 2, 4, 200).revision, 1);
  // in-band ICE restart 由检测到问题的一方发起，接听方也可能是 offer 方；
  // 身份仍由 clientId 绑定，别人的窗口发不进来。
  assert.equal(nextCallState(accepted(), { ...offer, clientId: calleeClient }, 2, 1, 4, 200).revision, 1);
  assert.throws(() => nextCallState(accepted(), { ...offer, clientId: '00000000-0000-0000-0000-000000000009' }, 1, 2, 4, 200), /其他窗口/);
  assert.throws(() => nextCallState(accepted(), { ...offer, revision: 0 }, 1, 2, 4, 200), /更新/);
  assert.throws(() => nextCallState(accepted(), { ...offer, sdp: 'bad' }, 1, 2, 4, 200), /信令/);
});

test('relay switches advance negotiation revision and stale actions cannot end a new call', () => {
  const next = nextCallState(accepted(), { type: 'restart', callId, clientId: calleeClient, mode: 'relay' }, 2, 1, 4, 200);
  assert.equal(next.mode, 'relay');
  assert.equal(next.revision, 2);
  // 同模式 restart 是 ICE restart，必须推进 revision 才能重新协商。
  const restarted = nextCallState(next, { type: 'restart', callId, clientId: callerClient, mode: 'relay' }, 1, 2, 4, 200);
  assert.equal(restarted.revision, 3);
  assert.equal(restarted.mode, 'relay');
  assert.equal(nextCallState(accepted(), { type: 'hangup', callId, clientId: calleeClient }, 2, 1, 4, 200), null);
  assert.throws(() => nextCallState(accepted(), { type: 'hangup', callId: callerClient, clientId: calleeClient }, 2, 1, 4, 200), /结束/);
});

test('ICE candidates accept a batch and reject oversized or malformed payloads', () => {
  const batch = { type: 'ice', callId, clientId: callerClient, revision: 1,
    candidates: [{ candidate: 'candidate:1 1 udp 1 1.2.3.4 5000 typ host' }, { candidate: 'candidate:2 1 udp 1 1.2.3.4 5001 typ host' }] };
  assert.equal(nextCallState(accepted(), batch, 1, 2, 4, 200).revision, 1);
  assert.throws(() => nextCallState(accepted(), { ...batch, candidates: [] }, 1, 2, 4, 200), /信令/);
  assert.throws(() => nextCallState(accepted(), { ...batch, candidates: [{ candidate: '' }] }, 1, 2, 4, 200), /信令/);
  assert.throws(() => nextCallState(accepted(), { ...batch, candidates: Array.from({ length: 25 }, () => ({ candidate: 'candidate:x' })) }, 1, 2, 4, 200), /信令/);
});

test('call timeouts cover ringing, missing heartbeats, and maximum duration', () => {
  assert.equal(callExpired(ringing(), 100 + CALL_RING_MS), true);
  assert.equal(callExpired(accepted(), 201), false);
  assert.equal(callExpired(accepted(), 75_200), true);
  const call = { ...accepted(), callerSeen: CALL_MAX_MS + 100, calleeSeen: CALL_MAX_MS + 100 };
  assert.equal(callExpired(call, CALL_MAX_MS + 100), true);
});

test('TURN keys stay server-side and issued credentials exclude browser-blocked port 53', async () => {
  let request;
  const result = await generateCallIceServers({ EDGECHAT_TURN_KEY_ID: 'key-id', EDGECHAT_TURN_API_TOKEN: 'secret' }, async (url, options) => {
    request = { url, options };
    return Response.json({ iceServers: [{ urls: ['turn:turn.cloudflare.com:53?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'short', credential: 'temporary' }] }, { status: 201 });
  });
  assert.equal(request.options.headers.Authorization, 'Bearer secret');
  assert.equal(JSON.parse(request.options.body).ttl, 3600);
  // STUN 一起下发，直连才有候选可用；TURN 仍过滤掉浏览器拦截的 53 端口。
  assert.ok(result.iceServers.some(server => [].concat(server.urls).some(url => /^stun:/.test(url))), '下发 STUN 以便直连');
  const relay = result.iceServers.filter(server => [].concat(server.urls).some(url => /^turns?:/.test(url)));
  assert.equal(relay.length, 1);
  assert.equal(relay[0].urls.length, 1);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  await assert.rejects(generateCallIceServers({}), /尚未配置/);
  await assert.rejects(generateCallIceServers({ EDGECHAT_TURN_KEY_ID: 'k', EDGECHAT_TURN_API_TOKEN: 's' }, async () => Response.json({ error: 'internal secret' }, { status: 500 })), /暂时不可用/);
});

test('a missing or broken TURN provider degrades to STUN-only instead of blocking calls', async () => {
  const plain = await callIceServers({});
  assert.equal(plain.turnAvailable, false);
  assert.ok(plain.iceServers.every(server => [].concat(server.urls).every(url => /^stun:/.test(url))));
  const broken = await callIceServers({ EDGECHAT_TURN_KEY_ID: 'k', EDGECHAT_TURN_API_TOKEN: 's' }, async () => Response.json({ error: 'boom' }, { status: 500 }));
  assert.equal(broken.turnAvailable, false);
  assert.ok(broken.iceServers.length > 0, '至少还有 STUN，直连通话照常进行');
});

test('call authorization excludes groups, nonparticipants, disabled peers, and either block direction', async () => {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  database.run("INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES (1,'alice','Alice','h','s'),(2,'bob','Bob','h','s'),(3,'admin','Admin','h','s')");
  database.run("INSERT INTO channels(id,name,kind,dm_key,created_by) VALUES (10,'dm','dm','1:2',1)");
  database.run('INSERT INTO channel_members(channel_id,user_id) VALUES(10,1),(10,2)');
  const db = createD1Adapter(database);
  assert.equal((await authorizeVoiceCall(db, 10, 1)).peerId, 2);
  await assert.rejects(authorizeVoiceCall(db, 10, 3), /双方/);
  await assert.rejects(authorizeVoiceCall(db, 1, 1), /双方/);
  database.run('INSERT INTO user_blocks(blocker_id,blocked_id) VALUES(2,1)');
  await assert.rejects(authorizeVoiceCall(db, 10, 1), /拉黑/);
  await assert.rejects(authorizeVoiceCall(db, 10, 2), /拉黑/);
  database.run('DELETE FROM user_blocks');
  database.run('UPDATE users SET is_disabled=1 WHERE id=2');
  await assert.rejects(authorizeVoiceCall(db, 10, 1), /不可用/);
  database.close();
});

test('per-user leases refuse concurrent calls and stale releases cannot clear the current lease', async () => {
  const entries = new Map();
  const storage = { get: async key => entries.get(key), put: async (key, value) => entries.set(key, value), delete: async key => entries.delete(key), transaction: async operation => operation(storage) };
  const request = (path, body, verified = true) => new Request(`https://internal/${path}`, { method: 'POST', headers: verified ? { 'x-cfchat-internal-auth': 'worker-verified' } : {}, body: JSON.stringify(body) });
  const lease = { callId, expiresAt: Date.now() + 10000 };
  assert.equal((await handleCallLease(request('call-claim', lease), storage)).status, 200);
  assert.equal((await handleCallLease(request('call-claim', { ...lease, callId: callerClient }), storage)).status, 409);
  await handleCallLease(request('call-release', { callId: callerClient }), storage);
  assert.equal(entries.get('callLease').callId, callId);
  assert.equal((await handleCallLease(request('call-claim', lease, false), storage)).status, 401);
  await handleCallLease(request('call-release', { callId }), storage);
  assert.equal(entries.has('callLease'), false);
});

// 真实形态的音频 SDP：带 opus，用来验证语音档参数被写进协商结果。
const AUDIO_SDP = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1'].join('\r\n');

function clientHarness(options = {}) {
  const states = [];
  const actions = [];
  const peers = [];
  const errors = [];
  const track = { stopped: false, enabled: true, stop() { this.stopped = true; } };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const api = { callConfig: async () => ({ turnAvailable: true }), callIce: async () => ({ iceServers: [{ urls: 'turn:relay' }] }), callAction: async (_id, body) => { actions.push(body); } };
  const createPeer = config => {
    const peer = { config, connectionState: 'new', iceConnectionState: 'new', signalingState: 'stable',
      iceGatheringState: 'new', remoteDescription: null, bytes: 100, received: 100, senders: [], receivers: [],
      addTrack(track) { this.senders.push({ track, replaced: null, async replaceTrack(next) { this.track = next; this.replaced = next; } }); },
      getSenders() { return this.senders; },
      getReceivers() { return this.receivers; },
      getStats: async () => new Map([
        ['out', { type: 'outbound-rtp', kind: 'audio', bytesSent: peer.bytes }],
        ['in', { type: 'inbound-rtp', kind: 'audio', bytesReceived: peer.received }],
      ]),
      close() { this.closed = true; },
      createOffer: async () => ({ type: 'offer', sdp: AUDIO_SDP }),
      createAnswer: async () => ({ type: 'answer', sdp: AUDIO_SDP }),
      async setLocalDescription(value) { this.localDescription = value; },
      async setRemoteDescription(value) { this.remoteDescription = value; },
      addIceCandidate: async () => {} };
    peers.push(peer); return peer;
  };
  const client = createVoiceCallClient({ api, userId: 1, clientId: callerClient, getMedia: async () => stream, createPeer, onChange: value => states.push(value), onError: error => errors.push(error), ...options });
  return { client, states, actions, peers, errors, track, stream };
}
const room = { id: 4, kind: 'dm', name: 'Bob', otherUser: { id: 2 } };

test('browser client prefers direct P2P, tunes audio, and releases the microphone on hangup', async () => {
  const h = clientHarness();
  try {
    await h.client.start(room, 'auto');
    const current = h.states.at(-1).call;
    assert.equal(current.mode, 'auto', '默认直连，不再强制中继');
    const event = { ...current, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' };
    await h.client.receive(event);
    const startAction = h.actions.find(item => item.type === 'start');
    assert.equal(startAction.mode, 'auto');
    assert.equal(h.peers[0].config.iceTransportPolicy, 'all', '主机/反射/中继候选一起收，由 ICE 自己挑最优路径');
    assert.equal(h.peers[0].config.iceCandidatePoolSize, 4, '预生成候选池，接听即可用');
    assert.equal(h.peers[0].config.bundlePolicy, 'max-bundle');
    // 首轮 offer 已经带上语音档 opus 参数。
    const offer = h.actions.find(item => item.type === 'offer');
    assert.match(offer.sdp, /useinbandfec=1/);
    assert.match(offer.sdp, /usedtx=0/);
    assert.match(offer.sdp, /ptime:20/);
    h.peers[0].connectionState = 'connected'; h.peers[0].onconnectionstatechange();
    // ICE 通了不等于"能听到人"：远端轨道没到之前保持在 connecting，
    // 由 holdConnected 在音频可播（或 1.5s 到点）后再切 connected，
    // 否则用户会看到"已接通"却没人说话。
    assert.equal(h.states.at(-1).phase, 'connecting');
    // 把远端轨道送来，音频可播后立刻提升。
    h.peers[0].ontrack?.({ streams: [{ getTracks: () => [{ kind: 'audio', readyState: 'live' }] }], track: { kind: 'audio' }, receiver: {} });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(h.states.at(-1).phase, 'connected');
    h.client.toggleMute(); assert.equal(h.track.enabled, false);
    await h.client.hangup();
    assert.equal(h.track.stopped, true);
    assert.equal(h.states.at(-1).phase, 'idle');
  } finally { h.client.reset(); }
});

test('a cancelled microphone prompt releases its late stream without initiating a call', async () => {
  let resolveMedia;
  const h = clientHarness({ getMedia: () => new Promise(resolve => { resolveMedia = resolve; }) });
  const pending = h.client.start(room, 'auto');
  await new Promise(resolve => setTimeout(resolve, 0));
  await h.client.hangup();
  resolveMedia(h.stream);
  await pending;
  assert.equal(h.track.stopped, true);
  assert.equal(h.actions.some(action => action.type === 'start'), false);
});

test('incoming calls require acceptance, and another tab accepting dismisses the local prompt', async () => {
  const h = clientHarness({ userId: 2, clientId: calleeClient });
  await h.client.receive({ type: 'call_invite', callId, roomId: 4, callerId: 1, calleeId: 2, mode: 'auto', users: [{ id: 1, name: 'Alice' }], expiresAt: Date.now() + CALL_RING_MS });
  assert.equal(h.states.at(-1).phase, 'incoming');
  assert.equal(h.peers.length, 0);
  await h.client.receive({ type: 'call_negotiate', callId, callerId: 1, calleeId: 2, callerClient, calleeClient: callerClient, revision: 1, mode: 'auto' });
  assert.equal(h.states.at(-1).phase, 'idle');
  h.client.reset();
});

test('a failed connection restarts ICE in-band without rebuilding the peer', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = clientHarness();
  try {
    await h.client.start(room, 'auto');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' });
    const peer = h.peers[0];
    peer.connectionState = 'failed'; peer.onconnectionstatechange();
    context.mock.timers.tick(0);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const restart = h.actions.find(action => action.type === 'offer' && action.revision === 1);
    assert.ok(restart, '在原连接上重新协商，而不是重建 PeerConnection');
    assert.equal(h.peers.length, 1, 'PeerConnection 没有被重建，声音不会中断');
    assert.equal(peer.closed, undefined, '旧连接保持存活');
    assert.ok(h.actions.some(action => action.type === 'restart') === false, '首选无损路径，不直接走完整重协商');
  } finally { h.client.reset(); }
});

test('ringback is synthesized into <audio> clips so WebAudio cannot hijack the call audio session', async () => {
  const created = [];
  const tones = createCallTones({ createAudio: () => {
    const element = {
      src: '', loop: false, muted: false, paused: true, currentTime: 0, volume: 1, plays: 0,
      setAttribute() {},
      play() { this.paused = false; this.plays += 1; return Promise.resolve(); },
      pause() { this.paused = true; },
      remove() { this.removed = true; },
    };
    created.push(element);
    return element;
  } });
  assert.equal(tones.unlock(true), true);
  const ringback = created.find(element => element.loop);
  assert.ok(ringback, '回铃音是循环播放的音频元素');
  assert.match(ringback.src, /^blob:/, '提示音由本地合成的 WAV 驱动');
  assert.equal(ringback.paused, false, '按下拨号立刻起回铃音');
  tones.setPhase('connecting');
  assert.equal(ringback.paused, true, '对方接听后停掉回铃音');
  assert.ok(created.filter(element => !element.loop).some(element => element.plays > 0), '连接/接通阶段有提示音');
  tones.setPhase('connected');
  tones.stop();
  assert.ok(created.every(element => element.paused), '挂断后所有提示音停止');
  tones.close();
  assert.ok(created.some(element => element.removed), '关闭时移除媒体元素');
  const source = readFileSync(new URL('../frontend/src/calls/tones.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /new AudioContext/, '提示音不再创建 AudioContext');
});

test('call audio session is locked to play-and-record while a call is live', async () => {
  const session = { type: 'auto' };
  Object.defineProperty(globalThis.navigator, 'audioSession', { value: session, configurable: true });
  const h = clientHarness();
  try {
    await h.client.start(room, 'relay');
    // iOS 的 playback 会话会让麦克风变成静音，通话期间必须是 play-and-record。
    assert.equal(session.type, 'play-and-record');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'relay' });
    assert.equal(h.peers[0].senders.length, 1, '建连时把本地麦克风挂上去');
    await h.client.hangup();
    assert.equal(session.type, 'auto', '挂断后把音频会话还给浏览器');
  } finally {
    delete globalThis.navigator.audioSession;
    h.client.reset();
  }
});

test('a stalled outbound audio track is replaced without renegotiating', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let acquired = 0;
  const tracks = [];
  const h = clientHarness({ getMedia: async () => {
    acquired += 1;
    const track = { kind: 'audio', readyState: 'live', enabled: true, stop() { this.stopped = true; } };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  } });
  try {
    await h.client.start(room, 'relay');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'relay' });
    const peer = h.peers[0];
    peer.connectionState = 'connected';
    peer.onconnectionstatechange();
    // bytesSent 不再增长 = RTP 停了（安卓被系统掐麦、iOS 会话被顶掉都是这个表现）。
    for (let index = 0; index < 3; index += 1) {
      context.mock.timers.tick(2000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    }
    // 换轨道的链路有若干次 await，等它彻底落定再断言。
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acquired, 2, '自动重新采集一次麦克风');
    assert.equal(peer.senders[0].replaced, tracks[1], '换到现有 sender 上，不重新协商');
    assert.equal(tracks[0].stopped, true, '旧轨道被释放');
    assert.equal(tracks[1].enabled, true);
    const restarts = h.actions.filter(item => item.type === 'restart');
    assert.equal(restarts.length, 0, '自愈过程不打断通话');
  } finally { h.client.reset(); }
});

test('a sender that never emits RTP is repaired as well', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let acquired = 0;
  const tracks = [];
  const h = clientHarness({ getMedia: async () => {
    acquired += 1;
    const track = { kind: 'audio', readyState: 'live', enabled: true, stop() {} };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  } });
  try {
    await h.client.start(room, 'relay');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'relay' });
    const peer = h.peers[0];
    peer.connectionState = 'connected';
    peer.onconnectionstatechange();
    peer.bytes = 0; // 一条 RTP 都没发出去
    for (let index = 0; index < 3; index += 1) {
      context.mock.timers.tick(2000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acquired, 2, '检测到 0 发送后重新采集麦克风');
    assert.equal(peer.senders[0].replaced, tracks[1]);
  } finally { h.client.reset(); }
});

test('a connected call that receives no RTP renegotiates and warns on the card', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = clientHarness();
  try {
    await h.client.start(room, 'relay');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'relay' });
    const peer = h.peers[0];
    peer.connectionState = 'connected';
    peer.onconnectionstatechange();
    // 连接状态是 connected，但一个 RTP 都没收到：安卓上最常见的"接通了没声音"。
    peer.received = 0;
    for (let index = 0; index < 5; index += 1) {
      context.mock.timers.tick(2000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(h.states.at(-1).rxIssue, 'waiting', '8 秒收不到入站 RTP 时把状态交给通话卡片');
    assert.ok(h.actions.some(item => item.type === 'offer' && item.revision === 1), '先做一次无损重协商而不是干等');

    // 重新协商后数据仍然不来，升级成"建议挂断重拨"。
    peer.received = 0;
    for (let index = 0; index < 6; index += 1) {
      context.mock.timers.tick(2000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(h.states.at(-1).rxIssue, 'silent');
  } finally { h.client.reset(); }
});

test('first ICE candidate is sent immediately, the rest are batched', async () => {
  const h = clientHarness();
  try {
    await h.client.start(room, 'auto');
    await h.client.receive({ ...h.states.at(-1).call, type: 'call_negotiate', callerClient, calleeClient, revision: 1, mode: 'auto' });
    const peer = h.peers[0];
    for (let index = 0; index < 8; index += 1) {
      peer.onicecandidate({ candidate: { toJSON: () => ({ candidate: `candidate:${index} 1 udp 1 10.0.0.${index} 5000 typ relay` }) } });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    const batches = h.actions.filter(action => action.type === 'ice');
    assert.equal(batches.length, 2, '首条立即发，其余合批');
    assert.equal(batches[0].candidates.length, 1);
    assert.equal(batches[1].candidates.length, 7);
  } finally { h.client.reset(); }
});

function inboxSocket(meta) {
  return { meta, packets: [], code: null,
    deserializeAttachment() { return this.meta; },
    send(packet) { this.packets.push(JSON.parse(packet)); },
    close(code) { this.code = code; } };
}
const sessionRow = { results: [{ username: 'bob', session_version: 0, is_admin: 0 }] };
const sessionEnv = sessions => ({
  SESSIONS: sessions,
  DB: { prepare: () => ({ bind: () => ({ all: async () => sessionRow }) }) },
});

test('expired Inbox sessions receive no SDP, while legacy inboxes keep their chat connection', async () => {
  const valid = inboxSocket({ userId: 2, token: 'valid' });
  const expired = inboxSocket({ userId: 2, token: 'expired' });
  const legacy = inboxSocket({ userId: 2 });
  const inbox = new UserInbox({ getWebSockets: () => [valid, expired, legacy] }, sessionEnv({
    get: async token => token === 'valid' ? JSON.stringify({ userId: 2, sessionVersion: 0, isAdmin: false }) : null,
  }));
  await inbox.broadcastCall({ type: 'call_signal', sdp: 'v=0' });
  assert.equal(valid.packets.length, 1);
  assert.equal(expired.packets.length, 0);
  assert.equal(expired.code, 4401);
  assert.equal(legacy.packets.length, 0);
  assert.equal(legacy.code, null);
});

test('a transient inbox auth failure never kills the realtime channel', async () => {
  const flaky = inboxSocket({ userId: 2, token: 'flaky' });
  let calls = 0;
  const inbox = new UserInbox({ getWebSockets: () => [flaky] }, sessionEnv({
    get: async () => { calls += 1; throw new Error('kv hiccup'); },
  }));
  // /notify 的调用方是另一通电话的动作；这里抛出去会让"接听"直接返回 5xx。
  await assert.doesNotReject(() => inbox.broadcastCall({ type: 'call_signal', sdp: 'v=0' }));
  assert.equal(flaky.code, null, '一次鉴权抖动不能下发 4401（前端收到 4401 就不再重连）');
  assert.equal(flaky.packets.length, 0, '本轮跳过投递即可，连接保留');
  assert.equal(calls, 1);
});

test('call signalling reuses a fresh auth result instead of hitting KV+D1 per event', async () => {
  const socket = inboxSocket({ userId: 2, token: 'valid' });
  let validations = 0;
  const inbox = new UserInbox({ getWebSockets: () => [socket] }, sessionEnv({
    get: async () => { validations += 1; return JSON.stringify({ userId: 2, sessionVersion: 0, isAdmin: false }); },
  }));
  for (const sdp of ['v=0\r\na', 'v=0\r\nb', 'v=0\r\nc']) {
    await inbox.broadcastCall({ type: 'call_signal', sdp });
  }
  assert.equal(socket.packets.length, 3);
  // 每条信令都查两次 I/O，会把 SDP 与候选的到达时间拖到秒级，正好吃掉 6 秒建连窗口。
  assert.equal(validations, 1, '一分钟内复用同一份鉴权结果');
});

test('VoiceCall persists across eviction, arbitrates accept, forwards signals and clears leases', async () => {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  database.run("INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(1,'alice','Alice','h','s'),(2,'bob','Bob','h','s')");
  database.run("INSERT INTO channels(id,name,kind,dm_key,created_by) VALUES(4,'dm','dm','1:2',1)");
  database.run('INSERT INTO channel_members(channel_id,user_id) VALUES(4,1),(4,2)');
  const values = new Map();
  const notifications = [];
  const leases = new Map();
  const storage = { get: async key => values.get(key), put: async (key, value) => values.set(key, structuredClone(value)), delete: async keys => { for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key); }, setAlarm: async () => {}, deleteAlarm: async () => {} };
  const env = { DB: createD1Adapter(database), EDGECHAT_TURN_KEY_ID: 'kid', EDGECHAT_TURN_API_TOKEN: 'token', USER_INBOX: { idFromName: name => name, get: user => ({ fetch: async (url, options) => {
    const payload = JSON.parse(options.body);
    if (new URL(url).pathname === '/notify') notifications.push({ user, payload });
    else if (new URL(url).pathname === '/call-release') { if (leases.get(user)?.callId === payload.callId) leases.delete(user); }
    else { if (leases.has(user) && leases.get(user).callId !== payload.callId) return Response.json({ ok: false }, { status: 409 }); leases.set(user, payload); }
    return Response.json({ ok: true });
  } }) } };
  // TURN 凭据生成走 stubbed fetch，避免测试依赖外网。
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => String(url).includes('/credentials/generate-ice-servers')
    ? Response.json({ iceServers: [{ urls: 'turn:turn.cloudflare.com:3478?transport=udp', username: 'u', credential: 'c' }] })
    : originalFetch(url);
  let object = new VoiceCall({ storage }, env);
  const request = (userId, body) => object.fetch(new Request('https://internal/action?roomId=4', { method: 'POST', headers: createVerifiedPrincipalHeaders({ 'Content-Type': 'application/json' }, { userId }), body: JSON.stringify(body) }));
  assert.equal((await request(1, start)).status, 200);
  assert.equal(notifications.filter(event => event.payload.type === 'call_invite').length, 2);
  object = new VoiceCall({ storage }, env);
  assert.equal((await request(2, { type: 'accept', callId, clientId: calleeClient, mode: 'auto' })).status, 200);
  assert.equal((await request(2, { type: 'accept', callId, clientId: callerClient, mode: 'auto' })).status, 409);
  assert.equal((await request(1, { type: 'offer', callId, clientId: callerClient, revision: 1, sdp: 'v=0\r\n' })).status, 200);
  assert.equal(notifications.at(-1).user, 'user:2');
  assert.equal(notifications.at(-1).payload.signal.type, 'offer');
  assert.equal((await request(2, { type: 'hangup', callId, clientId: calleeClient })).status, 200);
  assert.equal(values.has('call'), false);
  assert.equal(leases.size, 0);
  assert.equal(notifications.at(-1).payload.type, 'call_ended');
  globalThis.fetch = originalFetch;
  database.close();
});

test('a notification that never arrives must not turn accept into a 5xx', async () => {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
  database.run("INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(1,'alice','Alice','h','s'),(2,'bob','Bob','h','s')");
  database.run("INSERT INTO channels(id,name,kind,dm_key,created_by) VALUES(4,'dm','dm','1:2',1)");
  database.run('INSERT INTO channel_members(channel_id,user_id) VALUES(4,1),(4,2)');
  const values = new Map();
  const storage = { get: async key => values.get(key), put: async (key, value) => values.set(key, structuredClone(value)), delete: async keys => { for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key); }, setAlarm: async () => {}, deleteAlarm: async () => {} };
  const env = { DB: createD1Adapter(database), USER_INBOX: { idFromName: name => name, get: () => ({ fetch: async url => {
    if (new URL(url).pathname === '/notify') throw new Error('inbox unavailable');
    return Response.json({ ok: true });
  } }) } };
  try {
    const object = new VoiceCall({ storage }, env);
    const request = (userId, body) => object.fetch(new Request('https://internal/action?roomId=4', { method: 'POST', headers: createVerifiedPrincipalHeaders({ 'Content-Type': 'application/json' }, { userId }), body: JSON.stringify(body) }));
    assert.equal((await request(1, start)).status, 200);
    // 投递失败只是"这一条事件没送到"，通话状态机必须照常前进：
    // 过去这里会 503，客户端收到后直接 fail() → 用户看到"一点接通就断"。
    assert.equal((await request(2, { type: 'accept', callId, clientId: calleeClient, mode: 'auto' })).status, 200);
    assert.equal(object.call.phase, 'accepted');
    assert.equal(object.call.revision, 1);
  } finally {
    database.close();
  }
});
