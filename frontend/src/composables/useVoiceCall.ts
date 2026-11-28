import { computed, ref, shallowRef } from 'vue';
import api from '../api.js';
import { t } from '../i18n.js';
import { isDemoMode } from '../runtime.js';
import { createVoiceCallClient, type CallSnapshot } from '../calls/client.ts';
import type { CallMode } from '../../../shared/voice-call.ts';
import { createCallRinger } from '../calls/ringer.ts';
import { createCallTones } from '../calls/tones.ts';
import { isCapacitorAndroid, requestNativeMicrophonePermission } from '../capacitor-platform.ts';

export function useVoiceCall({ userId, error, notifyIncoming, shouldRing }) {
  // 通话固定 TURN，保留这个 ref 只是为了兼容 changeMode 的签名。
  const preferredMode = ref<CallMode>('relay');
  const state = shallowRef<CallSnapshot>({ call: null, phase: 'idle', muted: false, route: '', needsPlay: false, duration: 0, micIssue: '' });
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
      const mediaError = {
        NotAllowedError: 'voice.permissionDenied', PermissionDeniedError: 'voice.permissionDenied',
        NotFoundError: 'voice.noMicrophone', DevicesNotFoundError: 'voice.noMicrophone',
        NotReadableError: 'call.micBusy', TrackStartError: 'call.micBusy',
        OverconstrainedError: 'call.micBusy', SecurityError: 'voice.permissionDenied',
      }[cause.name];
      error.value = message?.startsWith('call.') ? t(message)
        : mediaError ? t(mediaError)
        : message || t('call.connectionFailed');
    }
  });
  // 安卓 App 里的 WebView 需要先拿到系统录音权限，否则 getUserMedia 直接拒绝。
  async function ensureNativeMic() {
    if (!isCapacitorAndroid) return true;
    try {
      await requestNativeMicrophonePermission();
      return true;
    } catch {
      error.value = t('voice.permissionDenied');
      return false;
    }
  }
  function start(room) {
    if (isDemoMode) { error.value = t('call.demoUnavailable'); return; }
    if (!globalThis.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) { error.value = t('call.unsupported'); return; }
    // 来电铃声的提示音必须先停：iOS 上它们会把音频会话钉在 playback，
    // 随后采集的麦克风就是静音。
    ringer.stop();
    // 点击本身是用户手势：先把提示音解锁并立刻起回铃音，后续才不会被自动播放策略静音。
    tones.unlock(true);
    if (!isCapacitorAndroid) {
      // 浏览器里保持同步调用链，getUserMedia 必须落在同一个手势任务内。
      void client.start(room, preferredMode.value);
      return;
    }
    void (async () => {
      if (!await ensureNativeMic()) return;
      await client.start(room, preferredMode.value);
    })();
  }
  function receive(event) { void client.receive(event); }
  function changeMode(value: CallMode) {
    preferredMode.value = value;
    void client.switchMode(value);
  }
  function accept() {
    ringer.stop();
    tones.unlock(false);
    if (!isCapacitorAndroid) {
      void client.accept(preferredMode.value);
      return;
    }
    void (async () => {
      if (!await ensureNativeMic()) return;
      await client.accept(preferredMode.value);
    })();
  }
  function hangup() {
    tones.stop();
    ringer.stop();
    void client.hangup();
  }
  return { state, mode, start, receive, changeMode, accept, hangup,
    // WS 重连/切回前台后由页面调用，把可能已经断掉的媒体通道拉回来。
    recover: client.recover,
    toggleMute: client.toggleMute, play: client.play };
}
