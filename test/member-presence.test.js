import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import initSqlJs from 'sql.js';
import { createD1Adapter } from './support/d1.js';
import {
	presenceFromRow,
	touchUserPresence,
	resetPresenceThrottle,
	PRESENCE_ONLINE_WINDOW_MS,
} from '../worker/src/presence.js';
import { listActiveUsers, listAdminUsers } from '../worker/src/data/users.js';

async function harness() {
	const SQL = await initSqlJs();
	const database = new SQL.Database();
	database.exec(readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8'));
	database.run("INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES (1,'alice','Alice','h','s'),(2,'bob','Bob','h','s')");
	database.run("INSERT INTO channels(id,name,kind,dm_key,created_by) VALUES (10,'dm','dm','1:2',1)");
	database.run('INSERT INTO channel_members(channel_id,user_id) VALUES(10,1),(10,2)');
	return { database, db: createD1Adapter(database) };
}

test('presence is derived from a short activity window and tolerates D1 UTC timestamps', () => {
	const now = Date.parse('2026-11-28T12:00:00Z');
	const fresh = presenceFromRow({ last_seen_at: '2026-11-28 11:59:30' }, now);
	assert.equal(fresh.online, true);
	assert.equal(fresh.lastSeenAt, '2026-11-28T11:59:30.000Z');

	const stale = presenceFromRow({ last_seen_at: '2026-11-28 11:57:00' }, now);
	assert.equal(stale.online, false);

	assert.equal(presenceFromRow({}, now).online, false);
	assert.equal(presenceFromRow({}, now).lastSeenAt, null);
	assert.ok(PRESENCE_ONLINE_WINDOW_MS > 40_000, '窗口必须大于写入节流间隔');
});

test('presence writes are throttled per user and never throw on database errors', async () => {
	const { database, db } = await harness();
	resetPresenceThrottle();
	const now = Date.now();
	await touchUserPresence({ DB: db }, 1, now);
	const first = database.exec('SELECT last_seen_at FROM users WHERE id = 1')[0].values[0][0];
	assert.ok(first, '首次活动应写入 last_seen_at');

	// 节流窗口内的第二次调用不能覆盖库里的值。
	database.run("UPDATE users SET last_seen_at = '2020-01-01 00:00:00' WHERE id = 1");
	await touchUserPresence({ DB: db }, 1, now + 1_000);
	assert.equal(database.exec('SELECT last_seen_at FROM users WHERE id = 1')[0].values[0][0], '2020-01-01 00:00:00');

	// 数据库异常只应被吞掉，不影响业务请求。
	await assert.doesNotReject(touchUserPresence({ DB: { prepare() { throw new Error('boom'); } } }, 2, now + 10_000));
	resetPresenceThrottle();
	database.close();
});

test('admin member list exposes presence and last message time, plain user list does not', async () => {
	const { database, db } = await harness();
	resetPresenceThrottle();
	database.run("UPDATE users SET last_seen_at = '2026-11-28 11:59:30' WHERE id = 1");
	database.run("INSERT INTO messages(id,channel_id,sender_id,content,created_at) VALUES (100,10,2,'hi','2026-11-27 09:15:00')");
	database.run("INSERT INTO messages(id,channel_id,sender_id,content,created_at) VALUES (101,10,2,'later','2026-11-28 10:30:45')");

	const adminRows = await listAdminUsers(db, 0, { isSuperAdmin: true });
	const bob = adminRows.find(user => user.id === 2);
	assert.equal(bob.lastMessageAt, '2026-11-28 10:30:45');
	assert.equal(typeof bob.online, 'boolean');
	const alice = adminRows.find(user => user.id === 1);
	assert.equal(alice.lastSeenAt, '2026-11-28T11:59:30.000Z');

	const plain = await listActiveUsers(db, 1);
	for (const user of plain) {
		assert.equal('online' in user, false, '普通接口不能投影在线状态');
		assert.equal('lastSeenAt' in user, false);
		assert.equal('lastMessageAt' in user, false);
	}
	database.close();
});

test('admin UI renders presence, last message time, and precise message timestamps', () => {
	const page = readFileSync(new URL('../frontend/src/pages/AdminUsersPage.vue', import.meta.url), 'utf8');
	assert.match(page, /users\.columns\.presence/);
	assert.match(page, /users\.columns\.lastMessage/);
	assert.match(page, /admin-presence--online/);
	assert.match(page, /formatPreciseDateTime\(user\.lastMessageAt\)/);
	const row = readFileSync(new URL('../frontend/src/components/chat/MessageRow.vue', import.meta.url), 'utf8');
	assert.match(row, /formatPreciseDateTime/);
	assert.match(row, /canModerate \? formatPreciseDateTime/);
});
