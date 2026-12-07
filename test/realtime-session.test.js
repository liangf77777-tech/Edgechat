import assert from "node:assert/strict";
import test from "node:test";

import {
	createRealtimeSession,
	parseRealtimeFrame,
} from "../frontend/src/realtime-session.js";

function createSocketHarness() {
	const sockets = [];
	function openConnection(params, handlers) {
		const socket = {
			params,
			handlers,
			readyState: 0,
			closeCalls: 0,
			sent: [],
			close() {
				this.closeCalls += 1;
				this.readyState = 3;
			},
			send(data) {
				this.sent.push(data);
			},
			emitStatus(event) {
				if (event.status === "open") {
					this.readyState = 1;
				}
				if (event.status === "closed") {
					this.readyState = 3;
				}
				this.handlers.onStatus(event);
			},
			emitMessage(payload) {
				this.handlers.onMessage(payload, this);
			},
		};
		sockets.push(socket);
		return socket;
	}

	return { openConnection, sockets };
}

test("同一 key 在连接建立前重复 connect 只创建一条连接", () => {
	const harness = createSocketHarness();
	const session = createRealtimeSession({ openConnection: harness.openConnection });

	session.connect("room:1", { roomId: 1 });
	session.connect("room:1", { roomId: 1 });

	assert.equal(harness.sockets.length, 1);
	assert.equal(harness.sockets[0].closeCalls, 0);
});

test("切换 key 会关闭尚未建立的旧连接并丢弃旧事件", () => {
	const harness = createSocketHarness();
	const messages = [];
	const session = createRealtimeSession({
		openConnection: harness.openConnection,
		onMessage(payload) {
			messages.push(payload);
		},
	});

	session.connect("room:1", { roomId: 1 });
	const oldSocket = harness.sockets[0];
	session.connect("room:2", { roomId: 2 });
	const currentSocket = harness.sockets[1];

	assert.equal(oldSocket.closeCalls, 1);
	oldSocket.emitStatus({ status: "open" });
	oldSocket.emitMessage(JSON.stringify({ id: "stale" }));
	currentSocket.emitStatus({ status: "open" });
	currentSocket.emitMessage(JSON.stringify({ id: "current" }));

	assert.deepEqual(messages, [{ id: "current" }]);
	assert.equal(session.isOpenFor("room:2"), true);
});

test("协议解析集中处理 JSON、文本与二进制帧", () => {
	assert.deepEqual(parseRealtimeFrame('{"type":"message","id":1}'), {
		type: "message",
		id: 1,
	});
	assert.deepEqual(parseRealtimeFrame("plain text"), {
		type: "system",
		message: "plain text",
	});
	const bytes = new TextEncoder().encode('{"type":"pong"}');
	assert.deepEqual(parseRealtimeFrame(bytes.buffer), { type: "pong" });
	assert.deepEqual(parseRealtimeFrame(bytes.subarray(0)), { type: "pong" });
});

test("同步 open/message 回调不会因 transport 初始化时序丢失", () => {
	const messages = [];
	const statuses = [];
	const session = createRealtimeSession({
		openConnection(_params, handlers) {
			const socket = {
				readyState: 1,
				close() {},
				send() {},
			};
			handlers.onStatus({ status: "open", socket });
			handlers.onMessage('{"type":"ready"}', socket);
			return socket;
		},
		onStatus(event) {
			statuses.push(event.status);
		},
		onMessage(message) {
			messages.push(message);
		},
	});

	session.connect("room:1");
	assert.deepEqual(statuses, ["connecting", "open"]);
	assert.deepEqual(messages, [{ type: "ready" }]);
	assert.equal(session.isOpenFor("room:1"), true);
});

test("send 只向当前已打开连接发送", () => {
	const harness = createSocketHarness();
	const session = createRealtimeSession({ openConnection: harness.openConnection });
	session.connect("room:1");
	assert.equal(session.send("before-open", "room:1"), false);
	harness.sockets[0].emitStatus({ status: "open" });
	assert.equal(session.send("hello", "room:1"), true);
	assert.deepEqual(harness.sockets[0].sent, ["hello"]);
});

test("新连接打开后才关闭仍在服务的旧连接", () => {
	const harness = createSocketHarness();
	const session = createRealtimeSession({ openConnection: harness.openConnection });

	session.connect("room:1");
	const oldSocket = harness.sockets[0];
	oldSocket.emitStatus({ status: "open" });
	session.connect("room:2");
	const currentSocket = harness.sockets[1];

	assert.equal(oldSocket.closeCalls, 0);
	currentSocket.emitStatus({ status: "open" });
	assert.equal(oldSocket.closeCalls, 1);
});

test("策略关闭码不重连，网络关闭会重连", async () => {
	const harness = createSocketHarness();
	const session = createRealtimeSession({
		openConnection: harness.openConnection,
		reconnectDelays: [0],
	});

	session.connect("room:1");
	harness.sockets[0].emitStatus({ status: "open" });
	harness.sockets[0].emitStatus({ status: "closed", code: 4403 });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(harness.sockets.length, 1);

	session.connect("room:1");
	harness.sockets[1].emitStatus({ status: "open" });
	harness.sockets[1].emitStatus({ status: "closed", code: 1006 });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(harness.sockets.length, 3);
});

