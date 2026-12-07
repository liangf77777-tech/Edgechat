import { isVerifiedInternalRequest, parseVerifiedUserId } from '../verified-identity.js';
import { durableObjectHealth } from '../maintenance/do-health.ts';
import { handleCallLease } from '../calls/lease.ts';
import { validateSession } from '../session.js';

export class UserInbox {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.connections = new Set();
    // 每条连接最近一次会话校验的时间：鉴权是 2 次 I/O（KV + D1），
    // 一条通话信令要给两端各发一次，每次都查会把 SDP/候选的到达拖到秒级。
    this.authAt = new Map();

    for (const socket of this.state.getWebSockets()) {
      this.connections.add(socket);
    }
    // 应用层心跳由运行时直接应答，不唤醒 Durable Object。
    // 手机锁屏/切网造成的半开连接只能靠"pong 缺席"判死。
    try {
      this.state.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    } catch {
      // 测试替身或旧运行时没有这个 API，心跳退化为单向（不影响功能）。
    }
  }

  async broadcastCall(payload) {
    // SDP 含网络候选地址；旧会话被撤销后不能继续从常驻 Inbox 获取通话信令。
    const packet = JSON.stringify(payload);
    for (const socket of this.connections) {
      let meta;
      try { meta = socket.deserializeAttachment?.(); } catch { this.connections.delete(socket); continue; }
      if (!meta?.token) continue;
      const checkedAt = this.authAt.get(socket) || 0;
      if (Date.now() - checkedAt > 60_000) {
        let auth;
        try {
          auth = await validateSession(this.env, meta.token);
        } catch {
          // 鉴权服务抖动不等于会话失效：这一条连接本轮跳过，绝不因此关闭它。
          // 过去这里任何异常都会走到 4401，而 4401 在前端是"不再重连"，
          // 于是一次抖动就让实时通道永久失效，只能刷新页面。
          continue;
        }
        if (!auth?.ok || auth.session.userId !== meta.userId) {
          this.authAt.delete(socket);
          try { socket.close(4401, 'session_invalid'); } catch { /* 已关闭 */ }
          this.connections.delete(socket);
          continue;
        }
        this.authAt.set(socket, Date.now());
      }
      try { socket.send(packet); }
      catch { this.connections.delete(socket); this.authAt.delete(socket); }
    }
  }

  broadcast(packet) {
    for (const socket of this.connections) {
      try {
        socket.send(packet);
      } catch {
        this.connections.delete(socket);
        this.authAt.delete(socket);
      }
    }
  }

  async fetch(request) {
    const health = durableObjectHealth(request, 'UserInbox');
    if (health) return health;
    const lease = await handleCallLease(request, this.state.storage);
    if (lease) return lease;
    const url = new URL(request.url);

    if (url.pathname === '/connect') {
      const userId = parseVerifiedUserId(request);
      if (!userId) {
        return new Response('Unauthorized', { status: 401 });
      }

      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected websocket', { status: 426 });
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ userId, token: url.searchParams.get('token') || '' });
      this.connections.add(server);
      server.send(JSON.stringify({ protocolVersion: 1, type: 'ready' }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/notify' && request.method === 'POST') {
      if (!isVerifiedInternalRequest(request)) {
        return new Response('Unauthorized', { status: 401 });
      }

      const payload = await request.json();
      if (payload.type?.startsWith('call_')) await this.broadcastCall(payload);
      else this.broadcast(JSON.stringify(payload));
      return Response.json({ ok: true });
    }

    return new Response('Not Found', { status: 404 });
  }

  webSocketClose(ws) {
    this.connections.delete(ws);
    this.authAt.delete(ws);
  }

  webSocketError(ws) {
    this.connections.delete(ws);
    this.authAt.delete(ws);
  }
}
