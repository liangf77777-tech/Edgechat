import { cleanupR2Keys } from "./gc.js";
import { softDeleteSenderMessages } from "./data/messages.js";
import { authorizeSenderPurge } from "./room-access.js";

// 按成员批量双向删除：管理员在某个会话窗口里一键清空该成员在该会话内的全部消息。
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

export function createMessagePurge({
	authorize = authorizeSenderPurge,
	persistPurge = softDeleteSenderMessages,
	cleanupAttachments = cleanupR2Keys,
} = {}) {
	return async function purgeSenderMessages(env, meta, payload) {
		const senderId = Number(payload.senderId);
		if (!Number.isInteger(senderId) || senderId <= 0) {
			throw new MessagePurgeError("成员不存在");
		}

		const access = await authorize(
			env.DB,
			meta.principal,
			meta.room.kind,
			meta.room.id,
			senderId,
		);
		if (!access.ok) {
			// 目标成员不存在按 404、越权按 403，别把权限失败混成参数错误 —— 前端与日志都靠这个区分。
			const notFound = access.reason === "not_found";
			throw new MessagePurgeError(
				notFound ? "该成员不在此会话中" : "只有管理员可以清空成员消息",
				notFound ? 404 : 403,
			);
		}

		const { deleted, attachmentKeys } = await persistPurge(env.DB, {
			channelId: meta.room.id,
			senderId,
		});

		const cleanupPromise = attachmentKeys.length && env.FILES
			? Promise.resolve()
					.then(() => cleanupAttachments(env, attachmentKeys))
					.catch((error) => {
						console.warn("Failed to clean up purged message attachments", error);
					})
			: null;

		return {
			senderId,
			deleted,
			attachmentKeys,
			packet: JSON.stringify({
				protocolVersion: 1,
				type: "messages_purged",
				senderId,
				deleted,
			}),
			cleanupPromise,
		};
	};
}

export const purgeSenderMessages = createMessagePurge();
