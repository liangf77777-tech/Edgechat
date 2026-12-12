import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import initSqlJs from "sql.js";

import { createD1Adapter } from "./support/d1.js";
import {
	softDeleteRoomMessages,
	softDeleteSenderMessages,
} from "../worker/src/data/messages.js";
import { createMessagePurge, MessagePurgeError } from "../worker/src/message-purge.js";
import { authorizeRoomPurge, authorizeSenderPurge } from "../worker/src/room-access.js";

const SQL = await initSqlJs();
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// 站点管理员「一键清空某成员消息」的完整链路：
// 鉴权旁路 → 批量软删 + 附件回收 → messages_purged 广播 → 前端按发送者过滤。
function createHarness() {
	const database = new SQL.Database();
	database.exec(read("worker/schema.sql"));
	database.run(
		`INSERT INTO users (id, username, display_name, password_hash, password_salt, is_super_admin)
		 VALUES (1, 'admin', 'Admin', 'hash', 'salt', 1),
		        (2, 'alice', 'Alice', 'hash', 'salt', 0),
		        (3, 'bob', 'Bob', 'hash', 'salt', 0)`,
	);
	database.run(
		`INSERT INTO channels (id, name, kind, dm_key, created_by)
		 VALUES (10, 'dm-alice-bob', 'dm', '2:3', 2),
		        (11, 'team', 'private', NULL, 2)`,
	);
	database.run(
		`INSERT INTO channel_members (channel_id, user_id, role)
		 VALUES (10, 2, 'member'), (10, 3, 'member'),
		        (11, 2, 'owner'), (11, 3, 'member')`,
	);
	// 附件必须先有上传登记，否则 prevent_pending_message_attachment_insert 会拒绝写入。
	database.run(
		`INSERT INTO uploaded_files (object_key, owner_user_id)
		 VALUES ('10/voice.webm', 2)`,
	);
	database.run(
		`INSERT INTO messages (channel_id, sender_id, content)
		 VALUES (10, 2, 'alice one'), (10, 2, 'alice two'), (10, 3, 'bob one'), (11, 2, 'alice other room')`,
	);
	database.run(
		`INSERT INTO messages (channel_id, sender_id, content, attachment_key)
		 VALUES (10, 2, 'alice voice', '10/voice.webm')`,
	);
	const deletedFiles = [];
	const env = {
		DB: createD1Adapter(database),
		FILES: {
			async delete(key) {
				deletedFiles.push(key);
			},
		},
	};
	return { database, env, deletedFiles };
}

function scalar(database, sql, binds = []) {
	const statement = database.prepare(sql);
	statement.bind(binds);
	statement.step();
	const value = statement.getAsObject();
	statement.free();
	return Object.values(value)[0];
}

const ADMIN_META = {
	principal: { userId: 1, isSuperAdmin: true },
	room: { id: 10, kind: "dm" },
};

test("按发送者软删除只命中目标成员与本会话，并回收附件 key", async () => {
	const { database, env } = createHarness();

	const first = await softDeleteSenderMessages(env.DB, { channelId: 10, senderId: 2 });
	assert.equal(first.deleted, 3);
	assert.deepEqual(first.attachmentKeys, ["10/voice.webm"]);
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM messages WHERE channel_id = 10 AND sender_id = 2 AND deleted_at IS NULL"),
		0,
	);
	// 对方消息与其他会话完全不受影响。
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM messages WHERE channel_id = 10 AND sender_id = 3 AND deleted_at IS NULL"),
		1,
	);
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM messages WHERE channel_id = 11 AND sender_id = 2 AND deleted_at IS NULL"),
		1,
	);
	// 触发器逐行写 deleted 事件，断线重连的 /sync 才能补齐。
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM message_events WHERE channel_id = 10 AND event_type = 'deleted'"),
		3,
	);

	// 重复执行必须是幂等的：不再命中任何行，也不再回报附件。
	const second = await softDeleteSenderMessages(env.DB, { channelId: 10, senderId: 2 });
	assert.equal(second.deleted, 0);
	assert.deepEqual(second.attachmentKeys, []);
});

