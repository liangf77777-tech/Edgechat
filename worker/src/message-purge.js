import { cleanupR2Keys } from "./gc.js";
import { softDeleteRoomMessages, softDeleteSenderMessages } from "./data/messages.js";
import { authorizeRoomPurge, authorizeSenderPurge } from "./room-access.js";

// 批量双向删除，两种范围共用一条链路：
//   senderId 指定  -> 只清该成员在本会话内的全部消息（群成员面板用）
//   senderId 省略  -> 清空整个会话（单聊里就是双方所有消息一起消失）
// 与单条双向删除共用同一套语义（deleted_at 落库、附件回收、所有人视野消失），
// 区别只在命中范围与广播方式：范围由 sender_id 决定，广播合并成一条 messages_purged，
// 避免几千条 message_deleted 把房间 WS 打爆。
// message_events 的 deleted 触发器仍会逐行写入，因此断线重连的 /sync 也能补齐。
export class MessagePurgeError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.name = "MessagePurgeError";
		this.status = status;
	}
}

function isWholeRoomPurge(payload) {
	if (payload?.scope === "room") return true;
	return payload?.senderId === undefined || payload?.senderId === null;
}

export function createMessagePurge({
	authorize = authorizeSenderPurge,
	authorizeRoom = authorizeRoomPurge,
	persistPurge = softDeleteSenderMessages,
	persistRoom = softDeleteRoomMessages,
	cleanupAttachments = cleanupR2Keys,
} = {}) {
	return async function purgeMessages(env, meta, payload) {
		const wholeRoom = isWholeRoomPurge(payload);
		let senderId = null;
		if (!wholeRoom) {
			senderId = Number(payload.senderId);
			if (!Number.isInteger(senderId) || senderId <= 0) {
				throw new MessagePurgeError("成员不存在");
			}
		}

		const access = wholeRoom
			? await authorizeRoom(env.DB, meta.principal, meta.room.kind, meta.room.id)
			: await authorize(
					env.DB,
					meta.principal,
					meta.room.kind,
					meta.room.id,
					senderId,
				);
		if (!access.ok) {
			// 目标不存在按 404、越权按 403，别把权限失败混成参数错误 —— 前端与日志都靠这个区分。
			const notFound = access.reason === "not_found";
			throw new MessagePurgeError(
				wholeRoom
					? notFound
						? "会话不存在"
						: "只有管理员可以清空会话消息"
					: notFound
						? "该成员不在此会话中"
						: "只有管理员可以清空成员消息",
				notFound ? 404 : 403,
			);
		}

		const { deleted, attachmentKeys } = wholeRoom
			? await persistRoom(env.DB, { channelId: meta.room.id })
			: await persistPurge(env.DB, { channelId: meta.room.id, senderId });

		const cleanupPromise = attachmentKeys.length && env.FILES
			? Promise.resolve()
					.then(() => cleanupAttachments(env, attachmentKeys))
					.catch((error) => {
						console.warn("Failed to clean up purged message attachments", error);
					})
			: null;

		return {
			// 整会话清空没有单一发送者：前端据此清空整个列表，而不是按 sender 过滤。
			scope: wholeRoom ? "room" : "sender",
			senderId,
			deleted,
			attachmentKeys,
			packet: JSON.stringify({
				protocolVersion: 1,
				type: "messages_purged",
				...(wholeRoom ? { scope: "room" } : { senderId }),
				deleted,
			}),
			cleanupPromise,
		};
	};
}

export const purgeSenderMessages = createMessagePurge();
