// 成员在线状态：靠"最近一次已认证活动"的时间窗口推断，避免额外的心跳表与定时任务。
// 写入按用户节流，认证中间件每个请求只做一次内存比较。

const TOUCH_INTERVAL_MS = 40 * 1000;
// 窗口要略大于节流间隔，否则活跃用户会在两次写入之间被误判为离线。
export const PRESENCE_ONLINE_WINDOW_MS = 90 * 1000;

const touchedAt = new Map();

function utcTimestamp(value) {
	const raw = String(value || '').trim();
	if (!raw) return 0;
	// D1 的 CURRENT_TIMESTAMP 是 "YYYY-MM-DD HH:MM:SS"（UTC），补上时区再解析。
	const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw;
	const parsed = Date.parse(normalized);
	return Number.isFinite(parsed) ? parsed : 0;
}

export function presenceFromRow(row, now = Date.now()) {
	const lastSeen = utcTimestamp(row?.last_seen_at);
	return {
		lastSeenAt: lastSeen ? new Date(lastSeen).toISOString() : null,
		online: Boolean(lastSeen) && now - lastSeen < PRESENCE_ONLINE_WINDOW_MS,
		lastMessageAt: row?.last_message_at || null,
	};
}

export function touchUserPresence(env, userId, now = Date.now()) {
	const id = Number(userId);
	if (!id) return Promise.resolve();
	const previous = touchedAt.get(id) || 0;
	if (now - previous < TOUCH_INTERVAL_MS) return Promise.resolve();
	touchedAt.set(id, now);
	// 多 isolate 场景下内存节流失效，SQL 条件再兜一层，避免每个请求都真实写行。
	try {
		return env.DB.prepare(
			`UPDATE users SET last_seen_at = CURRENT_TIMESTAMP
			 WHERE id = ?
			   AND (last_seen_at IS NULL OR last_seen_at < datetime('now', '-35 seconds'))`,
		)
			.bind(id)
			.run()
			.catch(() => {});
	} catch {
		// prepare 同步抛错（连接不可用/测试桩）同样不能影响业务请求。
		return Promise.resolve();
	}
}

// 仅测试使用：重置节流缓存。
export function resetPresenceThrottle() {
	touchedAt.clear();
}
