const DEFAULT_RECONNECT_DELAYS = [1000, 2000, 5000];
// 握手迟迟不完成（移动网络切换时 TCP 连接被黑洞、代理静默丢包）也必须有个上限，
// 否则 socket 会永远停在 CONNECTING：既不报错也不断开，connect() 认为"正在连"
// 而拒绝重试，用户只能刷新页面才能收发消息。
const CONNECT_TIMEOUT_MS = 10_000;
// 应用层心跳。浏览器 JS 发不出 WebSocket 协议级 ping，只能靠业务帧：
// 服务端用 setWebSocketAutoResponse 直接回 pong（不会唤醒 Durable Object）。
const PING_FRAME = '{"type":"ping"}';
const PING_INTERVAL_MS = 15_000;
// 连续两拍心跳都没有任何回帧（第三拍即约 45 秒）就判定连接已被中间设备
// 静默切断。用"计数"而不是"比较时间戳"：省电模式下定时器与 Date 都可能被拉长。
const PING_MISS_LIMIT = 2;

// Node 里未清理的定时器会拖住事件循环；浏览器不支持 unref，包一层。
function relaxTimer(timer) {
	try {
		timer?.unref?.();
	} catch {
		/* 浏览器没有 unref */
	}
	return timer;
}

function isSocketOpen(socket) {
	return socket?.readyState === 1;
}

function shouldReconnectByDefault(event) {
	const code = Number(event?.code || 0);
	// 1008 也会被后端用于瞬时会话校验失败（KV 抖动、会话续期竞态），
	// 它不等于失去访问权限；直接停重连会让页面只能靠刷新恢复接收。
	// 真正该停下的只有主动关闭与明确的授权/房间拒绝码。
	return ![1000, 4401, 4403].includes(code);
}

function frameToText(frame) {
	if (typeof frame === "string") {
		return frame;
	}
	if (frame instanceof ArrayBuffer) {
		return new TextDecoder().decode(frame);
	}
	if (ArrayBuffer.isView(frame)) {
		return new TextDecoder().decode(frame);
	}
	return String(frame ?? "");
}

export function parseRealtimeFrame(frame) {
	const text = frameToText(frame);
	try {
		return JSON.parse(text);
	} catch {
		return { type: "system", message: text };
	}
}