test("站点管理员可清空非成员的私聊，且凭据校验与广播包正确", async () => {
	const { database, env, deletedFiles } = createHarness();

	const result = await createMessagePurge()(env, ADMIN_META, { senderId: 2 });

	assert.equal(result.senderId, 2);
	assert.equal(result.deleted, 3);
	assert.deepEqual(result.attachmentKeys, ["10/voice.webm"]);
	assert.deepEqual(JSON.parse(result.packet), {
		protocolVersion: 1,
		type: "messages_purged",
		senderId: 2,
		deleted: 3,
	});

	await result.cleanupPromise;
	assert.deepEqual(deletedFiles, ["10/voice.webm"]);
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM uploaded_files WHERE object_key = '10/voice.webm'"),
		0,
	);

	// 二次清空没有命中：不应再触发一次附件清理。
	const empty = await createMessagePurge()(env, ADMIN_META, { senderId: 2 });
	assert.equal(empty.deleted, 0);
	assert.equal(empty.cleanupPromise, null);
});

// 单聊窗口的「清空」必须连管理员自己那半边一起删。
// 只按发送者删会留下「我的消息还在、对方全没了」，这不叫清空会话。
test("整会话软删除把双方消息一起清掉，且只影响本会话", async () => {
	const { database, env } = createHarness();
	database.run(
		`INSERT INTO uploaded_files (object_key, owner_user_id)
		 VALUES ('10/bob.png', 3)`,
	);
	database.run(
		`INSERT INTO messages (channel_id, sender_id, content, attachment_key)
		 VALUES (10, 3, 'bob image', '10/bob.png')`,
	);

	const result = await softDeleteRoomMessages(env.DB, { channelId: 10 });

	// alice 两条纯文本 + bob 一条纯文本 + alice 语音 + bob 图片 = 5 条
	assert.equal(result.deleted, 5);
	assert.deepEqual(result.attachmentKeys.sort(), ["10/bob.png", "10/voice.webm"]);
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM messages WHERE channel_id = 10 AND deleted_at IS NULL"),
		0,
	);
	// 其他会话不受影响。
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM messages WHERE channel_id = 11 AND deleted_at IS NULL"),
		1,
	);
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM message_events WHERE channel_id = 10 AND event_type = 'deleted'"),
		5,
	);

	// 幂等：第二次没有命中，也不再回报附件。
	const again = await softDeleteRoomMessages(env.DB, { channelId: 10 });
	assert.equal(again.deleted, 0);
	assert.deepEqual(again.attachmentKeys, []);
});

test("整会话清空要求站点管理员，广播包用 scope=room 表示清空整个列表", async () => {
	const { database, env, deletedFiles } = createHarness();

	const result = await createMessagePurge()(env, ADMIN_META, { scope: "room" });

	assert.equal(result.scope, "room");
	assert.equal(result.senderId, null);
	// alice 两条 + bob 一条 + alice 语音 = 4 条
	assert.equal(result.deleted, 4);
	assert.deepEqual(JSON.parse(result.packet), {
		protocolVersion: 1,
		type: "messages_purged",
		scope: "room",
		deleted: 4,
	});
	// 关键：管理员本人的消息也在清理范围内。
	assert.equal(
		scalar(database, "SELECT COUNT(*) FROM messages WHERE channel_id = 10 AND deleted_at IS NULL"),
		0,
	);

	await result.cleanupPromise;
	assert.deepEqual(deletedFiles, ["10/voice.webm"]);

	// 省略 senderId 也应当按整会话处理（老客户端不带 scope 字段时不会退化成「只删某人」）。
	const withoutSender = await createMessagePurge()(env, ADMIN_META, {});
	assert.equal(withoutSender.scope, "room");
	assert.equal(withoutSender.deleted, 0);
});

test("整会话清空拒绝非管理员与不存在的会话", async () => {
	const { env } = createHarness();
	const purge = createMessagePurge();

	await assert.rejects(
		purge(env, { principal: { userId: 2 }, room: { id: 10, kind: "dm" } }, { scope: "room" }),
		(error) =>
			error instanceof MessagePurgeError &&
			error.message === "只有管理员可以清空会话消息" &&
			error.status === 403,
	);
	await assert.rejects(
		purge(env, { principal: { userId: 1, isSuperAdmin: true }, room: { id: 404, kind: "dm" } }, { scope: "room" }),
		(error) =>
			error instanceof MessagePurgeError &&
			error.message === "会话不存在" &&
			error.status === 404,
	);
});

