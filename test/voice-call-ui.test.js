import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('calls are TURN-only in the UI: no P2P switch, relay badge and waiting hint', () => {
  const chatPage = read('frontend/src/pages/ChatPage.vue');
  assert.doesNotMatch(chatPage, /<option value="auto">P2P<\/option>/);
  assert.doesNotMatch(chatPage, /chat-call-mode/);
  const bar = read('frontend/src/components/chat/VoiceCallBar.vue');
  assert.match(bar, /call\.turnOnly/);
  assert.match(bar, /call\.waiting/);
  assert.match(bar, /voice-call-bar__pulse/);
  assert.match(bar, /:data-phase="state\.phase"/);
  for (const locale of ['zh-CN', 'en-US', 'zh-TW']) {
    const source = read(`frontend/src/locales/${locale}.js`);
    for (const key of ['call.turnOnly', 'call.waiting', 'call.muted']) {
      assert.ok(source.includes(`'${key}'`), `${locale} 缺少 ${key}`);
    }
    assert.doesNotMatch(source, /只能使用 P2P|Only P2P is available|只能使用 P2P/);
  }
});

test('ringback is wired to call phases and unlocked on the dial gesture', () => {
  const hook = read('frontend/src/composables/useVoiceCall.ts');
  assert.match(hook, /createCallTones/);
  assert.match(hook, /tones\.setPhase\(next\.phase\)/);
  assert.match(hook, /tones\.unlock\(\)/);
  assert.match(hook, /tones\.stop\(\)/);
  const tones = read('frontend/src/calls/tones.ts');
  assert.match(tones, /RINGBACK_TONE_HZ = 450/);
  assert.match(tones, /setPhase/);
});

test('client pins relay transport and never falls back to STUN/P2P', () => {
  const client = read('frontend/src/calls/client.ts');
  assert.match(client, /iceTransportPolicy: 'relay'/);
  assert.doesNotMatch(client, /CALL_STUN/);
  assert.doesNotMatch(client, /'P2P'/);
  assert.match(client, /normalizeCallMode/);
  const shared = read('shared/voice-call.ts');
  assert.match(shared, /CALL_FORCED_MODE: CallMode = 'relay'/);
  const state = read('worker/src/calls/state.ts');
  assert.match(state, /normalizeCallMode\(action\.mode\)/);
  const room = read('worker/src/do/VoiceCall.ts');
  assert.match(room, /TURN 尚未配置，无法发起通话/);
  assert.match(room, /waitUntil/);
});

test('R2 binding stays wired for uploads when the account enables R2', () => {
  const wrangler = read('wrangler.example.toml');
  assert.match(wrangler, /\[\[r2_buckets\]\]/);
  assert.match(wrangler, /binding = "FILES"/);
  const capabilities = read('worker/src/api/v1.js');
  assert.match(capabilities, /idempotentUploads: Boolean\(c\.env\.FILES\)/);
});
