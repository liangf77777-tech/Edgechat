import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('calls prefer direct P2P and label the real transport in the UI', () => {
  const bar = read('frontend/src/components/chat/VoiceCallBar.vue');
  // 连接路径由真实协商结果显示：直连 / 中继 / 直连优先。
  assert.match(bar, /call\.p2p/);
  assert.match(bar, /call\.relay/);
  assert.match(bar, /call\.directPreferred/);
  assert.match(bar, /linkLabel/);
  assert.match(bar, /call\.waiting/);
  assert.match(bar, /voice-call-bar__pulse/);
  assert.match(bar, /:data-phase="state\.phase"/);
  for (const locale of ['zh-CN', 'en-US', 'zh-TW']) {
    const source = read(`frontend/src/locales/${locale}.js`);
    for (const key of ['call.p2p', 'call.relay', 'call.directPreferred', 'call.waiting', 'call.muted']) {
      assert.ok(source.includes(`'${key}'`), `${locale} 缺少 ${key}`);
    }
  }
});

test('ringback is wired to call phases and unlocked on the dial gesture', () => {
  const hook = read('frontend/src/composables/useVoiceCall.ts');
  assert.match(hook, /createCallTones/);
  assert.match(hook, /tones\.setPhase\(next\.phase\)/);
  assert.match(hook, /tones\.unlock\(true\)/);
  assert.match(hook, /tones\.unlock\(false\)/);
  assert.match(hook, /tones\.stop\(\)/);
  // 来电铃声的 AudioContext 必须先关掉再开麦克风，否则 iOS 会把会话钉在 playback。
  assert.ok(hook.indexOf('ringer.stop()') < hook.indexOf('tones.unlock(true)'), 'start 先停铃声再解锁提示音');
  const acceptBlock = hook.slice(hook.indexOf('function accept()'));
  assert.ok(acceptBlock.indexOf('ringer.stop()') < acceptBlock.indexOf('tones.unlock(false)'), 'accept 先停铃声再开麦克风');
  const tones = read('frontend/src/calls/tones.ts');
  assert.match(tones, /RINGBACK_HZ = 450/);
  assert.match(tones, /setPhase/);
  // 提示音与来电铃声都不再创建 AudioContext，避免抢占通话的音频会话。
  assert.match(read('frontend/src/calls/wav.ts'), /createObjectURL/);
  assert.doesNotMatch(read('frontend/src/calls/ringer.ts'), /new AudioContext/);
});

test('mobile calls keep the mic alive: audio session, track repair and no pagehide hangup', () => {
  const client = read('frontend/src/calls/client.ts');
  // iOS/安卓把音频会话切成 playback 是"对方听不到我"的头号原因。
  assert.match(client, /enterCallAudioSession\(\)/);
  assert.match(client, /reassertCallAudioSession\(\)/);
  assert.match(read('frontend/src/calls/audio-session.ts'), /play-and-record/);
  // 约束被拒时退回最宽松的麦克风，而不是直接失败。
  assert.match(client, /getRelaxedMedia/);
  assert.match(client, /sender\?\.replaceTrack/);
  assert.match(client, /media-source/);
  assert.match(client, /micIssue/);
  // 手机锁屏/切后台会触发 pagehide，不能当成挂断。
  const chatPage = read('frontend/src/pages/ChatPage.vue');
  assert.doesNotMatch(chatPage, /addEventListener\('pagehide', voiceCall\.hangup\)/);
  assert.match(chatPage, /addEventListener\('beforeunload', voiceCall\.hangup\)/);
  assert.match(chatPage, /voiceCall\.recover\(\)/);
  // 通话期间消息提示音必须让出音频会话。
  const sound = read('frontend/src/composables/useMessageSound.js');
  assert.match(sound, /isCallAudioActive/);
  assert.match(sound, /onCallAudioChange/);
  // 安卓 App 不再丢弃通话事件。
  const hook = read('frontend/src/composables/useVoiceCall.ts');
  assert.doesNotMatch(hook, /if \(!isCapacitorAndroid\) void client\.receive/, '安卓 WebView 也要处理 call_* 事件');
  assert.match(hook, /void client\.receive\(event\)/);
  assert.match(hook, /requestNativeMicrophonePermission/);
});

