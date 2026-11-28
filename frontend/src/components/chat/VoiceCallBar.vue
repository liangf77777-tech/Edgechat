<script setup lang="ts">
import { computed } from 'vue';
import { Mic, MicOff, Phone, PhoneOff, Volume2 } from '@lucide/vue';
import { useI18n } from '../../i18n.js';
const props = defineProps({ state: { type: Object, required: true } });
defineEmits(['accept', 'hangup', 'mute', 'play']);
const { t } = useI18n();

const initials = computed(() => String(props.state.call?.name || '')
  .trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase().slice(0, 2) || '?');

// 阶段文案集中在这里，避免模板里堆三元表达式；接通后追加计时。
const statusText = computed(() => {
  const phase = props.state.phase;
  if (phase === 'incoming') return t('call.incoming');
  if (phase === 'permission') return t('call.permission');
  if (phase === 'calling') return `${t('call.calling')} · ${t('call.waiting')}`;
  if (phase === 'connecting') return t('call.connecting');
  if (phase === 'connected') return t('call.connected');
  return '';
});
function duration(seconds: number) {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  return `${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// 麦克风异常必须让用户看见：手机上最常见的是"接通了但对方听不到"，
// 与其让双方互相怀疑，不如把采集状态直接摆在通话卡片上。
const micHint = computed(() => {
  const issue = props.state.micIssue;
  if (issue === 'blocked') return t('call.micBlocked');
  if (issue === 'silent') return t('call.micSilent');
  if (issue === 'recovering') return t('call.micRecovering');
  return '';
});

// 接收侧异常：对方在说话但本机一个 RTP 都没收到。
// 这一步必须让用户看见，否则只会被当成"对方没说话"。
const rxHint = computed(() => {
  const issue = props.state.rxIssue;
  if (issue === 'waiting') return t('call.rxWaiting');
  if (issue === 'silent') return t('call.rxSilent');
  return '';
});

// 连接路径用真实协商结果标注：P2P = 直连，TURN = 中继兜底。
// 直连时延迟更低、抖动更少，用户看到也能判断网络质量。
const linkLabel = computed(() => {
  const route = props.state.route;
  if (route === 'P2P') return t('call.p2p');
  if (route === 'TURN') return t('call.relay');
  return t('call.directPreferred');
});
</script>

<template>
  <section
    v-if="state.call"
    class="voice-call-bar"
    :class="`voice-call-bar--${state.phase}`"
    :data-phase="state.phase"
    :aria-label="t('call.voice')"
  >
    <div class="voice-call-bar__avatar" aria-hidden="true">
      <span>{{ initials }}</span>
      <i class="voice-call-bar__pulse" />
    </div>

    <div class="voice-call-bar__identity" role="status" aria-live="polite">
      <strong :title="state.call.name">{{ state.call.name || t('call.voice') }}</strong>
      <span class="voice-call-bar__status">
        {{ statusText }}<template v-if="state.phase === 'connected'"> · {{ duration(state.duration) }}</template>
      </span>
      <span class="voice-call-bar__meta">
        <span
          class="voice-call-bar__pill"
          :class="{ 'voice-call-bar__pill--live': state.phase === 'connected' && state.route === 'P2P' }"
        >{{ linkLabel }}</span>
        <span v-if="state.muted" class="voice-call-bar__pill voice-call-bar__pill--muted">{{ t('call.muted') }}</span>
        <span
          v-if="state.micIssue && ['connecting', 'connected'].includes(state.phase)"
          class="voice-call-bar__pill voice-call-bar__pill--warn"
          role="status"
          :title="micHint"
        >{{ t('call.micWarning') }}</span>
        <span v-if="rxHint" class="voice-call-bar__pill voice-call-bar__pill--warn">{{ t('call.rxWarning') }}</span>
      </span>
      <span v-if="micHint" class="voice-call-bar__hint">{{ micHint }}</span>
      <span v-if="rxHint" class="voice-call-bar__hint">{{ rxHint }}</span>
    </div>

    <div class="voice-call-bar__actions">
      <button
        v-if="state.phase === 'incoming'"
        type="button"
        class="voice-call-bar__accept"
        :aria-label="t('call.accept')"
        :title="t('call.accept')"
        @click="$emit('accept')"
      ><Phone :size="20" /></button>
      <button
        v-if="['connecting', 'connected'].includes(state.phase)"
        type="button"
        :aria-label="state.muted ? t('call.unmute') : t('call.mute')"
        :title="state.muted ? t('call.unmute') : t('call.mute')"
        :aria-pressed="state.muted"
        :class="{ 'is-active': state.muted }"
        @click="$emit('mute')"
      ><MicOff v-if="state.muted" :size="20" /><Mic v-else :size="20" /></button>
      <button
        type="button"
        class="voice-call-bar__hangup"
        :aria-label="state.phase === 'incoming' ? t('call.reject') : t('call.hangup')"
        :title="state.phase === 'incoming' ? t('call.reject') : t('call.hangup')"
        @click="$emit('hangup')"
      ><PhoneOff :size="20" /></button>
    </div>

    <!-- 整行横幅：自动播放被拦时，用户一眼能看到并点一下 -->
    <button
      v-if="state.needsPlay"
      type="button"
      class="voice-call-bar__unmute"
      @click="$emit('play')"
    ><Volume2 :size="16" /><span>{{ t('call.tapToHear') }}</span></button>
  </section>
</template>

<style scoped>
.voice-call-bar {
  position: fixed;
  flex-wrap: wrap;
  z-index: 70;
  top: calc(var(--chat-viewport-offset-top, 0px) + 10px);
  left: 50%;
  transform: translateX(-50%);
  width: min(440px, calc(100vw - 24px));
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: var(--chat-space-md, 12px);
  padding: 10px 12px;
  border: 1px solid var(--chat-line);
  border-radius: 16px;
  background: color-mix(in oklab, var(--chat-paper) 94%, transparent);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  box-shadow: var(--chat-shadow-panel);
  color: var(--chat-ink);
  animation: voice-call-in 160ms ease-out;
}

.voice-call-bar__avatar {
  position: relative;
  flex: 0 0 44px;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: color-mix(in oklab, var(--chat-accent) 16%, var(--chat-paper));
  color: var(--chat-accent);
  font-weight: 700;
  font-size: 15px;
  letter-spacing: 0.02em;
}

.voice-call-bar__avatar span { position: relative; z-index: 1; }

.voice-call-bar__pulse {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  border: 2px solid color-mix(in oklab, var(--chat-accent) 50%, transparent);
  opacity: 0;
}

.voice-call-bar--calling .voice-call-bar__pulse,
.voice-call-bar--connecting .voice-call-bar__pulse,
.voice-call-bar--incoming .voice-call-bar__pulse {
  animation: voice-call-pulse 1.8s ease-out infinite;
}

.voice-call-bar--connected .voice-call-bar__avatar {
  background: color-mix(in oklab, var(--chat-online) 18%, var(--chat-paper));
  color: var(--chat-online);
}

.voice-call-bar__identity { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }

.voice-call-bar__identity strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  line-height: 1.35;
}

.voice-call-bar__status {
  font-size: 12px;
  line-height: 1.4;
  color: var(--chat-muted);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.voice-call-bar__meta { display: flex; align-items: center; gap: 4px; margin-top: 2px; flex-wrap: wrap; }

.voice-call-bar__pill {
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  color: var(--chat-muted);
  background: var(--chat-rail);
}

.voice-call-bar__pill--live { color: var(--chat-online); background: color-mix(in oklab, var(--chat-online) 14%, var(--chat-paper)); }
.voice-call-bar__pill--muted { color: var(--chat-danger); background: var(--chat-danger-soft); }
.voice-call-bar__pill--warn { color: var(--chat-danger); background: var(--chat-danger-soft); }

.voice-call-bar__hint {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 11px;
  line-height: 1.35;
  color: var(--chat-danger);
}

.voice-call-bar__actions { display: flex; align-items: center; gap: 6px; }

/* 自动播放被策略拦住时的整行操作条，比角落里的图标按钮更容易被看到 */
.voice-call-bar__unmute {
  flex: 1 0 100%;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin-top: 2px;
  padding: 8px 10px;
  border: 1px solid color-mix(in oklab, var(--chat-accent) 36%, var(--chat-line));
  border-radius: 10px;
  background: color-mix(in oklab, var(--chat-accent) 12%, var(--chat-paper));
  color: var(--chat-accent);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  animation: voice-call-nudge 1.6s ease-in-out infinite;
}

.voice-call-bar__unmute:active { transform: scale(0.99); }

@keyframes voice-call-nudge {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in oklab, var(--chat-accent) 0%, transparent); }
  50% { box-shadow: 0 0 0 3px color-mix(in oklab, var(--chat-accent) 22%, transparent); }
}

.voice-call-bar__actions button {
  flex: 0 0 40px;
  width: 40px;
  height: 40px;
  border: 0;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--chat-rail);
  color: var(--chat-ink);
  cursor: pointer;
  transition: background 120ms ease, transform 120ms ease;
}

.voice-call-bar__actions button:hover { background: var(--chat-selected); }
.voice-call-bar__actions button:active { transform: scale(0.94); }
.voice-call-bar__actions button:focus-visible { outline: 2px solid var(--chat-accent); outline-offset: 2px; }
.voice-call-bar__actions button.is-active { background: var(--chat-danger-soft); color: var(--chat-danger); }
.voice-call-bar .voice-call-bar__accept { background: var(--chat-online); color: var(--chat-paper); }
.voice-call-bar .voice-call-bar__accept:hover { background: color-mix(in oklab, var(--chat-online) 86%, black); }
.voice-call-bar .voice-call-bar__hangup { background: var(--chat-danger); color: var(--chat-paper); }
.voice-call-bar .voice-call-bar__hangup:hover { background: color-mix(in oklab, var(--chat-danger) 86%, black); }

@keyframes voice-call-in {
  from { opacity: 0; transform: translate(-50%, -6px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}

@keyframes voice-call-pulse {
  0% { opacity: 0.8; transform: scale(1); }
  70% { opacity: 0; transform: scale(1.45); }
  100% { opacity: 0; transform: scale(1.45); }
}

@media (prefers-reduced-motion: reduce) {
  .voice-call-bar { animation: none; }
  .voice-call-bar__pulse { animation: none; }
  .voice-call-bar__unmute { animation: none; }
}

@media (max-width: 600px) {
  .voice-call-bar {
    width: calc(100vw - 16px);
    padding: 8px 10px;
    gap: 8px;
    border-radius: 14px;
  }
  .voice-call-bar__avatar { flex-basis: 40px; width: 40px; height: 40px; font-size: 14px; }
  .voice-call-bar__actions { gap: 4px; }
  .voice-call-bar__actions button { flex-basis: 38px; width: 38px; height: 38px; }
}
</style>
