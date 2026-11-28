// 主叫侧的等待/接通提示音。
// 与 ringer.ts 分工：ringer 是"别人打给我"的来电铃声，这里是我在等对方接听、
// 以及刚接通时的反馈音。两者都用 WebAudio 合成，不依赖任何音频文件。
const RINGBACK_TONE_HZ = 450; // 国内回铃音标准单音，一听就知道在等接听
const RINGBACK_ON_MS = 1_000;
const RINGBACK_CYCLE_MS = 4_000;

export function createCallTones() {
  let context: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let current = 'idle';

  function ensureContext() {
    if (context) return context;
    const Ctor = globalThis.AudioContext || (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    try { context = new Ctor(); } catch { return null; }
    return context;
  }

  // 浏览器要求音频上下文在用户手势里创建/恢复，所以公开一个只做解锁的入口，
  // 由"拨打/接听"按钮的点击同步调用。
  function unlock() {
    const ctx = ensureContext();
    if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => {});
    return Boolean(ctx);
  }

  function tone(ctx: AudioContext, frequencies: number[], startMs: number, durationMs: number, peak = 0.05) {
    const begin = ctx.currentTime + startMs / 1000;
    const end = begin + durationMs / 1000;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, begin);
    gain.gain.linearRampToValueAtTime(peak, begin + 0.02);
    gain.gain.setValueAtTime(peak, Math.max(begin + 0.02, end - 0.06));
    gain.gain.linearRampToValueAtTime(0, end);
    gain.connect(ctx.destination);
    for (const frequency of frequencies) {
      const oscillator = ctx.createOscillator();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      oscillator.connect(gain);
      oscillator.start(begin);
      oscillator.stop(end);
      oscillator.onended = () => oscillator.disconnect();
    }
    setTimeout(() => gain.disconnect(), Math.max(0, (end - ctx.currentTime) * 1000) + 200);
  }

  function ringbackTick() {
    const ctx = ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    tone(ctx, [RINGBACK_TONE_HZ], 0, RINGBACK_ON_MS, 0.05);
  }

  function stop() {
    clearInterval(timer);
    timer = undefined;
    current = 'idle';
  }

  // 按通话阶段切换提示音：calling 循环回铃，connecting 一声提示，connected 上滑两音。
  function setPhase(phase: string) {
    if (phase === current) return;
    const ctx = ensureContext();
    if (phase === 'calling') {
      stop();
      current = 'calling';
      if (!ctx) return;
      void ctx.resume().then(ringbackTick).catch(() => {});
      timer = setInterval(ringbackTick, RINGBACK_CYCLE_MS);
      return;
    }
    if (phase === 'connecting') {
      stop();
      current = 'connecting';
      if (ctx && ctx.state === 'running') tone(ctx, [620], 0, 90, 0.035);
      return;
    }
    if (phase === 'connected') {
      stop();
      current = 'connected';
      if (ctx && ctx.state === 'running') {
        tone(ctx, [660], 0, 120, 0.035);
        tone(ctx, [880], 130, 160, 0.03);
      }
      return;
    }
    stop();
  }

  function close() {
    stop();
    if (context) void context.close().catch(() => {});
    context = null;
  }

  return { unlock, setPhase, stop, close };
}
