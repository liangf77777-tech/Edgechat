const ROOM_KINDS = new Set(["public", "private", "dm"]);

export const ROOM_ACCESS_FAILURE = Object.freeze({
	INVALID_ROOM: "invalid_room",
	NOT_FOUND: "not_found",
	FORBIDDEN: "forbidden",
});

export function isRoomKind(kind) {
	return ROOM_KINDS.has(kind);
}

function normalizePrincipal(principal) {
	const userId = Number(principal?.userId);
	if (!Number.isInteger(userId) || userId <= 0) {
		return null;
	}
	return {
		userId: Number.isInteger(userId) && userId > 0 ? userId : 0,
	};
}

export async function getChannelById(db, channelId) {
	const numericChannelId = Number(channelId);
	if (!Number.isInteger(numericChannelId) || numericChannelId <= 0) {
		return null;
	}

	const { results } = await db
		.prepare(
			`SELECT id, name, description, avatar_key, kind, dm_key, created_by
			 FROM channels
			 WHERE id = ?
			   AND deleted_at IS NULL
			 LIMIT 1`,
		)
		.bind(numericChannelId)
		.all();
	return results[0] || null;
}

export async function getChannelMembership(db, channelId, userId) {
	const numericChannelId = Number(channelId);
	const numericUserId = Number(userId);
	if (
		!Number.isInteger(numericChannelId) ||
		numericChannelId <= 0 ||
		!Number.isInteger(numericUserId) ||
		numericUserId <= 0
	) {
		return null;
	}

	const { results } = await db
		.prepare(
			`SELECT channel_id, user_id, role, joined_at
			 FROM channel_members
			 WHERE channel_id = ?
			   AND user_id = ?
			 LIMIT 1`,
		)
		.bind(numericChannelId, numericUserId)
		.all();
	return results[0] || null;
}

export async function authorizeRoom(db, principal, kind, roomId) {
	const identity = normalizePrincipal(principal);
	const numericRoomId = Number(roomId);
	if (
		!identity ||
		!isRoomKind(kind) ||
		!Number.isInteger(numericRoomId) ||
		numericRoomId <= 0
	) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.INVALID_ROOM };
	}

	const membershipCondition = "EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ?)";
	const statement = db.prepare(
		`SELECT c.id, c.name, c.description, c.avatar_key, c.kind, c.dm_key
		 FROM channels c
		 WHERE c.id = ?
		   AND c.kind = ?
		   AND c.deleted_at IS NULL
		   AND ${membershipCondition}
		 LIMIT 1`,
	);
	const bound = statement.bind(numericRoomId, kind, identity.userId);
	const { results } = await bound.all();
	const room = results[0] || null;
	if (!room) {
		return {
			ok: false,
			reason: ROOM_ACCESS_FAILURE.FORBIDDEN,
		};
	}
	return { ok: true, room, identity };
}

export async function authorizeChannelManagement(db, principal, channelId) {
	const identity = normalizePrincipal(principal);
	if (!identity) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.INVALID_ROOM };
	}

	const channel = await getChannelById(db, channelId);
	if (!channel || channel.kind === "dm") {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.NOT_FOUND };
	}
	const membership = await getChannelMembership(db, channelId, identity.userId);
	if (membership?.role !== "owner") {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.FORBIDDEN };
	}
	return { ok: true, channel, membership, identity };
}

// 站点管理员（超管）在 WS 侧叫 isAdmin、REST 侧叫 isSuperAdmin，两者同义。
// 统一在这里归一化，避免不同入口对同一身份的判定不一致。
export function isSiteAdminPrincipal(principal) {
	return Boolean(principal?.isAdmin || principal?.isSuperAdmin);
}

export async function authorizeMessageModeration(db, principal, kind, roomId) {
	const access = await authorizeRoom(db, principal, kind, roomId);
	if (!access.ok) {
		return access;
	}
	// 站点管理员可以双向删除任意会话（含单聊）的消息。
	if (isSiteAdminPrincipal(principal)) {
		return { ...access, siteAdmin: true };
	}
	if (access.room.kind === "dm") {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.FORBIDDEN };
	}

	const membership = await getChannelMembership(
		db,
		access.room.id,
		access.identity.userId,
	);
	if (membership?.role !== "owner") {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.FORBIDDEN };
	}
	return { ...access, membership };
}

// 撤回是管理动作：只允许站点管理员，且必须是该会话成员。
export async function authorizeMessageRecall(db, principal, kind, roomId) {
	const access = await authorizeRoom(db, principal, kind, roomId);
	if (!access.ok) {
		return access;
	}
	if (!isSiteAdminPrincipal(principal)) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.FORBIDDEN };
	}
	return { ...access, siteAdmin: true };
}

// 按发送者清空整段消息是站点管理员专属的批量管理动作。
// 与单条删除不同，这里不要求管理员本人是会话成员（后台代管场景），
// 但仍要求会话存在，并且目标用户确实是该会话成员，
// 避免把「不存在的成员」当成合法目标去跑一次空更新。
export async function authorizeSenderPurge(db, principal, kind, roomId, senderId) {
	const identity = normalizePrincipal(principal);
	if (!identity || !isSiteAdminPrincipal(principal)) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.FORBIDDEN };
	}
	if (!isRoomKind(kind)) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.INVALID_ROOM };
	}

	const room = await getChannelById(db, roomId);
	if (!room || room.kind !== kind) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.NOT_FOUND };
	}

	const numericSenderId = Number(senderId);
	if (!Number.isInteger(numericSenderId) || numericSenderId <= 0) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.FORBIDDEN };
	}

	const target = await getChannelMembership(db, room.id, numericSenderId);
	if (!target) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.NOT_FOUND };
	}

	return { ok: true, room, identity, siteAdmin: true, senderId: numericSenderId };
}

// 清空「整个会话」同样只认站点管理员，但不需要指定目标成员：
// 单聊里就是双方的全部记录一起消失，群聊里则是整群消息归零。
// 会话必须存在且 kind 匹配，避免用错 id 命中别的房间。
export async function authorizeRoomPurge(db, principal, kind, roomId) {
	const identity = normalizePrincipal(principal);
	if (!identity || !isSiteAdminPrincipal(principal)) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.FORBIDDEN };
	}
	if (!isRoomKind(kind)) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.INVALID_ROOM };
	}

	const room = await getChannelById(db, roomId);
	if (!room || room.kind !== kind) {
		return { ok: false, reason: ROOM_ACCESS_FAILURE.NOT_FOUND };
	}

	return { ok: true, room, identity, siteAdmin: true };
}
