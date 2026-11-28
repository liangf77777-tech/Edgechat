import assert from 'node:assert/strict';
import test from 'node:test';
import { createRemoteAudio } from '../frontend/src/calls/remote-audio.ts';
import { createCallTones } from '../frontend/src/calls/tones.ts';

// 远端音频元素的最小替身：够用判断 paused / srcObject / loop。
function fakeAudio() {
  return {
    paused: true,
    muted: false,
    volume: 1,
    readyState: 0,
    loop: false,
    src: '',
    srcObject: null,
    style: {},
    controls: false,
    plays: 0,
    removed: false,
    play() {
      this.plays += 1;
      this.paused = false;
      this.readyState = 4;
      return Promise.resolve();
    },
    pause() { this.paused = true; },
    remove() { this.removed = true; },
    removeAttribute(name) { if (name === 'src') this.src = ''; },
    setAttribute() {},
  };
}

const liveStream = () => ({ getTracks: () => [{ readyState: 'live' }] });

test('remote audio is unlocked inside the dial gesture with a silent clip', () => {
  const element = fakeAudio();
  const audio = createRemoteAudio({ createAudio: () => element });
  assert.equal(audio.unlock(), true);
  assert.equal(element.plays, 1, '手势内必须先播一次');
  assert.ok(element.src, '空元素直接 play() 会被安卓拒绝，必须给一个可播的静音源');
  assert.equal(element.loop, true, '预热片段循环播放，避免播完掉回 paused');
  assert.equal(element.muted, false, '不能靠静音取巧：安卓只对有声播放授予许可');

  audio.attach(liveStream());
  assert.equal(element.srcObject !== null, true, '远端流挂到同一个元素上，复用已获得的播放许可');
  assert.equal(element.loop, false, '接流后不再循环静音片段');
  assert.equal(element.paused, false);

  audio.dispose();
  assert.equal(element.removed, true);
  assert.equal(element.srcObject, null);
});

test('blocked autoplay is retried and surfaced to the UI after repeated failures', async () => {
  const element = fakeAudio();
  element.play = function play() {
    this.plays += 1;
    // 安卓在缺少手势时既不弹窗也不出声，只返回一个 rejected promise。
    return Promise.reject(new Error('NotAllowedError'));
  };
  const audio = createRemoteAudio({ createAudio: () => element });
  audio.attach(liveStream());
  for (let index = 0; index < 3; index += 1) {
    await new Promise(resolve => setImmediate(resolve));
    audio.ensurePlaying();
  }
  await new Promise(resolve => setImmediate(resolve));
  const status = audio.status();
  assert.equal(status.paused, true);
  assert.equal(status.blocked, true, '连续失败后交给 UI 显示"点这里开启声音"');
  assert.ok(element.plays >= 3, '守护逻辑会不断重试，用户切后台回来也能自己接上');
  audio.dispose();
});

test('call tones never touch WebAudio, so the microphone session survives', () => {
  const started = [];
  class LegacyAudioContext {
    constructor() { started.push('audio-context'); this.state = 'running'; this.destination = {}; }
    createOscillator() { return { frequency: { value: 0 }, connect() {}, start() {}, stop() {}, disconnect() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {}, disconnect() {} }; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  }
  const original = globalThis.AudioContext;
  globalThis.AudioContext = LegacyAudioContext;
  try {
    const element = fakeAudio();
    const tones = createCallTones({ createAudio: () => element });
    tones.unlock(true);
    tones.setPhase('connecting');
    tones.setPhase('connected');
    tones.stop();
    assert.deepEqual(started, [], '提示音链路里不能出现 AudioContext');
  } finally {
    globalThis.AudioContext = original;
  }
});

test('a blocked player can be exposed as a native control instead of staying silent', () => {
  const element = fakeAudio();
  element.play = () => Promise.reject(new Error('NotAllowedError'));
  const host = { children: [], appendChild(node) { this.children.push(node); node.parentElement = this; } };
  const original = globalThis.document;
  globalThis.document = { querySelector: () => host, body: host };
  let audio = null;
  try {
    audio = createRemoteAudio({ createAudio: () => element });
    audio.attach(liveStream());
    assert.equal(audio.expose(), true);
    assert.equal(element.controls, true, '兜底时给出原生播放键');
    assert.equal(host.children.includes(element), true, '播放器被搬进通话卡片');
    assert.equal(element.style.position, 'static');
  } finally {
    // 守护定时器必须显式停掉，否则测试进程不会退出。
    audio?.dispose();
    globalThis.document = original;
  }
});