test("disconnect 会取消待执行的重连", async () => {
	const harness = createSocketHarness();
	const session = createRealtimeSession({
		openConnection: harness.openConnection,
		reconnectDelays: [5],
	});

	session.connect("room:1");
	harness.sockets[0].emitStatus({ status: "open" });
	harness.sockets[0].emitStatus({ status: "closed", code: 1006 });
	session.disconnect();
	await new Promise((resolve) => setTimeout(resolve, 15));

	assert.equal(harness.sockets.length, 1);
	assert.equal(session.isOpenFor("room:1"), false);
});

test("1008 瞬时校验失败仍自动重连", async () => {
	const harness = createSocketHarness();
	const session = createRealtimeSession({
		openConnection: harness.openConnection,
		reconnectDelays: [0],
	});

	session.connect("room:1");
	harness.sockets[0].emitStatus({ status: "open" });
	harness.sockets[0].emitStatus({
		status: "closed",
		code: 1008,
		reason: "Unauthorized",
	});
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(harness.sockets.length, 2, "1008 不再把连接永久判死");
});

test("重连成功后触发 onRecover，用于补拉断连期间的历史", async () => {
	const harness = createSocketHarness();
	const recovered = [];
	const session = createRealtimeSession({
		openConnection: harness.openConnection,
		reconnectDelays: [0],
		onRecover(event) {
			recovered.push(event.key);
		},
	});

	session.connect("room:1");
	harness.sockets[0].emitStatus({ status: "open" });
	assert.deepEqual(recovered, [], "首次连接不需要补拉");
	harness.sockets[0].emitStatus({ status: "closed", code: 1006 });
	await new Promise((resolve) => setTimeout(resolve, 5));
	harness.sockets[1].emitStatus({ status: "open" });
	assert.deepEqual(recovered, ["room:1"]);
});

// 带"关闭即回调"的 socket：真实 WebSocket 调 close() 之后一定会收到 close 事件，
// 而 createSocketHarness 的假 socket 不会，这里单独模拟这条契约。
function createClosableHarness() {
	const sockets = [];
	function openConnection(params, handlers) {
		const socket = {
			params,
			handlers,
			readyState: 0,
			sent: [],
			closeCalls: 0,
			send(data) {
				this.sent.push(data);
			},
			close(code = 1000, reason = "") {
				this.closeCalls += 1;
				const wasOpen = this.readyState === 1;
				this.readyState = 3;
				if (this.closeCalls === 1) {
					handlers.onStatus({ status: "closed", socket: this, code, reason, wasOpen });
				}
			},
			open() {
				this.readyState = 1;
				handlers.onStatus({ status: "open", socket: this });
			},
			emitMessage(payload) {
				handlers.onMessage(payload, this);
			},
		};
		sockets.push(socket);
		return socket;
	}
	return { openConnection, sockets };
}

test("握手卡死不再永久停留：超时后丢弃并重新握手", async (context) => {
	context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const harness = createClosableHarness();
	const session = createRealtimeSession({ openConnection: harness.openConnection, reconnectDelays: [0] });
	session.connect("inbox");
	assert.equal(harness.sockets.length, 1);
	// 一条永远不 open、也不报错的连接：过去 connect() 见 readyState=0 就拒绝重试，
	// 页面只能靠刷新恢复收发。
	context.mock.timers.tick(10_000);
	await Promise.resolve();
	assert.equal(harness.sockets[0].closeCalls, 1, "卡死的握手被主动关闭");
	context.mock.timers.tick(0);
	assert.equal(harness.sockets.length, 2, "自动重新握手");
	harness.sockets[1].open();
	assert.equal(session.isOpenFor("inbox"), true);
});

test("心跳让半开连接被发现：pong 缺席即重连", async (context) => {
	context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const harness = createClosableHarness();
	const session = createRealtimeSession({ openConnection: harness.openConnection, reconnectDelays: [0] });
	session.connect("inbox");
	harness.sockets[0].open();

	context.mock.timers.tick(15_000);
	assert.deepEqual(harness.sockets[0].sent, ['{"type":"ping"}'], "空闲时主动发心跳");

	// 服务端直接回 pong：连接被证明还活着，不会误杀。
	harness.sockets[0].emitMessage('{"type":"pong"}');
	context.mock.timers.tick(15_000);
	assert.equal(harness.sockets[0].closeCalls, 0, "收到 pong 就不该断开");
	assert.equal(harness.sockets[0].sent.length, 2);

	// 之后连续几拍都没有任何入站帧：判定为已被中间设备掐断并主动重连。
	context.mock.timers.tick(15_000);
	context.mock.timers.tick(15_000);
	assert.equal(harness.sockets[0].closeCalls, 1, "长时间收不到任何帧就主动重连");
	assert.equal(session.isOpenFor("inbox"), false);
});

test("回到前台或网络恢复时立即重建不可用的连接", () => {
	const harness = createClosableHarness();
	const session = createRealtimeSession({ openConnection: harness.openConnection, reconnectDelays: [5_000] });
	session.connect("inbox");
	harness.sockets[0].open();
	session.reconnectNow();
	assert.equal(harness.sockets.length, 1, "连接正常时不做多余动作");

	harness.sockets[0].readyState = 3;
	session.reconnectNow();
	assert.equal(harness.sockets.length, 2, "连接已断时立刻重连，不用等退避计时");
});

