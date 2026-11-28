import { computed, ref, shallowRef } from 'vue';
import api from '../api.js';
import { t } from '../i18n.js';
import { isDemoMode } from '../runtime.js';
import { createVoiceCallClient, type CallSnapshot } from '../calls/client.ts';
import type { CallMode } from '../../../shared/voice-call.ts';
import { createCallRinger } from '../calls/ringer.ts';
import { createCallTones } from '../calls/tones.ts';
import { isCapacitorAndroid } from '../capacitor-platform.ts';

export function useVoiceCall({ userId, error, notifyIncoming, shouldRing }) {
  // 通话固定 TURN，保留这个 ref 只是为了兼容 changeMode 的签名。
  const preferredMode = ref<CallMode>('relay');
  const state = shallowRef<CallSnapshot>({ call: null, phase: 'idle', muted: false, route: '', needsPlay: false, duration: 0 });
  const mode = computed(() => state.value.call && ['connecting', 'connected'].includes(state.value.phase)
    ? state.value.call.mode : preferredMode.value);
  const ringer = createCallRinger();
  // 主叫等待音 / 接通提示音；来电铃声仍由 ringer 负责。
  const tones = createCallTones();
  const client = createVoiceCallClient({ api, userId,
    onChange: next => {
      if (next.phase === 'incoming' && state.value.phase !== 'incoming') {
        if (shouldRing(next.call)) ringer.start();
        if (document.visibilityState === 'hidden') notifyIncoming(next.call);
      } else if (next.phase !== 'incoming') {
        ringer.stop();
      }
      tones.setPhase(next.phase);
      state.value = next;
    },
    onError: cause => {
      const message = cause.message;
      const mediaError = { NotAllowedError: 'voice.permissionDenied', NotFoundError: 'voice.noMicrophone', NotReadableError: 'voice.startFailed' }[cause.name];
      error.value = message?.startsWith('call.') ? t(message)
        : mediaError ? t(mediaError)
        : message || t('call.connectionFailed');
    }
  });
  function start(room) {
    if (isDemoMode) { error.value = t('call.demoUnavailable'); return; }
    if (!globalThis.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) { error.value = t('call.unsupported'); return; }
    // 点击本身是用户手势：先把音频上下文解锁，后续回铃音才不会被自动播放策略静音。
    tones.unlock();
    void client.start(room, preferredMode.value);
  }
  function receive(event) { if (!isCapacitorAndroid) void client.receive(event); }
  function changeMode(value: CallMode) {
    preferredMode.value = value;
    void client.switchMode(value);
  }
  function accept() {
    tones.unlock();
    void client.accept(preferredMode.value);
  }
  function hangup() {
    tones.stop();
    ringer.stop();
    void client.hangup();
  }
  return { state, mode, start, receive, changeMode, accept, hangup,
    toggleMute: client.toggleMute, play: client.play };
}