test("整会话清空鉴权只认站点管理员，kind 与 id 必须匹配", async () => {
	const { env } = createHarness();

	const admin = await authorizeRoomPurge(env.DB, { userId: 1, isSuperAdmin: true }, "dm", 10);
	assert.equal(admin.ok, true);
	assert.equal(admin.siteAdmin, true);

	const wsAdmin = await authorizeRoomPurge(env.DB, { userId: 1, isAdmin: true }, "dm", 10);
	assert.equal(wsAdmin.ok, true);

	const member = await authorizeRoomPurge(env.DB, { userId: 2 }, "dm", 10);
	assert.deepEqual(member, { ok: false, reason: "forbidden" });

	assert.deepEqual(
		await authorizeRoomPurge(env.DB, { userId: 1, isSuperAdmin: true }, "broadcast", 10),
		{ ok: false, reason: "invalid_room" },
	);
	// kind 与真实房间类型不符时不能命中：防止用 dm 的 id 清掉同名私群。
	assert.deepEqual(
		await authorizeRoomPurge(env.DB, { userId: 1, isSuperAdmin: true }, "dm", 11),
		{ ok: false, reason: "not_found" },
	);
	assert.deepEqual(
		await authorizeRoomPurge(env.DB, { userId: 1, isSuperAdmin: true }, "dm", 404),
		{ ok: false, reason: "not_found" },
	);
});

test("清空成员消息向客户端收敛无效目标、越权与不在会话三种错误", async () => {
	const { env } = createHarness();
	const purge = createMessagePurge();

	await assert.rejects(
		purge(env, ADMIN_META, { senderId: 0 }),
		(error) => error instanceof MessagePurgeError && error.message === "成员不存在" && error.status === 400,
	);
	await assert.rejects(
		purge(env, ADMIN_META, { senderId: "abc" }),
		(error) => error instanceof MessagePurgeError && error.message === "成员不存在",
	);

	await assert.rejects(
		purge(env, { principal: { userId: 2 }, room: { id: 10, kind: "dm" } }, { senderId: 3 }),
		(error) => error instanceof MessagePurgeError && error.message === "只有管理员可以清空成员消息",
	);

	await assert.rejects(
		purge(env, ADMIN_META, { senderId: 999 }),
		(error) => error instanceof MessagePurgeError && error.message === "该成员不在此会话中",
	);

	// 房间类型与 id 不匹配时按「不存在」处理，避免探测到其他会话。
	await assert.rejects(
		purge(env, { principal: { userId: 1, isSuperAdmin: true }, room: { id: 11, kind: "dm" } }, { senderId: 2 }),
		(error) => error instanceof MessagePurgeError && error.message === "该成员不在此会话中",
	);
});

test("清空权限只认站点管理员，但要求目标成员确实在会话内", async () => {
	const { env } = createHarness();

	const admin = await authorizeSenderPurge(env.DB, { userId: 1, isSuperAdmin: true }, "dm", 10, 2);
	assert.equal(admin.ok, true);
	assert.equal(admin.siteAdmin, true);
	assert.equal(admin.senderId, 2);

	// WS 侧身份字段叫 isAdmin，与 REST 的 isSuperAdmin 同义。
	const wsAdmin = await authorizeSenderPurge(env.DB, { userId: 1, isAdmin: true }, "dm", 10, 3);
	assert.equal(wsAdmin.ok, true);

	const member = await authorizeSenderPurge(env.DB, { userId: 2 }, "dm", 10, 3);
	assert.deepEqual(member, { ok: false, reason: "forbidden" });

	const badKind = await authorizeSenderPurge(env.DB, { userId: 1, isSuperAdmin: true }, "broadcast", 10, 2);
	assert.deepEqual(badKind, { ok: false, reason: "invalid_room" });

	const missingRoom = await authorizeSenderPurge(env.DB, { userId: 1, isSuperAdmin: true }, "dm", 404, 2);
	assert.deepEqual(missingRoom, { ok: false, reason: "not_found" });

	const outsider = await authorizeSenderPurge(env.DB, { userId: 1, isSuperAdmin: true }, "dm", 10, 999);
	assert.deepEqual(outsider, { ok: false, reason: "not_found" });

	const badSender = await authorizeSenderPurge(env.DB, { userId: 1, isSuperAdmin: true }, "dm", 10, 0);
	assert.deepEqual(badSender, { ok: false, reason: "forbidden" });
});

