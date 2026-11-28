// 通话相关的提示音统一由本地合成的 WAV + <audio> 播放。
//
// 为什么不用 WebAudio：iOS Safari 里任何一次 AudioContext 播放都会把
// AVAudioSession 切成 playback，正在采集的麦克风随即变成静音；安卓 Chrome
// 在 WebAudio 与 WebRTC 抢占音频模式时也会出现同样的单向静音。
// 只用 <audio> 就没有这个副作用，也不需要处理振荡器排程。
const SAMPLE_RATE = 8_000;
const PEAK = 0.09;
const FADE_IN = Math.max(1, Math.round(0.012 * SAMPLE_RATE));
const FADE_OUT = Math.max(1, Math.round(0.02 * SAMPLE_RATE));

export type ToneSegment = { frequencies: number[]; ms: number };

function renderPcm(segments: ToneSegment[], totalMs: number): Float32Array {
	const total = Math.max(1, Math.round((totalMs * SAMPLE_RATE) / 1000));
	const samples = new Float32Array(total);
	let cursor = 0;
	for (const segment of segments) {
		const count = Math.round((segment.ms * SAMPLE_RATE) / 1000);
		for (let index = 0; index < count && cursor + index < total; index += 1) {
			const seconds = index / SAMPLE_RATE;
			let value = 0;
			for (const frequency of segment.frequencies) value += Math.sin(2 * Math.PI * frequency * seconds);
			value /= segment.frequencies.length;
			// 首尾淡入淡出，避免爆音。
			const fade = Math.min(1, index / FADE_IN, (count - index) / FADE_OUT);
			samples[cursor + index] = value * PEAK * Math.max(0, fade);
		}
		cursor += count;
	}
	return samples;
}

function wavBlob(samples: Float32Array): Blob | null {
	if (typeof Blob === 'undefined') return null;
	const buffer = new ArrayBuffer(44 + samples.length * 2);
	const view = new DataView(buffer);
	const tag = (offset: number, text: string) => {
		for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
	};
	tag(0, 'RIFF');
	view.setUint32(4, 36 + samples.length * 2, true);
	tag(8, 'WAVE');
	tag(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // 单声道
	view.setUint32(24, SAMPLE_RATE, true);
	view.setUint32(28, SAMPLE_RATE * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	tag(36, 'data');
	view.setUint32(40, samples.length * 2, true);
	for (let index = 0; index < samples.length; index += 1) {
		const sample = Math.max(-1, Math.min(1, samples[index]));
		view.setInt16(44 + index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
	}
	return new Blob([buffer], { type: 'audio/wav' });
}

/** 生成一段可直接喂给 <audio src> 的本地音频地址。 */
export function toneUrl(segments: ToneSegment[], totalMs: number): string | null {
	if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
	const blob = wavBlob(renderPcm(segments, totalMs));
	return blob ? URL.createObjectURL(blob) : null;
}

/**
 * 创建一个挂在文档里的隐藏播放器。
 * 移动浏览器只给已挂载的媒体元素播放声音；display:none 在部分内核里会被判定
 * 为不可播放，所以放到屏幕外 1px。
 */
export function mountAudioPlayer(): HTMLAudioElement | null {
	if (typeof Audio === 'undefined' || !globalThis.document?.body) return null;
	const element = new Audio();
	element.style.position = 'fixed';
	element.style.left = '-9999px';
	element.style.width = '1px';
	element.style.height = '1px';
	element.style.opacity = '0.01';
	element.style.pointerEvents = 'none';
	element.autoplay = false;
	element.setAttribute?.('playsinline', '');
	element.setAttribute?.('webkit-playsinline', '');
	element.setAttribute?.('aria-hidden', 'true');
	globalThis.document.body.appendChild(element);
	return element;
}