export function createRealtimeSession({
	openConnection,
	onMessage,
	onStatus,
	onClose,
	onRecover = () => {},
	shouldReconnect = shouldReconnectByDefault,
	reconnectDelays = DEFAULT_RECONNECT_DELAYS,
	parseFrame = parseRealtimeFrame,
}) {
	let activeSocket = null;
	let activeKey = "";
	let connectingSocket = null;
	let connectingKey = "";
	let connectionGeneration = 0;
	let reconnectTimer = null;
	let reconnectAttempt = 0;
	let desiredConnection = null;
	// 连接存活探测：opened 计时器 + 心跳定时器 + 最近一次收到任意帧的时间。
	let connectTimer = null;
	let pulseTimer = null;
	let silentPings = 0;
	const intentionallyClosingSockets = new WeakSet();
	const deferredCloseSockets = new Set();

	function emitStatus(event) {
		onStatus?.(event);
	}

	function stopLiveness() {
		clearInterval(pulseTimer);
		pulseTimer = null;
		clearTimeout(connectTimer);
		connectTimer = null;
	}

	function armLiveness(socket) {
		stopLiveness();
		silentPings = 0;
		pulseTimer = relaxTimer(setInterval(() => {
			if (socket !== activeSocket || !isSocketOpen(socket)) {
				stopLiveness();
				return;
			}
			// 半开连接的特征：send 不报错，但对端永远不会回来。
			if (silentPings >= PING_MISS_LIMIT) {
				dropSocket(socket, "stale");
				return;
			}
			silentPings += 1;
			try {
				socket.send(PING_FRAME);
			} catch {
				dropSocket(socket, "ping-failed");
			}
		}, PING_INTERVAL_MS));
	}

	// 主动丢弃一条已经不可用的连接：关掉之后 close 回调会走正常重连路径，
	// 不必在这里手写第二套重试逻辑。
	function dropSocket(socket, reason) {
		if (!socket) {
			return;
		}
		stopLiveness();
		try {
			socket.close(4000, reason);
		} catch {
			/* 已经关闭 */
		}
	}

	function markSocketForClose(socket) {
		if (!socket) {
			return;
		}

		intentionallyClosingSockets.add(socket);
		try {
			socket.close();
		} catch {
			intentionallyClosingSockets.delete(socket);
		}
	}

	function clearReconnectTimer() {
		if (reconnectTimer !== null) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
	}

	function flushDeferredSockets(exceptSocket = null) {
		for (const socket of deferredCloseSockets) {
			deferredCloseSockets.delete(socket);
			if (!socket || socket === exceptSocket) {
				continue;
			}
			if (socket === activeSocket) {
				activeSocket = null;
				activeKey = "";
			}
			markSocketForClose(socket);
		}
	}

	function scheduleReconnect(event, generation) {
		if (
			!desiredConnection ||
			generation !== connectionGeneration ||
			!shouldReconnect(event)
		) {
			return;
		}

		const delay = reconnectDelays[
			Math.min(reconnectAttempt, reconnectDelays.length - 1)
		];
		reconnectAttempt += 1;
		clearReconnectTimer();
		emitStatus({
			status: "reconnecting",
			key: desiredConnection.key,
			delay,
		});
		reconnectTimer = relaxTimer(setTimeout(() => {
			reconnectTimer = null;
			if (desiredConnection && generation === connectionGeneration) {
				startConnection(desiredConnection.key, desiredConnection.params, true);
			}
		}, delay));
	}

	function handleConnectionStatus(event, socket, generation, key, reconnecting = false) {
		if (intentionallyClosingSockets.has(socket)) {
			if (event.status === "closed") {
				intentionallyClosingSockets.delete(socket);
				deferredCloseSockets.delete(socket);
			}
			return;
		}

		if (generation !== connectionGeneration || socket !== connectingSocket && socket !== activeSocket) {
			return;
		}

		if (event.status === "open") {
			activeSocket = socket;
			activeKey = key;
			connectingSocket = null;
			connectingKey = "";
			reconnectAttempt = 0;
			clearTimeout(connectTimer);
			connectTimer = null;
			armLiveness(socket);
			flushDeferredSockets(socket);
			emitStatus({ ...event, key });
			// 断连期间服务端广播不会补发，重连成功后由调用方拉一次历史补齐时间线。
			if (reconnecting) onRecover?.({ key });
			return;
		}

		if (event.status === "error") {
			flushDeferredSockets(socket);
			emitStatus({ ...event, key });
			return;
		}

		if (event.status === "closed") {
			if (socket === connectingSocket) {
				connectingSocket = null;
				connectingKey = "";
				clearTimeout(connectTimer);
				connectTimer = null;
			}
			if (socket === activeSocket) {
				activeSocket = null;
				activeKey = "";
				stopLiveness();
			}
			flushDeferredSockets(socket);
			emitStatus({ ...event, key });
			onClose?.({ ...event, key });
			scheduleReconnect(event, generation);
		}
	}

	function startConnection(key, params, reconnecting = false) {
		const generation = connectionGeneration + 1;
		connectionGeneration = generation;
		if (connectingSocket) {
			// 尚未建立的旧连接没有承载业务消息，切换意图时立即关闭，避免留下无法复用的幽灵连接。
			markSocketForClose(connectingSocket);
			connectingSocket = null;
			connectingKey = "";
		}
		if (activeSocket) {
			deferredCloseSockets.add(activeSocket);
		}

		emitStatus({ status: reconnecting ? "reconnecting" : "connecting", key });
		let socket = null;
		const queuedStatuses = [];
		const queuedMessages = [];
		socket = openConnection(params, {
			onStatus(event) {
				if (!socket) {
					queuedStatuses.push(event);
					return;
				}
				handleConnectionStatus(event, event.socket || socket, generation, key, reconnecting);
			},
			onMessage(frame, sourceSocket) {
				if (!socket) {
					queuedMessages.push([frame, sourceSocket]);
					return;
				}
				// 任何一帧入站（包括心跳 pong）都证明这条链路还活着。
				silentPings = 0;
				if (
					generation !== connectionGeneration ||
					sourceSocket !== activeSocket ||
					activeKey !== key
				) {
					return;
				}
				onMessage?.(parseFrame(frame), { key, socket: sourceSocket });
			},
		});
		connectingSocket = socket;
		connectingKey = key;
		// 握手卡死（对方主机被运营商黑洞、代理吃掉了 SYN）不会触发任何事件，
		// 只能自己计时：到点仍然没 open 就丢掉，交给重连逻辑重新握手。
		clearTimeout(connectTimer);
		connectTimer = relaxTimer(setTimeout(() => {
			connectTimer = null;
			if (generation !== connectionGeneration || socket !== connectingSocket) {
				return;
			}
			if (isSocketOpen(socket)) {
				return;
			}
			dropSocket(socket, "connect-timeout");
		}, CONNECT_TIMEOUT_MS));
		for (const event of queuedStatuses) {
			handleConnectionStatus(event, event.socket || socket, generation, key, reconnecting);
		}
		for (const [frame, sourceSocket] of queuedMessages) {
			if (
				generation === connectionGeneration &&
				sourceSocket === activeSocket &&
				activeKey === key
			) {
				onMessage?.(parseFrame(frame), { key, socket: sourceSocket });
			}
		}
	}

	function connect(key, params = {}) {
		if (!key) {
			return;
		}

		desiredConnection = { key, params };
		clearReconnectTimer();
		if (
			(connectingKey === key && connectingSocket?.readyState === 0) ||
			(activeKey === key && isSocketOpen(activeSocket))
		) {
			return;
		}

		startConnection(key, params);
	}

	function disconnect() {
		desiredConnection = null;
		connectionGeneration += 1;
		reconnectAttempt = 0;
		clearReconnectTimer();
		stopLiveness();
		flushDeferredSockets();
		markSocketForClose(connectingSocket);
		markSocketForClose(activeSocket);
		connectingSocket = null;
		connectingKey = "";
		activeSocket = null;
		activeKey = "";
		emitStatus({ status: "closed", key: "" });
	}

	// 回到前台 / 网络恢复时立刻检查一次：手机锁屏会把 WS 挂成"看似连着"的
	// 半开状态，等心跳超时最多要 45 秒，这期间发消息必然失败。
	function reconnectNow() {
		if (!desiredConnection) {
			return;
		}
		if (isOpenFor(desiredConnection.key)) {
			return;
		}
		connect(desiredConnection.key, desiredConnection.params);
	}

	function isOpenFor(key) {
		return activeKey === key && isSocketOpen(activeSocket);
	}

	function send(data, key) {
		if (!isOpenFor(key)) {
			return false;
		}
		try {
			activeSocket.send(data);
			return true;
		} catch {
			// 连接正在关闭：close 事件马上会到，交给重连逻辑处理即可，
			// 这里只如实报告"没发出去"，让上层的重试队列接手。
			return false;
		}
	}

	try {
		globalThis.addEventListener?.("online", reconnectNow);
		globalThis.document?.addEventListener?.("visibilitychange", () => {
			if (globalThis.document?.visibilityState === "visible") {
				reconnectNow();
			}
		});
	} catch {
		/* 非浏览器环境 */
	}

	return {
		connect,
		disconnect,
		isOpenFor,
		send,
		reconnectNow,
	};
}