test("前端在管理员席位开放清空入口，并按发送者回收本地消息", () => {
	const chatPage = read("frontend/src/pages/ChatPage.vue");
	assert.match(chatPage, /async function purgeMemberMessages\(target\)/);
	assert.match(chatPage, /t\('chat\.purgeMemberMessagesConfirm', \{ name \}\)/);
	assert.match(chatPage, /const result = await purgeSenderMessages\(senderId\);/);
	assert.match(chatPage, /if \(!result\.viaSocket\) \{[\s\S]{0,120}await loadMessages\(\);/);
	assert.match(chatPage, /v-if="activeRoom\.kind === 'dm' && isSiteAdmin && activeRoom\.otherUser"/);
	// 单聊头部的按钮必须清整个会话（双方），而不是只清对方。
	assert.match(chatPage, /async function purgeConversationMessages\(\)/);
	assert.match(chatPage, /const result = await purgeRoomMessages\(\);/);
	assert.match(chatPage, /t\('chat\.purgeConversationConfirm', \{ name \}\)/);
	assert.match(chatPage, /@click="purgeConversationMessages"/);
	assert.match(chatPage, /:can-purge="isSiteAdmin"/);
	assert.match(chatPage, /@purge-member-messages="purgeMemberMessages"/);

	const memberPanel = read("frontend/src/components/chat/MemberPanel.vue");
	assert.match(memberPanel, /canPurge: \{\n\s+type: Boolean,\n\s+default: false\n\s+\}/);
	assert.match(memberPanel, /'purge-member-messages'/);
	assert.match(memberPanel, /v-if="canPurge"/);
	assert.match(memberPanel, /emit\('purge-member-messages', member\)/);

	const room = read("frontend/src/composables/useChatRoom.js");
	assert.match(room, /payload\.type === "messages_purged"/);
	assert.match(room, /Number\(message\.sender\?\.id\) === purgedSenderId/);
	assert.match(room, /type: "purge_sender_messages", senderId: targetId/);
	assert.match(room, /type: "purge_sender_messages", scope: "room"/);
	assert.match(room, /api\.purgeSenderMessages\(room\.kind, room\.id, targetId\)/);
	assert.match(room, /api\.purgeRoomMessages\(room\.kind, room\.id\)/);
	// 整会话事件要把本地列表整体清空，不能按 sender 过滤。
	assert.match(room, /if \(wholeRoom\) \{\n\t+messages\.value = \[\];/);
	assert.match(room, /purgeRoomMessages,$/m);

	const api = read("frontend/src/api.js");
	assert.match(api, /purgeSenderMessages\(kind, roomId, senderId\)/);
	assert.match(api, /\/v1\/rooms\/\$\{encodeURIComponent\(kind\)\}\/\$\{Number\(roomId\)\}\/messages\?\$\{query\.toString\(\)\}/);
	assert.match(api, /purgeRoomMessages\(kind, roomId\)/);
	assert.match(api, /\{ method: 'DELETE' \}/);
});

test("服务端在 WS 与 REST 两条入口复用同一清空链路并广播合并事件", () => {
	const room = read("worker/src/do/ChannelRoom.js");
	assert.match(room, /import \{ purgeSenderMessages, MessagePurgeError \} from '\.\.\/message-purge\.js';/);
	assert.equal(room.match(/action\?\.type === 'purge_sender_messages'/g).length, 1);
	assert.equal(room.match(/payload\.type === 'purge_sender_messages'/g).length, 1);
	// REST 入口用 (meta, action)，WS 入口用 (currentMeta, payload)，同一函数两条通道各一次。
	assert.equal(room.match(/const result = await purgeSenderMessages\(this\.env, (?:meta|currentMeta), (?:action|payload)\);/g).length, 2);
	assert.ok(
		room.match(/purge_sender_messages'\)[\s\S]{0,200}await this\.broadcast\(result\.packet\);[\s\S]{0,80}this\.runAttachmentCleanup\(result\);/g).length >= 2,
	);

	const v1 = read("worker/src/api/v1.js");
	assert.match(v1, /app\.delete\('\/api\/v1\/rooms\/:kind\/:id\/messages'/);
	// senderId 变成可选：不带就是清空整个会话。
	assert.match(v1, /const action = \{ type: 'purge_sender_messages' \};/);
	assert.match(v1, /action\.senderId = senderId;/);
	assert.match(v1, /senderId 无效/);

	const schema = read("worker/schema.sql");
	assert.match(schema, /CREATE TRIGGER IF NOT EXISTS record_message_deleted_event/);
});

test("清空入口默认就是危险色，触屏设备也能认出来", () => {
	const chatPage = read("frontend/src/pages/ChatPage.vue");
	// --danger 只挂在 :hover 上的话，手机没有 hover，按钮会退化成一个灰色图标。
	assert.match(chatPage, /class="chat-header__button chat-header__button--danger chat-header__button--purge"/);
	assert.match(chatPage, /\.chat-header__button--purge \{\n\s+border-color: var\(--chat-danger\);\n\s+background: var\(--chat-danger-soft\);\n\s+color: var\(--chat-danger\);/);
	// 移动端 .chat-header__button 会抹掉 border/background，必须在该断点内重新上色。
	const mobileBlock = chatPage.slice(chatPage.indexOf("@media (max-width: 960px)"));
	assert.match(mobileBlock, /\.chat-header__button--purge \{\n\s+border: 1px solid var\(--chat-danger\);/);
	assert.match(mobileBlock, /background: var\(--chat-danger-soft\);/);
});

test("房间 WS 通时也要拿到真实清空条数，否则空结果永远静默", () => {
	const room = read("frontend/src/composables/useChatRoom.js");
	assert.match(room, /let pendingPurgeAck = null;/);
	// 挂起点必须带 scope：整会话回执不能被成员级挂起点误吞，反之亦然。
	assert.match(room, /function waitForPurgeAck\(scope, senderId, timeoutMs = 1500\)/);
	assert.match(room, /pendingPurgeAck\?\.scope === scope/);
	assert.match(room, /pendingPurgeAck\.scope === "room"/);
	assert.match(room, /pendingPurgeAck\.senderId === purgedSenderId/);
	assert.match(room, /deleted: Number\(payload\.deleted \|\| 0\),/);
	// 回执超时不重发请求，只回报 null，避免重复打库。
	assert.match(room, /ack \|\| \{ ok: true, viaSocket: true, deleted: null, scope \}/);

	const chatPage = read("frontend/src/pages/ChatPage.vue");
	assert.match(chatPage, /if \(result\.deleted === 0\) \{/);
});

test("三语文案都覆盖清空入口、确认与空结果提示", () => {
	const keys = [
		"chat.purgeMemberMessages",
		"chat.purgeMemberMessagesShort",
		"chat.purgeMemberMessagesConfirm",
		"chat.purgeMemberMessagesEmpty",
		"chat.purgeConversation",
		"chat.purgeConversationShort",
		"chat.purgeConversationConfirm",
		"chat.purgeConversationEmpty",
	];
	for (const locale of ["en-US", "zh-CN", "zh-TW"]) {
		const source = read(`frontend/src/locales/${locale}.js`);
		for (const key of keys) {
			assert.ok(source.includes(key), `${locale} 缺少 ${key}`);
		}
	}
	// 确认文案必须点明「双向消失、不可恢复」，否则容易被误当成对自己隐藏。
	assert.match(
		read("frontend/src/locales/zh-CN.js"),
		/'chat\.purgeMemberMessagesConfirm': '[^']*双方都将看不到[^']*无法恢复[^']*'/,
	);
	// 整会话清空必须明说「包括你自己发的」，否则用户会以为只清对方。
	assert.match(
		read("frontend/src/locales/zh-CN.js"),
		/'chat\.purgeConversationConfirm': '[^']*双方的全部消息[^']*包括你自己发的[^']*无法恢复[^']*'/,
	);
});
