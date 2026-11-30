import { DurableObject } from "cloudflare:workers";
import {
  AUTH_FAIL_LIMIT,
  AUTH_FAIL_WINDOW_MS,
  AUTH_TIMEOUT_MS,
  CHUNK_BYTES,
  CHUNK_OVERHEAD,
  CLOSE_AUTH_FAILED,
  CLOSE_AUTH_TIMEOUT,
  CLOSE_ENDED,
  CLOSE_EXPIRED,
  CLOSE_FULL,
  LIVE_GRACE_MS,
  MAX_FILE_BYTES,
  MAX_ITEMS,
  MAX_META_BYTES,
  MAX_SESSION_BYTES,
  MAX_SOCKETS,
  MAX_TEXT_BYTES,
  MAX_TTL_SECONDS,
  TTL_CHOICES,
  UPLOAD_STALE_MS,
} from "../src/lib/drop/limits.js";

/**
 * DropDO: one instance per Drop session ("d:CODE" standalone, "s:CODE" stream chat).
 *
 * Store-and-forward for encrypted items. Browsers encrypt everything (AES-GCM) before
 * it arrives; this object only ever holds ciphertext, byte counts and two SHA-256 hashes:
 * the members' auth token and the creator's owner token. Text goes over the WebSocket;
 * files go over HTTP in 1 MiB chunks so a 25 MiB file never sits in one request or row.
 *
 * Lifetime: a timed session ends at expiresAt. A live session (stream chat) ends 60 s
 * after its last owner socket closes, or at the 24 h ceiling. Ending deletes everything
 * (ctx.storage.deleteAll) and releases the bytes held in DropLedgerDO.
 *
 * Uses the WebSocket Hibernation API like RoomDO, so open-but-idle sessions cost nothing.
 * Anything that must survive hibernation (auth failures, deadlines) lives in SQLite.
 */

// who: the device's display name, encrypted by the browser (opaque here). sid: a random
// per-socket id so a browser can tell its own entry apart.
type Attachment = { authed: boolean; owner: boolean; opened: number; who?: string; sid?: string };
type Item = { id: string; kind: "text" | "file"; created: number; bytes: number; chunks: number; body: string };
type Meta = {
  authHash: string;
  ownerHash: string;
  expiresAt: number;
  live: number;
  graceUntil: number | null;
  bytes: number;
  failCount: number;
  failWindowStart: number;
  session: string;
  scope: string;
  code: string;
};

const ITEM_ID = /^[A-Za-z0-9_-]{8,32}$/;
const MAX_WHO = 400; // base64 of a short encrypted name
const HASH = /^[0-9a-f]{64}$/;
const NOT_FOUND = { error: "no such session" };

