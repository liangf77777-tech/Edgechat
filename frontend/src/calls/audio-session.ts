// 通话期间的音频会话类型。
//
// iOS Safari 16.4+ 暴露 navigator.audioSession。默认 "auto" 下，只要页面在手势里
// 播放过一次提示音（消息提示音、回铃音），Safari 就会把 AVAudioSession 切成
// playback（只放音不录音），紧接着 getUserMedia 采到的麦克风轨道虽然 readyState
// 是 live，但送出去是静音，表现就是「我能听到对方，对方听不到我」。
// 安卓 Chrome 在 WebAudio 与 WebRTC 抢占音频模式时也会出现同类单向静音。
export const CALL_AUDIO_SESSION_TYPE = 'play-and-record';

type AudioSessionLike = { type?: string };
type CallAudioListener = (active: boolean) => void;

const listeners = new Set<CallAudioListener>();
let active = false;

function audioSession(): AudioSessionLike | null {
	const value = (globalThis.navigator as { audioSession?: AudioSessionLike } | undefined)?.audioSession;
	return value && typeof value === 'object' ? value : null;
}

function applyType(type: string): boolean {
	const session = audioSession();
	if (!session) return false;
	try {
		session.type = type;
		return session.type === type;
	} catch {
		return false;
	}
}

function notify() {
	for (const listener of listeners) {
		try {
			listener(active);
		} catch {
			// 单个订阅者异常不能影响其它音频模块。
		}
	}
}

/** 订阅"是否处于通话中"，消息提示音等 WebAudio 模块用它暂停自己。 */
export function onCallAudioChange(listener: CallAudioListener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function isCallAudioActive(): boolean {
	return active;
}

/** 进入通话：声明同时放音与录音。不支持该 API 的浏览器直接跳过。 */
export function enterCallAudioSession(): boolean {
	const first = !active;
	active = true;
	const applied = applyType(CALL_AUDIO_SESSION_TYPE);
	if (first) notify();
	return applied;
}

/** 每次播放完独立音频后重新确认一次，避免被其它上下文改回 playback。 */
export function reassertCallAudioSession(): void {
	if (active) applyType(CALL_AUDIO_SESSION_TYPE);
}

/** 退出通话：交还给浏览器自动管理，避免影响后续的普通音频播放。 */
export function exitCallAudioSession(): void {
	if (!active) return;
	active = false;
	applyType('auto');
	notify();
}

export function supportsCallAudioSession(): boolean {
	return Boolean(audioSession());
}
