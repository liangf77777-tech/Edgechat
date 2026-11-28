// 远端音频输出（对方的说话声）。
//
// 移动浏览器对"没有用户手势的媒体播放"极其严格：Chrome 安卓、部分国产内核会
// 直接 reject element.play()，而且不会有任何可见报错。桌面 Chrome 因为媒体参与度
// 高（MEI）通常直接放行，于是同一份代码在电脑上听得到、在手机上"接通了却没声音"。
//
// 三层兜底：
// 1) 手势内预热：拨打/接听的同步调用链里先让元素播一段静音 WAV，元素由此拿到
//    播放许可；之后换成远端 MediaStream 时不再被自动播放策略拦截。
// 2) 守护续播：每 1s 检查 paused，自动 play()；切后台/来电打断后也能自己接回来。
// 3) 显式播放：仍然失败时把 blocked 交给 UI，由用户点一下（点击手势必定放行）。
//
// 不使用 WebAudio：iOS/安卓上 AudioContext 会抢音频会话，把麦克风顶成静音，
// 那会把"听不到对方"变成"双方都听不到"。
import { toneUrl } from './wav.ts';

const SILENT_MS = 300;
const GUARD_INTERVAL_MS = 1_000;
const BLOCKED_AFTER_FAILURES = 3;

export interface RemoteAudioStatus {
	attached: boolean;
	playing: boolean;
	paused: boolean;
	blocked: boolean;
	unlocked: boolean;
	failures: number;
	readyState: number;
	volume: number;
	muted: boolean;
}

function defaultAudio(): HTMLAudioElement | null {
	if (typeof Audio === 'undefined' || !globalThis.document?.body) return null;
	const element = new Audio();
	// 移动浏览器只给已挂载的媒体元素播放远端流；display:none 在部分内核里会被
	// 判定为不可播放，放到屏幕外 1px 更稳。
	element.style.position = 'fixed';
	element.style.left = '-9999px';
	element.style.top = '0';
	element.style.width = '1px';
	element.style.height = '1px';
	element.style.opacity = '0.01';
	element.style.pointerEvents = 'none';
	element.autoplay = true;
	element.setAttribute?.('playsinline', '');
	element.setAttribute?.('webkit-playsinline', '');
	element.setAttribute?.('aria-hidden', 'true');
	globalThis.document.body.appendChild(element);
	return element;
}