export class DropDO extends DurableObject<Env> {
  private ready = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // deleteAll() drops the tables too, so they're (re)created on the next use.
  private ensure(): void {
    if (this.ready) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v);
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, created INTEGER NOT NULL, bytes INTEGER NOT NULL,
        chunks INTEGER NOT NULL, body BLOB, complete INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (item TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (item, n));
    `);
    this.ready = true;
  }

  async fetch(request: Request): Promise<Response> {
    this.ensure();
    const url = new URL(request.url);
    // /api/drop/:scope/:code/...rest (the Worker validated scope and code)
    const [, , , scope, code, ...rest] = url.pathname.split("/");
    const method = request.method;

    if (rest.length === 0 && method === "POST") return this.create(request, scope, code);

    const meta = this.meta();
    if (!meta) return Response.json(NOT_FOUND, { status: 404 });
    if (this.isOver(meta)) {
      await this.end("expired");
      return Response.json(NOT_FOUND, { status: 404 });
    }

    if (rest[0] === "ws" && rest.length === 1 && method === "GET") return this.openSocket(request);

    const token = bearer(request);
    if (rest.length === 0 && (method === "GET" || method === "DELETE")) {
      const denied = await this.check(meta, token, method === "DELETE" ? "owner" : "member");
      if (denied) return denied;
      if (method === "GET") return Response.json({ expiresAt: meta.expiresAt, live: meta.live === 1 });
      await this.end("closed");
      return new Response(null, { status: 204 });
    }
    if (rest[0] === "item" && rest.length === 2 && method === "DELETE") {
      const denied = await this.check(meta, token, "owner");
      if (denied) return denied;
      return this.removeItem(meta, rest[1]);
    }
    if (rest[0] === "file") {
      const denied = await this.check(meta, token, "member");
      if (denied) return denied;
      if (rest.length === 1 && method === "POST") return this.beginFile(request, meta);
      if (rest.length === 3 && rest[2] === "done" && method === "POST") return this.finishFile(rest[1]);
      if (rest.length === 3 && method === "PUT") return this.putChunk(request, rest[1], rest[2]);
      if (rest.length === 3 && method === "GET") return this.getChunk(rest[1], rest[2]);
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  // ---------- create / end ----------

  private async create(request: Request, scope: string, code: string): Promise<Response> {
    let body: { authHash?: unknown; ownerHash?: unknown; ttlSeconds?: unknown; live?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "body must be JSON" }, { status: 400 });
    }
    const { authHash, ownerHash } = body;
    if (typeof authHash !== "string" || !HASH.test(authHash) || typeof ownerHash !== "string" || !HASH.test(ownerHash)) {
      return Response.json({ error: "authHash and ownerHash must be SHA-256 hex" }, { status: 400 });
    }
    const live = body.live === true;
    const ttl = live ? MAX_TTL_SECONDS : Number(body.ttlSeconds);
    const testTtl = this.testing() && Number.isInteger(ttl) && ttl >= 1 && ttl <= MAX_TTL_SECONDS;
    if (!live && !testTtl && !(TTL_CHOICES as readonly number[]).includes(ttl)) {
      return Response.json({ error: `ttlSeconds must be one of ${TTL_CHOICES.join(", ")}` }, { status: 400 });
    }

    const existing = this.meta();
    if (existing && !this.isOver(existing)) {
      if (!timingSafeEqual(existing.ownerHash, ownerHash)) return Response.json({ error: "code in use" }, { status: 409 });
      // The creator coming back (reload, reconnect): same session, same items.
      return Response.json({ expiresAt: existing.expiresAt, live: existing.live === 1, resumed: true });
    }
    if (existing) await this.end("expired");
    this.ensure();

    const now = Date.now();
    const expiresAt = now + ttl * 1000;
    const values: Meta = {
      authHash,
      ownerHash,
      expiresAt,
      live: live ? 1 : 0,
      // A live session must see its owner's socket within the grace window.
      graceUntil: live ? now + this.grace() : null,
      bytes: 0,
      failCount: 0,
      failWindowStart: now,
      session: `${scope}:${code}:${now}`,
      scope,
      code,
    };
    for (const [k, v] of Object.entries(values)) this.setMeta(k as keyof Meta, v);
    await this.rearm();
    log({ event: "drop-create", scope, code, live, ttlS: ttl });
    return Response.json({ expiresAt, live }, { status: 201 });
  }

  private async end(reason: "expired" | "closed"): Promise<void> {
    const meta = this.meta();
    const payload = JSON.stringify({ type: "ended", reason });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
        ws.close(reason === "expired" ? CLOSE_EXPIRED : CLOSE_ENDED, reason);
      } catch {
        // Already closing.
      }
    }
    if (meta) {
      await this.ledger().release(meta.session);
      log({ event: "drop-end", scope: meta.scope, code: meta.code, reason, heldKiB: Math.round(meta.bytes / 1024) });
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.ready = false;
  }

  private isOver(meta: Meta): boolean {
    const now = Date.now();
    return now >= meta.expiresAt || (meta.graceUntil !== null && now >= meta.graceUntil);
  }

  // ---------- auth ----------

  /** null when allowed; otherwise the response to send (401, or 429 after too many failures). */
  private async check(meta: Meta, token: string | null, as: "member" | "owner"): Promise<Response | null> {
    const verdict = await this.verify(meta, token, as);
    if (verdict === "ok") return null;
    if (verdict === "limited") return Response.json({ error: "too many wrong attempts, try again later" }, { status: 429 });
    return Response.json({ error: "wrong key or passcode" }, { status: 401 });
  }

  private async verify(meta: Meta, token: string | null, as: "member" | "owner"): Promise<"ok" | "fail" | "limited"> {
    const now = Date.now();
    let { failCount, failWindowStart } = meta;
    if (now - failWindowStart > AUTH_FAIL_WINDOW_MS) {
      failCount = 0;
      failWindowStart = now;
      this.setMeta("failCount", 0);
      this.setMeta("failWindowStart", now);
    }
    // Checked before comparing, so a guesser can't learn anything once limited.
    if (failCount >= AUTH_FAIL_LIMIT) return "limited";
    const expected = as === "owner" ? meta.ownerHash : meta.authHash;
    if (token && timingSafeEqual(await sha256Hex(token), expected)) return "ok";
    this.setMeta("failCount", failCount + 1);
    log({ event: "drop-auth-fail", scope: meta.scope, code: meta.code, as, failures: failCount + 1 });
    return "fail";
  }

  // ---------- sockets ----------

  private openSocket(request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a websocket upgrade", { status: 426 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    if (this.activeSockets() >= MAX_SOCKETS) {
      server.accept();
      server.send(JSON.stringify({ type: "error", code: "full", message: `session full (${MAX_SOCKETS} devices max)` }));
      server.close(CLOSE_FULL, "session full");
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authed: false, owner: false, opened: Date.now() } satisfies Attachment);
    void this.rearm(); // the auth deadline
    return new Response(null, { status: 101, webSocket: client });
  }

  // Open sockets that are signed in or still inside their auth window. A socket told to
  // go away (closing, or past the deadline) doesn't hold a slot.
  private activeSockets(): number {
    const now = Date.now();
    return this.ctx.getWebSockets().filter((ws) => {
      const att = attachmentOf(ws);
      return ws.readyState === WebSocket.OPEN && (att.authed || now - att.opened < AUTH_TIMEOUT_MS);
    }).length;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensure();
    if (typeof message !== "string") return;
    const meta = this.meta();
    if (!meta) return ws.close(CLOSE_ENDED, "closed");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(message);
      if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
    } catch {
      return send(ws, { type: "error", code: "bad-message", message: "messages must be JSON objects" });
    }
    const att = attachmentOf(ws);

    if (!att.authed) {
      if (parsed.type !== "auth") return ws.close(CLOSE_AUTH_FAILED, "auth first");
      const verdict = await this.verify(meta, typeof parsed.token === "string" ? parsed.token : null, "member");
      if (verdict !== "ok") {
        send(ws, verdict === "limited"
          ? { type: "error", code: "rate-limited", message: "too many wrong attempts, try again later" }
          : { type: "error", code: "auth", message: "wrong key or passcode" });
        return ws.close(CLOSE_AUTH_FAILED, verdict);
      }
      const owner = typeof parsed.owner === "string" && (await this.verify(meta, parsed.owner, "owner")) === "ok";
      const who = cleanWho(parsed.who);
      const sid = crypto.randomUUID().slice(0, 8);
      ws.serializeAttachment({ ...att, authed: true, owner, who, sid } satisfies Attachment);
      log({ event: "drop-join", scope: meta.scope, code: meta.code, owner, devices: this.activeSockets() });
      if (owner && meta.graceUntil !== null) {
        this.setMeta("graceUntil", null);
        await this.rearm();
      }
      send(ws, { ...this.state(owner), sid });
      return this.presence();
    }

    if (parsed.type === "post") return this.postText(ws, meta, parsed);
    if (parsed.type === "who") {
      ws.serializeAttachment({ ...att, who: cleanWho(parsed.who) } satisfies Attachment);
      return this.presence();
    }
    send(ws, { type: "error", code: "bad-message", message: `unknown message type: ${String(parsed.type)}` });
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    await this.ownerLeft(ws);
    this.presence(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.ownerLeft(ws);
    this.presence(ws);
  }

  /** How many devices are in: shown as "3 devices here". `leaving` is a socket on its way out. */
  private presence(leaving?: WebSocket): void {
    if (!this.meta()) return;
    const here = this.ctx.getWebSockets().filter((w) => w !== leaving && w.readyState === WebSocket.OPEN && attachmentOf(w).authed);
    const people = here.map((w) => {
      const { sid, who, owner } = attachmentOf(w);
      return { sid, who, owner };
    });
    this.broadcast({ type: "presence", devices: here.length, people }, leaving);
  }

  // A live session starts its grace clock when the last owner socket goes.
  private async ownerLeft(ws: WebSocket): Promise<void> {
    this.ensure();
    if (!attachmentOf(ws).owner) return;
    const meta = this.meta();
    if (!meta || meta.live !== 1) return;
    const ownersLeft = this.ctx.getWebSockets().some((o) => o !== ws && attachmentOf(o).owner && o.readyState === WebSocket.OPEN);
    if (ownersLeft) return;
    this.setMeta("graceUntil", Date.now() + this.grace());
    await this.rearm();
  }

  private state(owner: boolean) {
    const meta = this.meta()!;
    const items = this.ctx.storage.sql
      .exec<Item>("SELECT id, kind, created, bytes, chunks, body FROM items WHERE complete = 1 ORDER BY created, id")
      .toArray();
    const createdAt = Number(meta.session.split(":")[2]) || 0;
    return { type: "state", createdAt, expiresAt: meta.expiresAt, live: meta.live === 1, owner, bytes: meta.bytes, items };
  }

  private broadcast(payload: unknown, except?: WebSocket): void {
    const data = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== except && attachmentOf(ws).authed) send(ws, data);
    }
  }

  // ---------- text ----------

  private postText(ws: WebSocket, meta: Meta, msg: Record<string, unknown>): void {
    const { id, body } = msg;
    if (typeof id !== "string" || !ITEM_ID.test(id) || typeof body !== "string") {
      return send(ws, { type: "error", code: "bad-message", message: "post needs an id and a body", id });
    }
    const bytes = base64Length(body);
    if (bytes === null || bytes > MAX_TEXT_BYTES) return send(ws, { type: "error", code: "too-large", message: "message too long", id });
    const refusal = this.roomFor(meta, bytes);
    if (refusal) return send(ws, { type: "error", ...refusal, id });
    const exists = this.ctx.storage.sql.exec("SELECT 1 FROM items WHERE id = ?", id).toArray().length > 0;
    if (exists) return; // a resend after a reconnect
    const created = Date.now();
    this.ctx.storage.sql.exec("INSERT INTO items VALUES (?, 'text', ?, ?, 0, ?, 1)", id, created, bytes, body);
    const total = this.addBytes(bytes);
    this.broadcast({ type: "item", item: { id, kind: "text", created, bytes, chunks: 0, body } satisfies Item, bytes: total });
  }

  /** Error code + message when the session can't take `bytes` more, else null. */
  private roomFor(meta: Meta, bytes: number): { code: string; message: string } | null {
    const count = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM items").one().n;
    if (count >= MAX_ITEMS) return { code: "session-full", message: `this session holds ${MAX_ITEMS} items at most` };
    const current = this.meta()?.bytes ?? meta.bytes; // fresh: `meta` may predate an await
    if (current + bytes > MAX_SESSION_BYTES) return { code: "session-full", message: "this session is full (100 MB)" };
    return null;
  }

  // ---------- files ----------

  private async beginFile(request: Request, meta: Meta): Promise<Response> {
    let body: { id?: unknown; bytes?: unknown; chunks?: unknown; meta?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "body must be JSON" }, { status: 400 });
    }
    const { id, meta: fileMeta } = body;
    const bytes = Number(body.bytes);
    const chunks = Number(body.chunks);
    if (typeof id !== "string" || !ITEM_ID.test(id) || typeof fileMeta !== "string" || !Number.isInteger(bytes) || bytes < 0) {
      return Response.json({ error: "id, bytes and meta required" }, { status: 400 });
    }
    if (bytes > MAX_FILE_BYTES) return Response.json({ error: "file too large (25 MB max)", code: "too-large" }, { status: 413 });
    if (chunks !== Math.max(1, Math.ceil(bytes / CHUNK_BYTES))) return Response.json({ error: "chunk count doesn't match size" }, { status: 400 });
    const metaBytes = base64Length(fileMeta);
    if (metaBytes === null || metaBytes > MAX_META_BYTES) return Response.json({ error: "meta too large" }, { status: 400 });

    const existing = this.ctx.storage.sql.exec<{ complete: number }>("SELECT complete FROM items WHERE id = ?", id).toArray()[0];
    if (existing) {
      return existing.complete ? Response.json({ error: "item exists" }, { status: 409 }) : Response.json({ id, resumed: true });
    }
    const refusal = this.roomFor(meta, bytes);
    if (refusal) return Response.json({ error: refusal.message, code: refusal.code }, { status: 507 });
    // Claim the session bytes before the ledger call: other requests run while it's in flight.
    this.ctx.storage.sql.exec("INSERT INTO items VALUES (?, 'file', ?, ?, ?, ?, 0)", id, Date.now(), bytes, chunks, fileMeta);
    this.addBytes(bytes);
    const stored = bytes + chunks * CHUNK_OVERHEAD;
    if (!(await this.ledger().reserve(meta.session, id, stored, meta.expiresAt))) {
      this.ctx.storage.sql.exec("DELETE FROM items WHERE id = ?", id);
      this.addBytes(-bytes);
      return Response.json({ error: "Drop storage is full right now, try later", code: "server-full" }, { status: 507 });
    }
    await this.rearm(); // stale-upload sweep
    log({ event: "drop-file-begin", scope: meta.scope, code: meta.code, kib: Math.round(bytes / 1024), chunks });
    return Response.json({ id }, { status: 201 });
  }

  private async putChunk(request: Request, id: string, nText: string): Promise<Response> {
    const item = this.fileItem(id);
    if (!item || item.complete) return Response.json({ error: "no upload in progress" }, { status: 404 });
    const n = Number(nText);
    if (!Number.isInteger(n) || n < 0 || n >= item.chunks) return Response.json({ error: "bad chunk index" }, { status: 400 });
    const declared = Number(request.headers.get("Content-Length") ?? "0");
    if (declared > CHUNK_BYTES + CHUNK_OVERHEAD) return Response.json({ error: "chunk too large" }, { status: 413 });
    const data = await request.arrayBuffer();
    if (data.byteLength > CHUNK_BYTES + CHUNK_OVERHEAD || data.byteLength < CHUNK_OVERHEAD) {
      return Response.json({ error: "bad chunk size" }, { status: 400 });
    }
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO chunks VALUES (?, ?, ?)", id, n, data);
    return new Response(null, { status: 204 });
  }

  private finishFile(id: string): Response {
    const item = this.fileItem(id);
    if (!item) return Response.json({ error: "no such upload" }, { status: 404 });
    if (!item.complete) {
      const have = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chunks WHERE item = ?", id).one().n;
      if (have !== item.chunks) return Response.json({ error: `missing chunks (${have}/${item.chunks})` }, { status: 409 });
      this.ctx.storage.sql.exec("UPDATE items SET complete = 1 WHERE id = ?", id);
      const m = this.meta();
      log({ event: "drop-file-done", scope: m?.scope, code: m?.code, kib: Math.round(item.bytes / 1024), chunks: item.chunks });
      const { complete: _, ...rest } = item;
      this.broadcast({ type: "item", item: rest, bytes: this.meta()?.bytes ?? 0 });
    }
    return Response.json({ id });
  }

  private getChunk(id: string, nText: string): Response {
    const item = this.fileItem(id);
    if (!item?.complete) return Response.json({ error: "no such file" }, { status: 404 });
    const row = this.ctx.storage.sql
      .exec<{ data: ArrayBuffer }>("SELECT data FROM chunks WHERE item = ? AND n = ?", id, Number(nText))
      .toArray()[0];
    if (!row) return Response.json({ error: "no such chunk" }, { status: 404 });
    return new Response(row.data, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
  }

  private async removeItem(meta: Meta, id: string): Promise<Response> {
    const item = this.ctx.storage.sql.exec<Item>("SELECT id, kind, bytes FROM items WHERE id = ?", id).toArray()[0];
    if (!item) return Response.json({ error: "no such item" }, { status: 404 });
    await this.dropItem(meta, item.id, item.bytes, item.kind === "file");
    this.broadcast({ type: "removed", id, bytes: meta.bytes });
    return new Response(null, { status: 204 });
  }

  private async dropItem(meta: Meta, id: string, bytes: number, file: boolean): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM chunks WHERE item = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM items WHERE id = ?", id);
    meta.bytes = this.addBytes(-bytes);
    if (file) await this.ledger().releaseItem(meta.session, id);
  }

  private fileItem(id: string): (Item & { complete: number }) | undefined {
    return this.ctx.storage.sql
      .exec<Item & { complete: number }>("SELECT id, kind, created, bytes, chunks, body, complete FROM items WHERE id = ? AND kind = 'file'", id)
      .toArray()[0];
  }

  // ---------- alarm ----------

  async alarm(): Promise<void> {
    this.ensure();
    const meta = this.meta();
    if (!meta) return;
    if (this.isOver(meta)) return this.end("expired");
    const now = Date.now();
    const stale = this.ctx.storage.sql
      .exec<{ id: string; bytes: number }>("SELECT id, bytes FROM items WHERE complete = 0 AND created < ?", now - UPLOAD_STALE_MS)
      .toArray();
    for (const s of stale) await this.dropItem(meta, s.id, s.bytes, true);
    if (stale.length) log({ event: "drop-stale-swept", scope: meta.scope, code: meta.code, count: stale.length });
    for (const ws of this.ctx.getWebSockets()) {
      const att = attachmentOf(ws);
      if (att.authed || now - att.opened < AUTH_TIMEOUT_MS) continue;
      try {
        send(ws, { type: "error", code: "auth-timeout", message: "no auth within 5 s" });
        ws.close(CLOSE_AUTH_TIMEOUT, "no auth");
      } catch {
        // Already closed (e.g. refused for a wrong token); nothing to do.
      }
    }
    await this.rearm();
  }

  /** Next wake-up: expiry, live grace, the oldest unfinished upload, or an auth deadline. */
  private async rearm(): Promise<void> {
    const meta = this.meta();
    if (!meta) return;
    let next = meta.expiresAt;
    if (meta.graceUntil !== null) next = Math.min(next, meta.graceUntil);
    const oldest = this.ctx.storage.sql.exec<{ t: number | null }>("SELECT MIN(created) AS t FROM items WHERE complete = 0").one().t;
    if (oldest !== null) next = Math.min(next, oldest + UPLOAD_STALE_MS);
    for (const ws of this.ctx.getWebSockets()) {
      const att = attachmentOf(ws);
      if (!att.authed) next = Math.min(next, att.opened + AUTH_TIMEOUT_MS);
    }
    await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 100));
  }

  // ---------- storage helpers ----------

  private meta(): Meta | null {
    const rows = this.ctx.storage.sql.exec<{ k: string; v: SqlStorageValue }>("SELECT k, v FROM meta").toArray();
    if (!rows.length) return null;
    const m = Object.fromEntries(rows.map((r) => [r.k, r.v])) as Record<string, unknown>;
    return {
      authHash: String(m.authHash),
      ownerHash: String(m.ownerHash),
      expiresAt: Number(m.expiresAt),
      live: Number(m.live),
      graceUntil: m.graceUntil === null || m.graceUntil === undefined ? null : Number(m.graceUntil),
      bytes: Number(m.bytes),
      failCount: Number(m.failCount),
      failWindowStart: Number(m.failWindowStart),
      session: String(m.session),
      scope: String(m.scope),
      code: String(m.code),
    };
  }

  /** Atomic: concurrent uploads interleave across the ledger RPC, so never read-modify-write. */
  private addBytes(delta: number): number {
    this.ctx.storage.sql.exec("UPDATE meta SET v = MAX(0, v + ?) WHERE k = 'bytes'", delta);
    return Number(this.ctx.storage.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k = 'bytes'").one().v);
  }

  private setMeta(k: keyof Meta, v: string | number | null): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", k, v);
  }

  // DROP_TEST=1 (local check script only, never set in production): short TTLs and a
  // 3 s live grace, so expiry can be tested without waiting minutes.
  private testing(): boolean {
    return (this.env as Env & { DROP_TEST?: string }).DROP_TEST === "1";
  }

  private grace(): number {
    return this.testing() ? 3000 : LIVE_GRACE_MS;
  }

  private ledger() {
    return this.env.DROP_LEDGER.get(this.env.DROP_LEDGER.idFromName("ledger"));
  }
}

function attachmentOf(ws: WebSocket): Attachment {
  return (ws.deserializeAttachment() as Attachment | null) ?? { authed: false, owner: false, opened: 0 };
}

function send(ws: WebSocket, payload: unknown): void {
  try {
    ws.send(typeof payload === "string" ? payload : JSON.stringify(payload));
  } catch {
    // Socket closing; the client resyncs from "state" when it reconnects.
  }
}

function cleanWho(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= MAX_WHO && /^[A-Za-z0-9+/]*={0,2}$/.test(value) ? value : undefined;
}

function bearer(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Decoded size of standard base64, or null if it isn't base64. */
function base64Length(text: string): number | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return (text.length / 4) * 3 - pad;
}

function log(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
}
