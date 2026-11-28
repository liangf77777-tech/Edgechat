// 来电铃声。
// 同样不用 WebAudio：接听前先创建/恢复 AudioContext 会把 iOS 的音频会话钉在
// playback，紧接着打开麦克风就变成单向通话。这里用本地合成的 WAV + <audio>。
import { mountAudioPlayer, toneUrl } from './wav.ts';

const RING_HZ = [440, 480];
const RING_ON_MS = 800;
const RING_CYCLE_MS = 3000;
const VIBRATION = [600, 400, 600];

export function createCallRinger({ createAudio = mountAudioPlayer }: { createAudio?: () => HTMLAudioElement | null } = {}) {
	let element: HTMLAudioElement | null = null;
	let url: string | null = null;
	let vibrateTimer: ReturnType<typeof setInterval> | undefined;
	let ringing = false;

	function clearVibration() {
		clearInterval(vibrateTimer);
		vibrateTimer = undefined;
		try {
			globalThis.navigator?.vibrate?.(0);
		} catch {
			// iOS Safari 不支持震动，静默忽略。
		}
	}

	function resumeVibration() {
		clearVibration();
		// 口袋里也能感知来电：600ms 震 / 400ms 停，与铃声同周期。
		try {
			globalThis.navigator?.vibrate?.(VIBRATION);
		} catch {
			// 忽略不支持的环境。
		}
		vibrateTimer = setInterval(() => {
			try {
				globalThis.navigator?.vibrate?.(VIBRATION);
			} catch {
				// 忽略。
			}
		}, RING_CYCLE_MS);
	}

	function stop() {
		ringing = false;
		clearVibration();
		if (element) {
			try {
				element.pause();
				element.remove?.();
			} catch {
				// 忽略已脱离文档的元素。
			}
		}
		element = null;
		if (url) {
			try {
				URL.revokeObjectURL?.(url);
			} catch {
				// 忽略。
			}
			url = null;
		}
	}

	function start() {
		if (ringing) return;
		ringing = true;
		resumeVibration();
		if (!url) url = toneUrl([{ frequencies: RING_HZ, ms: RING_ON_MS }], RING_CYCLE_MS);
		if (!url) return;
		try {
			if (!element) {
				element = createAudio();
				if (!element) return;
				element.src = url;
				element.loop = true;
				element.preload = 'auto';
				element.volume = 1;
			}
			element.currentTime = 0;
			const pending = element.play?.();
			if (pending && typeof pending.catch === 'function') pending.catch(() => {});
		} catch {
			// 自动播放被拦截时仍有来电卡片和震动，不能为了响铃丢弃提示。
		}
	}

	return { start, stop };
}
