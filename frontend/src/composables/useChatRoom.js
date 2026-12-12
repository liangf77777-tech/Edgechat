import { computed, getCurrentScope, nextTick, onScopeDispose, ref, watch } from "vue";
import api from "../api.js";
import { addAuthInvalidListener, dispatchAuthInvalid } from "../auth-storage.js";
import { createRealtimeSession } from "../realtime-session.js";
import { connectRoomSocket } from "../ws.js";
import { t } from "../i18n.js";
import { localizeErrorMessage } from "../localized-error.js";
import { useAttachmentQueue } from "./useAttachmentQueue.js";
import { createRoomSnapshotCache } from "../room-snapshot-cache.js";
import { createMessageOutbox } from "../message-outbox.ts";

const WS_CLOSE_UNAUTHORIZED = 4401;
const WS_CLOSE_FORBIDDEN = 4403;
const WS_REASON_UNAUTHORIZED = "session_invalid";
const WS_REASON_FORBIDDEN = "room_forbidden";

export function useChatRoom({
	activeRoom,
	session,
	error,
	roomVisible = { value: true },
	onRoomActivity = () => {},
	onRoomAccessRevoked = () => {},
	roomApi = api,
	openRoomConnection = connectRoomSocket,
}) {
	const messages = ref([]);
	const outbox = createMessageOutbox();
	const visibleMessages = computed(() => [...messages.value,
		...outbox.entries.value.filter(entry => entry.roomKey === roomKey()).map(entry => entry.message)]);
	const pinnedMessage = ref(null);
	const highlightedMessageId = ref(null);
	const loading = ref(false);
	const refreshing = ref(false);
	const refreshFailed = ref(false);
	const wsStatus = ref("closed");
	const composerText = ref("");
	const {
		pendingAttachments, attachmentsReady, uploadAttachment, retryAttachment,
		clearAttachment, clearAttachments, addReadyAttachment,
	} = useAttachmentQueue((file) => roomApi.uploadFile(file));
	const sending = ref(false);
	const messagesEl = ref(null);
	let messageLoadGeneration = 0;
	let highlightTimer = null;
	const snapshots = createRoomSnapshotCache();
	const historyReads = new Set();
	let displayedRoomKey = "";
	let snapshotReady = false;
	let sessionGeneration = 0;
	let disposed = false;
	// 等待 messages_purged 广播回执的挂起点：管理员点「清空」后需要拿到真实删除条数，
	// 否则「该成员没有消息」这种结果在房间 WS 通的情况下永远是静默的。
	let pendingPurgeAck = null;

	function invalidateReads() {
		messageLoadGeneration += 1;
		historyReads.clear();
		loading.value = false;
		refreshing.value = false;
		refreshFailed.value = false;
	}

	function clearRoomState() {
		invalidateReads();
		messages.value = [];
		pinnedMessage.value = null;
		snapshotReady = false;
		displayedRoomKey = "";
		clearMessageHighlight();
	}

	function clearSessionState() {
		sessionGeneration += 1;
		snapshots.clear();
		outbox.clear();
		clearRoomState();
		clearAttachments();
		composerText.value = "";
		disconnectSocket();
	}

	const stopSessionWatch = watch(
		[() => session.value?.userId, () => session.value?.token],
		clearSessionState,
		{ flush: "sync" },
	);
	const removeAuthInvalidListener = addAuthInvalidListener(clearSessionState);

	function saveSnapshot() {
		if (displayedRoomKey && snapshotReady) {
			snapshots.set(displayedRoomKey, { messages: messages.value, pinnedMessage: pinnedMessage.value });
		}
	}

	function roomKey(room = activeRoom.value) {
		return room?.kind && room?.id ? `${room.kind}:${room.id}` : "";
	}

	function isOwnMessage(message) {
		return (
			message.sender.kind !== "external" &&
			Number(message.sender.id) === Number(session.value?.userId)
		);
	}

	function scrollToBottom() {
		const element = messagesEl.value;
		if (element) {
			requestAnimationFrame(() => {
				element.scrollTop = element.scrollHeight;
			});
		}
	}

	function mergeMessages(...collections) {
		const byId = new Map();
		for (const collection of collections) {
			for (const message of collection || []) {
				byId.set(Number(message.id), message);
			}
		}
		return [...byId.values()].sort((left, right) => Number(left.id) - Number(right.id));
	}

	function highlightMessage(messageId) {
		const numericMessageId = Number(messageId);
		const element = messagesEl.value?.querySelector(
			`[data-message-id="${numericMessageId}"]`,
		);
		if (!element) {
			return false;
		}
		element.scrollIntoView({ behavior: "smooth", block: "center" });
		highlightedMessageId.value = numericMessageId;
		if (highlightTimer !== null) {
			globalThis.clearTimeout(highlightTimer);
		}
		highlightTimer = globalThis.setTimeout(() => {
			highlightedMessageId.value = null;
			highlightTimer = null;
		}, 1400);
		return true;
	}

	function clearMessageHighlight() {
		highlightedMessageId.value = null;
		if (highlightTimer !== null) {
			globalThis.clearTimeout(highlightTimer);
			highlightTimer = null;
		}
	}

	function applyActiveRoomActivity(message) {
		if (!activeRoom.value || !message || !roomVisible.value) {
			return;
		}

		onRoomActivity({ room: activeRoom.value, message });

		if (!isOwnMessage(message)) {
			void roomApi
				.markRoomRead(activeRoom.value.kind, activeRoom.value.id, message.id)
				.catch(() => {});
		}
	}

	function handleRoomAccessRevoked(key = roomKey()) {
		snapshots.delete(key);
		outbox.clear(key);
		if (displayedRoomKey === key) {
			clearRoomState();
			disconnectSocket();
		}
		if (roomKey() === key && activeRoom.value) {
			onRoomAccessRevoked(activeRoom.value);
		}
	}

	function handleSocketClose(event) {
		for (const entry of outbox.entries.value) {
			if (entry.roomKey === event.key && entry.message.sendStatus === "pending") {
				outbox.fail(entry.frame.clientMessageId);
			}
		}
		const code = Number(event?.code || 0);
		const reason = String(event?.reason || "");
		if (code === WS_CLOSE_UNAUTHORIZED || reason === WS_REASON_UNAUTHORIZED) {
			clearSessionState();
			dispatchAuthInvalid(t('chat.sessionInvalid'));
			return;
		}
		if (code === WS_CLOSE_FORBIDDEN || reason === WS_REASON_FORBIDDEN) {
			handleRoomAccessRevoked(event.key);
		}
		if (code === 1008 && reason === "Unauthorized") {
			// 后端用 1008 表示单次会话校验失败，可能只是 KV 抖动或续期竞态。
			// 交给自动重连自愈，真正的登出/撤权由 4401 / 4403 /
			// authorization_changed 处理；一次抖动就清空房间会让 WS 永久静默。
			return;
		}
	}

	function applyMessageEvent(payload) {
		if (payload.type === "message" && payload.message) {
			outbox.confirm(roomKey(), [payload.message]);
			messages.value = mergeMessages(messages.value, [payload.message]);
		}
		if (payload.type === "message_deleted") {
			const messageId = Number(payload.messageId);
			messages.value = messages.value
				.filter((message) => Number(message.id) !== messageId)
				.map((message) => Number(message.replyToMessageId) === messageId
					? { ...message, replyTo: { id: messageId, deleted: true } }
					: message);
			if (Number(pinnedMessage.value?.id) === messageId) pinnedMessage.value = null;
		}
		if (payload.type === "message_recalled") {
			const messageId = Number(payload.messageId);
			// 撤回保留占位行：清空原文/附件/引用，只留时间与「已撤回」提示。
			messages.value = messages.value.map((message) =>
				Number(message.id) === messageId
					? {
						...message,
						recalled: true,
						recalledAt: new Date().toISOString(),
						content: "",
						attachment: null,
						mentions: [],
						replyTo: null,
						replyToMessageId: null,
					}
					: message);
			if (Number(pinnedMessage.value?.id) === messageId) pinnedMessage.value = null;
		}
		if (payload.type === "messages_purged") {
			// 两种范围：scope==='room' 清空整个会话（单聊里双方记录一起消失），
			// 否则只摘掉指定发送者的消息，引用它们的消息降级成「引用已删除」，
			// 与服务端逐行 deleted 事件的收敛结果一致。
			const wholeRoom =
				payload.scope === "room" ||
				payload.senderId === undefined ||
				payload.senderId === null;
			const purgedSenderId = wholeRoom ? null : Number(payload.senderId);
			const removedIds = new Set(
				messages.value
					.filter(
						(message) =>
							wholeRoom || Number(message.sender?.id) === purgedSenderId,
					)
					.map((message) => Number(message.id)),
			);
			if (wholeRoom) {
				messages.value = [];
				pinnedMessage.value = null;
			} else {
				messages.value = messages.value
					.filter((message) => !removedIds.has(Number(message.id)))
					.map((message) => {
						const replyId = Number(message.replyToMessageId);
						return removedIds.has(replyId)
							? { ...message, replyTo: { id: replyId, deleted: true } }
							: message;
					});
				if (removedIds.has(Number(pinnedMessage.value?.id))) pinnedMessage.value = null;
			}
			const ackMatches =
				pendingPurgeAck &&
				(pendingPurgeAck.scope === "room"
					? wholeRoom
					: !wholeRoom && pendingPurgeAck.senderId === purgedSenderId);
			if (ackMatches) {
				const ack = pendingPurgeAck;
				pendingPurgeAck = null;
				ack.resolve({
					ok: true,
					viaSocket: true,
					deleted: Number(payload.deleted || 0),
				});
			}
		}
		if (payload.type === "message_pinned" && payload.message) {
			pinnedMessage.value = payload.message;
		}
		if (payload.type === "message_unpinned" &&
			Number(pinnedMessage.value?.id) === Number(payload.messageId)) {
			pinnedMessage.value = null;
		}
	}

	function applyHistory(payload, read, append) {
		outbox.confirm(roomKey(), payload.messages);
		const history = payload.messages || [];
		if (append) {
			messages.value = mergeMessages(history, messages.value);
		} else {
			// 历史以服务端为准（删除/撤回生效），但不能抹掉 HTTP 在途期间
			// 已从 WebSocket 到达的新消息，否则用户要刷新才能看到它们。
			const historyIds = new Set(history.map((item) => String(item.id)));
			const newestHistoryId = history.reduce(
				(max, item) => Math.max(max, Number(item.id) || 0),
				0,
			);
			// 只保留「请求发出后才从 WS 到达」的新消息；请求前就在内存里的
			// 旧消息（例如快照恢复）仍以服务端历史为准。
			const knownIds = read.knownIds || new Set();
			const liveNewer = messages.value.filter((item) =>
				!item.sendStatus &&
				!knownIds.has(String(item.id)) &&
				Number(item.id) > newestHistoryId &&
				!historyIds.has(String(item.id)),
			);
			messages.value = mergeMessages(history, liveNewer);
		}
		pinnedMessage.value = payload.pinnedMessage || null;
		// HTTP may have captured its snapshot before these socket events arrived.
		for (const event of read.events) applyMessageEvent(event);
		snapshotReady = true;
	}

	function handleHistoryError(currentError, key, loginGeneration) {
		if (loginGeneration !== sessionGeneration) return;
		if (currentError.status === 401) {
			clearSessionState();
			dispatchAuthInvalid(currentError.message);
		} else if (currentError.status === 403 || currentError.status === 404) {
			handleRoomAccessRevoked(key);
		}
	}

	const roomSession = createRealtimeSession({
		openConnection(params, handlers) {
			return openRoomConnection({
				kind: params.kind,
				roomId: params.roomId,
				...handlers,
			});
		},
		onStatus(event) {
			wsStatus.value = event.status === "reconnecting" ? "connecting" : event.status;
		},
		onClose: handleSocketClose,
		// 断连期间服务端广播不补发，重连成功后立刻拉一次历史补齐漏掉的消息。
		onRecover() {
			if (activeRoom.value && !disposed && session.value?.userId) {
				void loadMessages();
			}
		},
		onMessage(payload, connection) {
			if (connection?.key !== roomKey()) {
				return;
			}
			if (["message", "message_deleted", "message_recalled", "messages_purged", "message_pinned", "message_unpinned"].includes(payload.type)) {
				for (const read of historyReads) read.events.push(payload);
				applyMessageEvent(payload);
			}
			if (payload.type === "message" && payload.message) {
				applyActiveRoomActivity(payload.message);
				nextTick().then(scrollToBottom);
			}
			if (payload.type === "error") {
				error.value = localizeErrorMessage(payload.error);
				if (payload.clientMessageId) outbox.fail(payload.clientMessageId, error.value);
			}
		},
	});

	async function loadMessages(before = null, append = false) {
		const room = activeRoom.value;
		const key = roomKey(room);
		if (!key || disposed || !session.value?.userId) return false;

		const generation = ++messageLoadGeneration;
		const loginGeneration = sessionGeneration;
		const read = {
			events: [],
			knownIds: new Set(messages.value.map((item) => String(item.id))),
		};
		historyReads.add(read);
		loading.value = true;
		refreshing.value = !append && snapshotReady;
		refreshFailed.value = false;
		error.value = "";
		try {
			const payload = await roomApi.getMessages(room.kind, room.id, before);
			if (generation !== messageLoadGeneration || roomKey() !== key) return false;
			applyHistory(payload, read, append);
			await nextTick();
			if (generation !== messageLoadGeneration || roomKey() !== key) return false;
			if (!append) scrollToBottom();
			return true;
		} catch (currentError) {
			if (generation === messageLoadGeneration && roomKey() === key) {
				error.value = currentError.message;
				refreshFailed.value = !append && snapshotReady;
			}
			handleHistoryError(currentError, key, loginGeneration);
			return false;
		} finally {
			historyReads.delete(read);
			if (generation === messageLoadGeneration) {
				loading.value = false;
				refreshing.value = false;
			}
		}
	}

	async function activateRoom() {
		if (disposed || !session.value?.userId) return false;
		saveSnapshot();
		clearRoomState();
		displayedRoomKey = roomKey();
		const snapshot = snapshots.get(displayedRoomKey);
		if (snapshot) {
			messages.value = snapshot.messages;
			pinnedMessage.value = snapshot.pinnedMessage;
			snapshotReady = true;
		}
		// History and WS start independently, including on a cache hit.
		const pending = loadMessages();
		const generation = messageLoadGeneration;
		if (snapshot) void nextTick().then(() => {
			if (generation === messageLoadGeneration) scrollToBottom();
		});
		connectSocket();
		return pending;
	}

	function deactivateRoom() {
		// No active room also covers room deletion; never retain that room's snapshot.
		snapshots.delete(displayedRoomKey);
		outbox.clear(displayedRoomKey);
		clearRoomState();
		disconnectSocket();
	}

	function pauseRoom() {
		saveSnapshot();
		invalidateReads();
		disconnectSocket();
	}

	function connectSocket() {
		if (!activeRoom.value || disposed || !session.value?.userId) {
			return;
		}
		const key = roomKey();
		roomSession.connect(key, {
			kind: activeRoom.value.kind,
			roomId: activeRoom.value.id,
		});
	}

	function disconnectSocket() {
		roomSession.disconnect();
	}

	function transmit(entry) {
		const id = entry.frame.clientMessageId;
		outbox.start(id);
		try {
			if (!roomSession.send(JSON.stringify(entry.frame), entry.roomKey)) {
				throw new Error(t('chat.realtimeNotReady'));
			}
		} catch (currentError) {
			outbox.fail(id, currentError.message);
		}
	}

	function queueMessage(key, payload) {
		const frame = { type: "send", clientMessageId: crypto.randomUUID(), ...payload };
		const sender = { id: session.value.userId, kind: "local", displayName: session.value.displayName,
			avatarUrl: session.value.avatarUrl };
		const reply = messages.value.find(message => Number(message.id) === frame.replyMessageId);
		const entry = outbox.add(key, frame, sender, reply);
		transmit(entry);
		nextTick().then(scrollToBottom);
	}

	function retryMessage(clientMessageId) {
		const entry = outbox.entries.value.find(item => item.roomKey === roomKey()
			&& item.frame.clientMessageId === clientMessageId && item.message.sendStatus === "failed");
		if (!entry) return;
		error.value = "";
		transmit(entry);
	}

	async function sendMessage(mentionUserIds = [], replyMessageId = null) {
		const key = roomKey();
		if (!roomSession.isOpenFor(key)) {
			error.value = t('chat.realtimeNotReady');
			return false;
		}
		if (sending.value || !attachmentsReady.value ||
			(!composerText.value.trim() && !pendingAttachments.value.length)) {
			return false;
		}

		sending.value = true;
		error.value = "";
		try {
			const entries = pendingAttachments.value.length ? [...pendingAttachments.value] : [null];
			for (const [index, entry] of entries.entries()) {
				queueMessage(key, {
					content: index === 0 ? composerText.value : "",
					attachment: entry?.attachment || null,
					mentionUserIds: index === 0 ? mentionUserIds : [],
					replyMessageId: replyMessageId ? Number(replyMessageId) : null,
				});
				composerText.value = "";
				if (entry) clearAttachment(entry.id);
			}
			return true;
		} catch (currentError) {
			error.value = currentError.message;
			return false;
		} finally {
			sending.value = false;
		}
	}

	async function sendVoiceMessage(recording, replyMessageId = null) {
		if (sending.value) return false;
		const key = roomKey();
		const loginGeneration = sessionGeneration;
		if (!roomSession.isOpenFor(key)) {
			error.value = t('chat.realtimeNotReady');
			return false;
		}
		sending.value = true;
		error.value = "";
		let attachment = null;
		try {
			const payload = await roomApi.uploadFile(recording.file);
			if (roomKey() !== key || loginGeneration !== sessionGeneration || disposed) return false;
			attachment = {
				...payload.file,
				kind: "voice",
				durationMs: recording.durationMs,
				waveform: recording.waveform,
			};
			queueMessage(key, {
				content: "",
				attachment,
				mentionUserIds: [],
				replyMessageId: replyMessageId ? Number(replyMessageId) : null,
			});
			return true;
		} catch (currentError) {
			if (roomKey() === key && loginGeneration === sessionGeneration) {
				if (attachment) addReadyAttachment(attachment);
				error.value = currentError.message;
			}
			return false;
		} finally {
			sending.value = false;
		}
	}

	function deleteMessage(messageId) {
		const key = activeRoom.value
			? `${activeRoom.value.kind}:${activeRoom.value.id}`
			: "";
		if (!roomSession.isOpenFor(key)) {
			error.value = t('chat.realtimeNotReady');
			return false;
		}

		error.value = "";
		return roomSession.send(
			JSON.stringify({ type: "delete_message", messageId: Number(messageId) }),
			key,
		);
	}

	function recallMessage(messageId) {
		const key = activeRoom.value
			? `${activeRoom.value.kind}:${activeRoom.value.id}`
			: "";
		if (!roomSession.isOpenFor(key)) {
			error.value = t('chat.realtimeNotReady');
			return false;
		}

		error.value = "";
		return roomSession.send(
			JSON.stringify({ type: "recall_message", messageId: Number(messageId) }),
			key,
		);
	}

	function pinMessage(messageId) {
		const key = roomKey();
		if (!roomSession.isOpenFor(key)) {
			error.value = t('chat.realtimeNotReady');
			return false;
		}
		error.value = "";
		return roomSession.send(
			JSON.stringify({ type: "pin_message", messageId: Number(messageId) }),
			key,
		);
	}

	function unpinMessage(messageId) {
		const key = roomKey();
		if (!roomSession.isOpenFor(key)) {
			error.value = t('chat.realtimeNotReady');
			return false;
		}
		error.value = "";
		return roomSession.send(
			JSON.stringify({ type: "unpin_message", messageId: Number(messageId) }),
			key,
		);
	}

	// 管理员批量双向删除：优先走房间 WS（与单条删除同一条链路，能即时广播），
	// WS 未就绪时退回 REST，避免管理员因为实时通道抖动而无法执行管理动作。
	// 等自己触发的那条 messages_purged 回来。超时返回 null：不重发请求（服务端已经执行完，
	// 重发只会多打一次数据库），交给下一次 /sync 或重连补齐。
	function waitForPurgeAck(scope, senderId, timeoutMs = 1500) {
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				if (
					pendingPurgeAck?.scope === scope &&
					pendingPurgeAck?.senderId === senderId
				) {
					pendingPurgeAck = null;
				}
				resolve(null);
			}, timeoutMs);
			pendingPurgeAck = {
				scope,
				senderId,
				resolve(value) {
					clearTimeout(timer);
					resolve(value);
				},
			};
		});
	}

	// scope === 'room'   清空整个会话（单聊里双方记录一起删，不只是对方的）
	// scope === 'sender' 只清某个成员在本会话内的消息（群成员面板用）
	async function requestPurge(scope, senderId = null) {
		const room = activeRoom.value;
		const targetId = scope === "sender" ? Number(senderId) : null;
		if (!room) return { ok: false, deleted: 0 };
		if (scope === "sender" && (!Number.isInteger(targetId) || targetId <= 0)) {
			return { ok: false, deleted: 0 };
		}

		const key = roomKey(room);
		error.value = "";
		if (key && roomSession.isOpenFor(key)) {
			const sent = roomSession.send(
				JSON.stringify(
					scope === "sender"
						? { type: "purge_sender_messages", senderId: targetId }
						: { type: "purge_sender_messages", scope: "room" },
				),
				key,
			);
			if (sent) {
				// 广播同时负责把本地列表里对应的消息摘掉，这里只等条数用于反馈。
				const ack = await waitForPurgeAck(scope, targetId);
				return ack || { ok: true, viaSocket: true, deleted: null, scope };
			}
		}

		try {
			const result =
				scope === "sender"
					? await api.purgeSenderMessages(room.kind, room.id, targetId)
					: await api.purgeRoomMessages(room.kind, room.id);
			return {
				ok: true,
				viaSocket: false,
				deleted: Number(result?.deleted || 0),
				scope,
			};
		} catch (cause) {
			error.value = localizeErrorMessage(cause?.message || String(cause));
			return { ok: false, deleted: 0 };
		}
	}

	function purgeSenderMessages(senderId) {
		return requestPurge("sender", senderId);
	}

	// 清空整个会话：管理员打开单聊窗口时用这个，否则只会删掉对方那半边。
	function purgeRoomMessages() {
		return requestPurge("room");
	}

	async function revealMessage(messageId) {
		const targetId = Number(messageId);
		const key = roomKey();
		const generation = messageLoadGeneration;
		const loginGeneration = sessionGeneration;
		if (!targetId || !key || disposed || !session.value?.userId) {
			return false;
		}
		await nextTick();
		if (generation !== messageLoadGeneration || roomKey() !== key) return false;
		if (highlightMessage(targetId)) {
			return true;
		}

		const read = {
			events: [],
			knownIds: new Set(messages.value.map((item) => String(item.id))),
		};
		historyReads.add(read);
		try {
			const room = activeRoom.value;
			const payload = await roomApi.getMessages(room.kind, room.id, targetId + 1);
			if (generation !== messageLoadGeneration || roomKey() !== key) {
				return false;
			}
			applyHistory(payload, read, true);
			await nextTick();
			if (generation !== messageLoadGeneration || roomKey() !== key) return false;
			return highlightMessage(targetId);
		} catch (currentError) {
			if (generation === messageLoadGeneration && roomKey() === key) error.value = currentError.message;
			handleHistoryError(currentError, key, loginGeneration);
			return false;
		} finally {
			historyReads.delete(read);
		}
	}

	function revealPinnedMessage() {
		return revealMessage(pinnedMessage.value?.id);
	}

	const stopAttachmentWatch = watch(() => roomKey(), clearAttachments, { flush: "sync" });

	async function loadOlder() {
		if (loading.value) {
			return;
		}
		const firstMessage = messages.value[0];
		if (firstMessage) {
			await loadMessages(firstMessage.id, true);
		}
	}

	const stopMessagesWatch = watch(
		messages,
		(current, previous) => {
			const receivedNewLastMessage =
				current.length > previous.length &&
				current.at(-1)?.id !== previous.at(-1)?.id;
			if (receivedNewLastMessage) {
				nextTick().then(scrollToBottom);
			}
		},
		{ flush: "post" },
	);

	function dispose() {
		disposed = true;
		// 未回执的等待点必须放掉，否则等待中的 purge 调用会挂到超时才返回。
		if (pendingPurgeAck) {
			const pending = pendingPurgeAck;
			pendingPurgeAck = null;
			pending.resolve({ ok: true, viaSocket: true, deleted: null });
		}
		stopSessionWatch();
		stopAttachmentWatch();
		stopMessagesWatch();
		removeAuthInvalidListener();
		clearSessionState();
	}
	if (getCurrentScope()) onScopeDispose(dispose);

	return {
		messages: visibleMessages,
		pinnedMessage,
		highlightedMessageId,
		loading,
		refreshing,
		refreshFailed,
		wsStatus,
		composerText,
		pendingAttachments,
		sending,
		messagesEl,
		isOwnMessage,
		loadMessages,
		activateRoom,
		deactivateRoom,
		pauseRoom,
		connectSocket,
		disconnectSocket,
		sendMessage,
		retryMessage,
		sendVoiceMessage,
		deleteMessage,
		recallMessage,
		purgeSenderMessages,
		purgeRoomMessages,
		pinMessage,
		unpinMessage,
		revealMessage,
		revealPinnedMessage,
		uploadAttachment,
		clearAttachment,
		retryAttachment,
		loadOlder,
	};
}