export function createRemoteAudio({ createAudio = defaultAudio }: { createAudio?: () => HTMLAudioElement | null } = {}) {
	let element: HTMLAudioElement | null = null;
	let stream: MediaStream | null = null;
	let silentUrl: string | null = null;
	let unlocked = false;
	let failures = 0;
	let guard: ReturnType<typeof setInterval> | undefined;
	let disposed = false;

	function ensure(): HTMLAudioElement | null {
		if (element) return element;
		if (disposed) return null;
		try {
			element = createAudio();
		} catch {
			element = null;
		}
		if (!element) return null;
		element.autoplay = true;
		element.setAttribute?.('playsinline', '');
		element.setAttribute?.('webkit-playsinline', '');
		try { element.volume = 1; } catch { /* 老 iOS 的 volume 只读 */ }
		element.muted = false;
		return element;
	}

	function startGuard() {
		if (guard || disposed) return;
		guard = setInterval(() => {
			if (disposed || !stream) return;
			const target = ensure();
			if (!target) return;
			// 切后台、来电打断、系统省电都会把元素 pause 掉，这里静默续播。
			if (target.paused) attempt();
		}, GUARD_INTERVAL_MS);
	}

	function stopGuard() {
		clearInterval(guard);
		guard = undefined;
	}

	function attempt(): void {
		const target = ensure();
		if (!target) return;
		target.loop = false;
		// iOS 早期版本的 volume 是只读的，赋值会抛错，不能让它打断播放链路。
		try { if (target.volume === 0) target.volume = 1; } catch { /* 忽略 */ }
		target.muted = false;
		let pending: Promise<void> | undefined;
		try {
			pending = target.play?.() as Promise<void> | undefined;
		} catch {
			pending = undefined;
		}
		if (pending && typeof pending.then === 'function') {
			pending.then(() => { failures = 0; }).catch(() => { failures += 1; });
			return;
		}
		// 老内核不返回 promise：下一拍用 paused 判断。
		setTimeout(() => {
			if (!element) return;
			if (element.paused) failures += 1;
			else failures = 0;
		}, 320);
	}

	/**
	 * 必须在 user gesture 的同一个任务里调用（拨打/接听按钮的 click）。
	 * 播一段静音 WAV 让元素进入 playing 状态，等于向浏览器"登记"播放许可。
	 */
	function unlock(): boolean {
		const target = ensure();
		if (!target) return false;
		if (!silentUrl) silentUrl = toneUrl([], SILENT_MS);
		if (!target.srcObject && silentUrl && !target.src) {
			target.loop = true;
			target.src = silentUrl;
		}
		try { target.volume = 1; } catch { /* 忽略 */ }
		target.muted = false;
		let pending: Promise<void> | undefined;
		try {
			pending = target.play?.() as Promise<void> | undefined;
		} catch {
			pending = undefined;
		}
		if (pending && typeof pending.then === 'function') {
			pending.then(() => { unlocked = true; failures = 0; }).catch(() => { unlocked = false; failures += 1; });
		} else {
			unlocked = !target.paused;
		}
		return unlocked || !target.paused;
	}

	/** 把远端流挂到播放器上；调用时机可以是异步的（ontrack / connected）。 */
	function attach(next: MediaStream): void {
		if (disposed) return;
		stream = next;
		const target = ensure();
		if (!target) return;
		target.loop = false;
		try { target.volume = 1; } catch { /* 忽略 */ }
		target.muted = false;
		if (target.srcObject !== next) {
			// 换源会触发一次 load，upstream 可能把元素 pause 掉，随后必须重新 play。
			target.srcObject = next;
		}
		attempt();
		startGuard();
	}

	/** 连接状态变化时补一次，避免 ontrack 与 connected 的先后顺序差异。 */
	function ensurePlaying(): void {
		if (!stream) return;
		const target = ensure();
		if (!target) return;
		if (target.paused) attempt();
		else if (target.muted) target.muted = false;
		startGuard();
	}

	/**
	 * 最后一道兜底：自动播放被拒且重试无效时，把播放器搬进通话卡片并加上
	 * 原生 controls。用户点一次系统播放键，浏览器必定放行——比"接通了但一直
	 * 没声音、双方互相怀疑"要好得多。只在需要时才会走到这里。
	 */
	function expose(): boolean {
		const target = ensure();
		if (!target || disposed) return false;
		try {
			target.controls = true;
			target.style.position = 'static';
			target.style.left = 'auto';
			target.style.top = 'auto';
			target.style.width = '100%';
			target.style.height = '36px';
			target.style.opacity = '1';
			target.style.pointerEvents = 'auto';
			target.style.marginTop = '4px';
			target.style.order = '99';
			const host = globalThis.document?.querySelector?.('.voice-call-bar');
			if (host && target.parentElement !== host) host.appendChild(target);
			attempt();
			return true;
		} catch {
			return false;
		}
	}

	function status(): RemoteAudioStatus {
		const target = element;
		const paused = target ? target.paused : true;
		return {
			attached: Boolean(stream),
			playing: Boolean(target) && !paused && (target?.readyState ?? 0) >= 2,
			paused,
			blocked: Boolean(stream) && Boolean(target) && paused && failures >= BLOCKED_AFTER_FAILURES,
			unlocked,
			failures,
			readyState: target?.readyState ?? 0,
			volume: target?.volume ?? 0,
			muted: target?.muted ?? true,
		};
	}

	/**
	 * 断开当前远端流但保留播放器与播放许可。
	 * reset() 用它：如果这里把元素销毁，同一页面里的第二通电话会没有远端声音
	 * （播放许可也没了，安卓还会直接拒播）。
	 */
	function detach(): void {
		stream = null;
		stopGuard();
		const target = element;
		if (!target) return;
		try {
			target.loop = false;
			target.pause?.();
			target.srcObject = null;
			target.removeAttribute?.('src');
			target.load?.();
		} catch { /* 忽略 */ }
	}

	function dispose(): void {
		disposed = true;
		stopGuard();
		stream = null;
		if (element) {
			try {
				element.pause();
				element.srcObject = null;
				element.removeAttribute?.('src');
				element.remove?.();
			} catch { /* 忽略 */ }
		}
		element = null;
		if (silentUrl) {
			try { URL.revokeObjectURL?.(silentUrl); } catch { /* 忽略 */ }
			silentUrl = null;
		}
		unlocked = false;
		failures = 0;
	}

	return { unlock, attach, ensurePlaying, expose, status, detach, dispose };
}

export type RemoteAudio = ReturnType<typeof createRemoteAudio>;