test('client prefers direct P2P with TURN as the automatic fallback', () => {
  const client = read('frontend/src/calls/client.ts');
  // 直连优先：只有显式选中继时才把传输策略限制为 relay。
  assert.match(client, /iceTransportPolicy: relayOnly \? 'relay' : 'all'/);
  assert.match(client, /iceCandidatePoolSize/);
  // 断线不做重建，先在同一连接上换 ICE 路径。
  assert.match(client, /iceRestart: true/);
  assert.match(client, /function inbandRestart/);
  // 语音档 opus 参数与抖动缓冲。
  assert.match(client, /preferSpeechProfile/);
  assert.match(client, /jitterBufferTarget/);
  assert.match(client, /selectedRoute/);
  assert.match(client, /onNetworkChange/);
  const shared = read('shared/voice-call.ts');
  assert.match(shared, /CALL_DEFAULT_MODE: CallMode = 'auto'/);
  assert.match(shared, /CALL_STUN_SERVERS/);
  assert.match(shared, /CALL_DIRECT_CONNECT_TIMEOUT_MS/);
  const turn = read('worker/src/calls/turn.ts');
  assert.match(turn, /stunIceServers/);
  assert.match(turn, /callIceServers/, 'TURN 不可用时退回 STUN-only，而不是禁止通话');
  const state = read('worker/src/calls/state.ts');
  assert.match(state, /normalizeCallMode\(action\.mode\)/);
  const room = read('worker/src/do/VoiceCall.ts');
  assert.match(room, /waitUntil/);
  // 缺少 TURN 不再拦截发起/接听。
  assert.doesNotMatch(room, /TURN 尚未配置，无法发起通话/);
});

test('R2 binding stays wired for uploads when the account enables R2', () => {
  const wrangler = read('wrangler.example.toml');
  assert.match(wrangler, /\[\[r2_buckets\]\]/);
  assert.match(wrangler, /binding = "FILES"/);
  const capabilities = read('worker/src/api/v1.js');
  assert.match(capabilities, /idempotentUploads: Boolean\(c\.env\.FILES\)/);
});

test('remote audio is unlocked on the dial gesture and its failures are visible', () => {
  const client = read('frontend/src/calls/client.ts');
  // 远端播放器统一由 remote-audio 管理，本地不再自己 new Audio()。
  assert.match(client, /createRemoteAudio/);
  assert.match(client, /remoteAudio\.unlock\(\)/);
  assert.match(client, /trackInbound/);
  // 关键顺序：拨号/接听的手势里先把播放许可登记下来，再走采集。
  const startBlock = client.slice(client.indexOf('async function start(room'), client.indexOf('async function accept(mode'));
  assert.ok(startBlock.indexOf('remoteAudio.unlock()') < startBlock.indexOf('prepareMedia'), 'start 在采集前解锁远端播放');
  const acceptBlock = client.slice(client.indexOf('async function accept(mode'), client.indexOf('function localAudioTrack'));
  assert.ok(acceptBlock.indexOf('remoteAudio.unlock()') < acceptBlock.indexOf('prepareMedia'), 'accept 同样先解锁');

  const audio = read('frontend/src/calls/remote-audio.ts');
  assert.match(audio, /toneUrl\(\[\], SILENT_MS\)/, '用力静音片段预热，空元素 play() 会被安卓拒绝');
  assert.match(audio, /BLOCKED_AFTER_FAILURES/);
  assert.match(audio, /setInterval/, '守护续播，切后台回来能自己接上');

  const bar = read('frontend/src/components/chat/VoiceCallBar.vue');
  assert.match(bar, /voice-call-bar__unmute/, '被拦截时要给整行横幅，不能只在角落放个图标');
  assert.match(bar, /call\.tapToHear/);
  assert.match(bar, /rxIssue/);

  for (const locale of ['zh-CN', 'en-US', 'zh-TW']) {
    const source = read(`frontend/src/locales/${locale}.js`);
    for (const key of ['call.tapToHear', 'call.rxWarning', 'call.rxWaiting', 'call.rxSilent']) {
      assert.ok(source.includes(`'${key}'`), `${locale} 缺少 ${key}`);
    }
  }
});

test('the audio session is declared before the ringback plays', () => {
  const hook = read('frontend/src/composables/useVoiceCall.ts');
  assert.match(hook, /enterCallAudioSession/);
  const startBlock = hook.slice(hook.indexOf('function start(room)'));
  assert.ok(startBlock.indexOf('enterCallAudioSession()') < startBlock.indexOf('tones.unlock(true)'),
    '必须先声明边放边录，再播回铃音，否则 iOS 会把会话钉在 playback');
  const acceptBlock = hook.slice(hook.indexOf('function accept()'));
  assert.ok(acceptBlock.indexOf('enterCallAudioSession()') < acceptBlock.indexOf('tones.unlock(false)'));
});
