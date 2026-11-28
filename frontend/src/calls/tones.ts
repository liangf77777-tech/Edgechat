// 主叫侧的等待/接通提示音。
//
// 不使用 WebAudio：iOS Safari 在手势里先 resume 一个 AudioContext，会把音频会话
// 切成 playback，随后采到的麦克风就是静音（能听到对方、对方听不到我）。
// 改成 <audio> 播放本地合成的 WAV，既没有这个副作用，也不抢通话的音频路由。
import { mountAudioPlayer, toneUrl, type ToneSegment } from './wav.ts';

const RINGBACK_CYCLE_MS = 4000; // 1s 响 + 3s 静，循环
const RINGBACK_ON_MS = 1000;
const RINGBACK_HZ = 450; // 国内回铃音标准单音

const SPECS = {
	ringback: { segments: [{ frequencies: [RINGBACK_HZ], ms: RINGBACK_ON_MS }], totalMs: RINGBACK_CYCLE_MS, loop: true },
	connecting: { segments: [{ frequencies: [620], ms: 90 }], totalMs: 120, loop: false },
	connected: { segments: [{ frequencies: [660], ms: 120 }, { frequencies: [880], ms: 160 }], totalMs: 320, loop: false },
} satisfies Record<string, { segments: ToneSegment[]; totalMs: number; loop: boolean }>;

type ToneKind = keyof typeof SPECS;

export function createCallTones({ createAudio = mountAudioPlayer }: { createAudio?: () => HTMLAudioElement | null } = {}) {
	const elements: Partial<Record<ToneKind, HTMLAudioElement>> = {};
	const urls: string[] = [];
	let current = 'idle';

	function build(kind: ToneKind): HTMLAudioElement | null {
		const existing = elements[kind];
		if (existing) return existing;
		const url = toneUrl(SPECS[kind].segments, SPECS[kind].totalMs);
		if (!url) return null;
		let element: HTMLAudioElement | null = null;
		try {
			element = createAudio();
		} catch {
			element = null;
		}
		if (!element) {
			URL.revokeObjectURL?.(url);
			return null;
		}
		try {
			element.src = url;
			element.loop = SPECS[kind].loop;
			element.preload = 'auto';
			element.volume = 1;
		} catch {
			return null;
		}
		urls.push(url);
		elements[kind] = element;
		return element;
	}

	function play(kind: ToneKind) {
		const element = build(kind);
		if (!element) return;
		try {
			element.currentTime = 0;
			const pending = element.play?.();
			if (pending && typeof pending.catch === 'function') pending.catch(() => {});
		} catch {
			// 自动播放被拦截时通话本身不受影响，静音即可。
		}
	}

	function pause(kind: ToneKind) {
		const element = elements[kind];
		if (!element) return;
		try {
			element.pause?.();
			element.currentTime = 0;
		} catch {
			// 忽略媒体元素状态异常。
		}
	}

	function stop() {
		pause('ringback');
		pause('connecting');
		pause('connected');
		current = 'idle';
	}

	/**
	 * 必须在"拨打/接听"按钮的点击里同步调用：元素在手势里创建，iOS 之后
	 * 才允许它们按时序播放。withRingback 为主叫侧——点下去立刻起回铃音。
	 */
	function unlock(withRingback = false): boolean {
		build('connecting');
		build('connected');
		const ringback = build('ringback');
		if (withRingback) {
			current = 'calling';
			play('ringback');
		}
		return Boolean(ringback);
	}

	function setPhase(phase: string) {
		if (phase === current) return;
		// 授权麦克风期间保持回铃音：用户点下拨打就该听到"在拨"，不要中途断一下。
		if (phase === 'permission') return;
		const previous = current;
		current = phase;
		if (phase === 'calling') {
			play('ringback');
			return;
		}
		if (previous === 'calling') pause('ringback');
		if (phase === 'connecting') play('connecting');
		else if (phase === 'connected') play('connected');
		else {
			pause('connecting');
			pause('connected');
			pause('ringback');
		}
	}

	function close() {
		stop();
		for (const kind of Object.keys(elements) as ToneKind[]) {
			const element = elements[kind];
			delete elements[kind];
			try {
				element?.pause?.();
				element?.remove?.();
			} catch {
				// 忽略已脱离文档的元素。
			}
		}
		for (const url of urls.splice(0)) {
			try {
				URL.revokeObjectURL?.(url);
			} catch {
				// 忽略。
			}
		}
	}

	return { unlock, setPhase, stop, close };
}
