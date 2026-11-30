// DropClient: one Drop session in the browser (worker/drop.ts on the other end).
//
// Text goes over a WebSocket (with ping and backoff reconnect, shaped like
// lib/signaling.ts); files go over HTTP in encrypted 1 MiB chunks, three at a time,
// each retried up to three times. Everything leaving the browser is ciphertext: see
// crypto.ts for the keys. Items arrive as raw ciphertext and are decrypted here into
// DropItem; one that won't decrypt is kept and marked, never thrown.

import {
  chunkAad,
  decryptBytes,
  deriveKeys,
  encryptBytes,
  newItemId,
  openJson,
  randomToken,
  sealJson,
  sha256Hex,
  DecryptError,
  type DropKeys,
} from "./crypto";
import {
  CHUNK_BYTES,
  CLOSE_AUTH_FAILED,
  CLOSE_ENDED,
  CLOSE_EXPIRED,
  CLOSE_FULL,
  MAX_FILE_BYTES,
  type DropScope,
} from "./limits";

/** What the server stores per item: ciphertext and counts only. */
type RawItem = { id: string; kind: "text" | "file"; created: number; bytes: number; chunks: number; body: string };

export type FileInfo = { name: string; type: string; size: number };

export type DropItem = {
  id: string;
  kind: "text" | "file";
  created: number;
  bytes: number;
  chunks: number;
  /** Sender's display name, from inside the encrypted body. */
  from: string;
  text?: string;
  file?: FileInfo;
  /** Couldn't be decrypted (wrong key, or tampered). */
  broken?: boolean;
};

/** Someone connected right now. Names are encrypted in transit like everything else. */
export type Person = { id: string; name: string; me: boolean; owner: boolean };

export type SessionInfo = { createdAt: number; expiresAt: number; live: boolean; owner: boolean; bytes: number };

export type DropStatus = "connecting" | "open" | "reconnecting" | "ended" | "auth-failed" | "rate-limited" | "full";

export type DropErrorCode =
  | "auth"
  | "gone"
  | "rate-limited"
  | "code-in-use"
  | "too-large"
  | "session-full"
  | "server-full"
  | "network"
  | "aborted"
  | "decrypt";

export class DropError extends Error {
  readonly code: DropErrorCode;
  constructor(code: DropErrorCode, message?: string) {
    super(message ?? DROP_ERROR_TEXT[code]);
    this.code = code;
    this.name = "DropError";
  }
}

export const DROP_ERROR_TEXT: Record<DropErrorCode, string> = {
  auth: "Wrong key or passcode.",
  gone: "This drop has ended or never existed.",
  "rate-limited": "Too many wrong attempts. Try again in a few minutes.",
  "code-in-use": "That code is already in use. Try again.",
  "too-large": "Files can be up to 25 MB.",
  "session-full": "This drop is full (100 MB or 200 items).",
  "server-full": "Drop storage is full right now. Try again later.",
  network: "Connection problem. Check your network and try again.",
  aborted: "Cancelled.",
  decrypt: "Couldn't decrypt this. Wrong key or passcode?",
};

export type Progress = (done: number, total: number) => void;

export type DropEvents = {
  onState?: (info: SessionInfo, items: DropItem[]) => void;
  /** sessionBytes: the server's running total after this change. */
  onItem?: (item: DropItem, sessionBytes: number) => void;
  onRemoved?: (id: string, sessionBytes: number) => void;
  onEnded?: (reason: "expired" | "closed") => void;
  /** Devices connected to the session right now (this one included). */
  onPresence?: (devices: number, people: Person[]) => void;
  onStatus?: (status: DropStatus) => void;
  /** Server-side refusal of a text post (too long, session full). */
  onPostError?: (id: string, error: DropError) => void;
};

const PING_INTERVAL_MS = 25_000;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 10_000];
const PARALLEL = 3;
const CHUNK_RETRIES = 3;

export { newItemId };

export class DropClient {
  readonly scope: DropScope;
  readonly code: string;
  private readonly keys: DropKeys;
  private readonly ownerToken: string | null;
  private readonly base: string;
  private name: string;
  private events: DropEvents = {};
  private ws: WebSocket | null = null;
  private pingTimer: number | undefined;
  private retryTimer: number | undefined;
  private awaitingPong = false;
  private attempt = 0;
  private stopped = true;
  /** Text posts sent but not yet echoed back; resent after a reconnect (the server dedups by id). */
  private readonly pending = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  /** This socket's id in presence lists (from the server's "state"). */
  private sid = "";
  private whoTimer: number | undefined;
  private readonly onOnline = () => {
    if (this.stopped || this.ws) return;
    window.clearTimeout(this.retryTimer);
    this.open();
  };

  private constructor(scope: DropScope, code: string, keys: DropKeys, ownerToken: string | null, name: string) {
    this.scope = scope;
    this.code = code;
    this.keys = keys;
    this.ownerToken = ownerToken;
    this.name = name;
    this.base = `/api/drop/${scope}/${code}`;
  }

  /**
   * Creates the session (or resumes it, when this browser already created it: the owner
   * token is remembered per tab). `ttlSeconds` for a timed session, `live` for one that
   * lasts while its owner stays connected.
   */
  static async create(
    scope: DropScope,
    code: string,
    secret: Uint8Array<ArrayBuffer>,
    lifetime: { ttlSeconds: number } | { live: true },
    name = "",
  ): Promise<{ client: DropClient; expiresAt: number }> {
    const keys = await deriveKeys(secret);
    const ownerToken = readOwner(scope, code) ?? randomToken();
    const res = await request(`/api/drop/${scope}/${code}`, {
      method: "POST",
      body: JSON.stringify({ authHash: keys.authHash, ownerHash: await sha256Hex(ownerToken), ...lifetime }),
    });
    if (res.status === 409) throw new DropError("code-in-use");
    if (!res.ok) throw await errorOf(res);
    saveOwner(scope, code, ownerToken);
    const { expiresAt } = (await res.json()) as { expiresAt: number };
    return { client: new DropClient(scope, code, keys, ownerToken, name), expiresAt };
  }

  /** Checks the key against the server first, so a wrong passcode is a clear error, not a dead socket. */
  static async join(scope: DropScope, code: string, secret: Uint8Array<ArrayBuffer>, name = ""): Promise<DropClient> {
    const keys = await deriveKeys(secret);
    const res = await request(`/api/drop/${scope}/${code}`, { headers: { Authorization: `Bearer ${keys.authToken}` } });
    if (!res.ok) throw await errorOf(res);
    // The creator re-joining from the same tab keeps owner rights.
    return new DropClient(scope, code, keys, readOwner(scope, code), name);
  }

  get isOwnerCapable(): boolean {
    return this.ownerToken !== null;
  }

  setName(name: string): void {
    this.name = name;
    // Tell the others (their "here now" list), once typing pauses.
    window.clearTimeout(this.whoTimer);
    this.whoTimer = window.setTimeout(() => {
      const ws = this.ws;
      if (ws?.readyState === WebSocket.OPEN) void this.sealedName().then((who) => ws.send(JSON.stringify({ type: "who", who })));
    }, 500);
  }

  private sealedName(): Promise<string> {
    return sealJson(this.keys.encKey, { n: this.name });
  }

  connect(events: DropEvents): void {
    this.events = events;
    this.stopped = false;
    window.addEventListener("online", this.onOnline);
    this.open();
  }

  close(): void {
    this.stopped = true;
    window.removeEventListener("online", this.onOnline);
    window.clearInterval(this.pingTimer);
    window.clearTimeout(this.retryTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      if (ws.readyState <= WebSocket.OPEN) ws.close(1000, "done");
    }
  }

  // ---------- socket ----------

  private open(): void {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    this.events.onStatus?.(this.attempt === 0 ? "connecting" : "reconnecting");
    const ws = new WebSocket(`${proto}://${location.host}${this.base}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      void this.sealedName().then((who) =>
        ws.send(JSON.stringify({ type: "auth", token: this.keys.authToken, owner: this.ownerToken ?? undefined, who })),
      );
      this.awaitingPong = false;
      this.pingTimer = window.setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (this.awaitingPong) return this.dropDead(ws);
        this.awaitingPong = true;
        ws.send("ping");
      }, PING_INTERVAL_MS);
    };
    ws.onmessage = (event) => {
      this.awaitingPong = false;
      if (event.data === "pong") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data as string);
      } catch {
        return;
      }
      // In order: decrypting is async, and a "state" must land before the items after it.
      this.queue = this.queue.then(() => this.handle(ws, msg)).catch((err) => console.warn("drop: message failed", err));
    };
    ws.onclose = (event) => {
      // A socket this client already let go of (closed, or replaced by a reconnect) must
      // not trigger another reconnect: that would leave two sockets in the session.
      if (this.ws !== ws) return;
      window.clearInterval(this.pingTimer);
      this.ws = null;
      if (this.stopped) return;
      if (event.code === CLOSE_EXPIRED || event.code === CLOSE_ENDED) return this.finish(event.code === CLOSE_EXPIRED ? "expired" : "closed");
      if (event.code === CLOSE_AUTH_FAILED) {
        this.stopped = true;
        return this.events.onStatus?.(event.reason === "limited" ? "rate-limited" : "auth-failed");
      }
      if (event.code === CLOSE_FULL) {
        this.stopped = true;
        return this.events.onStatus?.("full");
      }
      this.scheduleRetry();
    };
  }

  private async handle(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    switch (msg.type) {
      case "state": {
        this.attempt = 0;
        this.sid = String(msg.sid ?? "");
        this.events.onStatus?.("open");
        const raw = msg.items as RawItem[];
        const items = await Promise.all(raw.map((r) => this.decryptItem(r)));
        const info: SessionInfo = {
          createdAt: Number(msg.createdAt) || Date.now(),
          expiresAt: Number(msg.expiresAt),
          live: msg.live === true,
          owner: msg.owner === true,
          bytes: Number(msg.bytes),
        };
        this.events.onState?.(info, items);
        for (const id of items.map((i) => i.id)) this.pending.delete(id);
        for (const [id, body] of this.pending) ws.send(JSON.stringify({ type: "post", id, body }));
        break;
      }
      case "item": {
        const item = await this.decryptItem(msg.item as RawItem);
        this.pending.delete(item.id);
        this.events.onItem?.(item, Number(msg.bytes));
        break;
      }
      case "presence": {
        const raw = Array.isArray(msg.people) ? (msg.people as { sid?: string; who?: string; owner?: boolean }[]) : [];
        const people = await Promise.all(
          raw.map(async (p, i): Promise<Person> => {
            let name = "";
            try {
              if (p.who) name = String((await openJson<{ n?: string }>(this.keys.encKey, p.who)).n ?? "");
            } catch {
              // Unreadable name: shown as "Someone".
            }
            return { id: p.sid || String(i), name, me: !!p.sid && p.sid === this.sid, owner: p.owner === true };
          }),
        );
        this.events.onPresence?.(Number(msg.devices) || people.length, people);
        break;
      }
      case "removed":
        this.events.onRemoved?.(String(msg.id), Number(msg.bytes));
        break;
      case "ended":
        this.finish(msg.reason === "closed" ? "closed" : "expired");
        break;
      case "error": {
        const code = String(msg.code);
        // A socket that missed its auth window: start over.
        if (code === "auth-timeout") return ws.close();
        if (typeof msg.id === "string" && this.pending.has(msg.id)) {
          this.pending.delete(msg.id);
          this.events.onPostError?.(msg.id, new DropError(code === "too-large" ? "too-large" : "session-full", String(msg.message)));
        }
        break;
      }
    }
  }

  private finish(reason: "expired" | "closed"): void {
    if (this.stopped) return;
    this.stopped = true;
    this.events.onStatus?.("ended");
    this.events.onEnded?.(reason);
    this.ws?.close();
  }

  private scheduleRetry(): void {
    const delay = RETRY_DELAYS_MS[Math.min(this.attempt++, RETRY_DELAYS_MS.length - 1)];
    this.events.onStatus?.("reconnecting");
    this.retryTimer = window.setTimeout(() => this.open(), delay);
  }

  private dropDead(ws: WebSocket): void {
    window.clearInterval(this.pingTimer);
    ws.onopen = ws.onmessage = ws.onclose = null;
    ws.close();
    if (this.ws === ws) this.ws = null;
    this.scheduleRetry();
  }

  private async decryptItem(raw: RawItem): Promise<DropItem> {
    const base = { id: raw.id, kind: raw.kind, created: raw.created, bytes: raw.bytes, chunks: raw.chunks, from: "" };
    try {
      if (raw.kind === "text") {
        const body = await openJson<{ t: string; n?: string }>(this.keys.encKey, raw.body);
        return { ...base, text: String(body.t), from: String(body.n ?? "") };
      }
      const meta = await openJson<{ name: string; type: string; size: number; n?: string }>(this.keys.encKey, raw.body);
      return {
        ...base,
        from: String(meta.n ?? ""),
        file: { name: String(meta.name || "file"), type: String(meta.type || "application/octet-stream"), size: Number(meta.size) },
      };
    } catch (err) {
      if (!(err instanceof DecryptError)) console.warn("drop: couldn't read an item", err);
      return { ...base, broken: true };
    }
  }

  // ---------- actions ----------

  /** Returns the new item's id; it shows up through onItem once the server has it. */
  async sendText(text: string): Promise<string> {
    const id = newItemId();
    const body = await sealJson(this.keys.encKey, { t: text, n: this.name });
    this.pending.set(id, body);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "post", id, body }));
    return id;
  }

  /** Encrypts and uploads a file in chunks. Resolves with the item id once complete. */
  async sendFile(file: File, onProgress?: Progress, signal?: AbortSignal, id = newItemId()): Promise<string> {
    if (file.size > MAX_FILE_BYTES) throw new DropError("too-large");
    const chunks = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
    const meta = await sealJson(this.keys.encKey, { name: file.name, type: file.type, size: file.size, n: this.name });
    const begin = await this.http(`${this.base}/file`, { method: "POST", body: JSON.stringify({ id, bytes: file.size, chunks, meta }), signal });
    if (!begin.ok) throw await errorOf(begin);

    let sent = 0;
    onProgress?.(0, file.size);
    await runPool(chunks, PARALLEL, async (n) => {
      const start = n * CHUNK_BYTES;
      const plain = new Uint8Array(await file.slice(start, start + CHUNK_BYTES).arrayBuffer());
      const sealed = await encryptBytes(this.keys.encKey, plain, chunkAad(id, n, chunks));
      await withRetry(signal, async () => {
        const res = await this.http(`${this.base}/file/${id}/${n}`, { method: "PUT", body: sealed, signal });
        if (!res.ok) throw await errorOf(res);
      });
      sent += plain.length;
      onProgress?.(sent, file.size);
    });

    const done = await this.http(`${this.base}/file/${id}/done`, { method: "POST", signal });
    if (!done.ok) throw await errorOf(done);
    return id;
  }

  /** Downloads and decrypts a file item. */
  async download(item: DropItem, onProgress?: Progress, signal?: AbortSignal): Promise<Blob> {
    if (!item.file) throw new DropError("decrypt");
    const parts: Uint8Array<ArrayBuffer>[] = new Array(item.chunks);
    let got = 0;
    onProgress?.(0, item.file.size);
    await runPool(item.chunks, PARALLEL, async (n) => {
      const sealed = await withRetry(signal, async () => {
        const res = await this.http(`${this.base}/file/${item.id}/${n}`, { signal });
        if (!res.ok) throw await errorOf(res);
        return new Uint8Array(await res.arrayBuffer());
      });
      try {
        parts[n] = await decryptBytes(this.keys.encKey, sealed, chunkAad(item.id, n, item.chunks));
      } catch {
        throw new DropError("decrypt");
      }
      got += parts[n].length;
      onProgress?.(got, item.file!.size);
    });
    return new Blob(parts, { type: item.file.type });
  }

  /** Owner only: removes one item for everyone. */
  async remove(id: string): Promise<void> {
    const res = await this.http(`${this.base}/item/${id}`, { method: "DELETE" }, true);
    if (!res.ok && res.status !== 404) throw await errorOf(res);
  }

  /** Owner only: ends the session now; everything is deleted. */
  async end(): Promise<void> {
    if (!this.ownerToken) return;
    const res = await this.http(this.base, { method: "DELETE" }, true);
    if (!res.ok && res.status !== 404) throw await errorOf(res);
    clearStored(this.scope, this.code);
    this.finish("closed");
  }

  private http(url: string, init: RequestInit, asOwner = false): Promise<Response> {
    const token = asOwner ? this.ownerToken : this.keys.authToken;
    return request(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token ?? ""}` } });
  }
}

// ---------- helpers ----------

async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { cache: "no-store", ...init });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw new DropError("aborted");
    throw new DropError("network");
  }
}

async function errorOf(res: Response): Promise<DropError> {
  let code: string | undefined;
  try {
    code = ((await res.json()) as { code?: string }).code;
  } catch {
    // Not JSON.
  }
  if (res.status === 401) return new DropError("auth");
  if (res.status === 404) return new DropError("gone");
  if (res.status === 429) return new DropError("rate-limited");
  if (res.status === 413) return new DropError("too-large");
  if (res.status === 507) return new DropError(code === "server-full" ? "server-full" : "session-full");
  return new DropError("network", `Server said ${res.status}.`);
}

/** Runs task(0..count-1) with at most `width` in flight; the first failure stops the rest. */
async function runPool(count: number, width: number, task: (n: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (failed === null && next < count) {
      const n = next++;
      try {
        await task(n);
      } catch (err) {
        failed ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, count) }, worker));
  if (failed !== null) throw failed;
}

/** Retries network hiccups (not refusals like auth or size) with a short backoff. */
async function withRetry<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw new DropError("aborted");
    try {
      return await fn();
    } catch (err) {
      const retriable = err instanceof DropError && err.code === "network";
      if (!retriable || attempt >= CHUNK_RETRIES) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

// ---------- per-tab storage (guarded like lib/prefs.ts) ----------

const ownerKey = (scope: DropScope, code: string) => `argus.drop.owner.${scope}.${code}`;
export const secretKey = (scope: DropScope, code: string) => `argus.drop.secret.${scope}.${code}`;

function readOwner(scope: DropScope, code: string): string | null {
  return readSession(ownerKey(scope, code));
}

function saveOwner(scope: DropScope, code: string, token: string): void {
  writeSession(ownerKey(scope, code), token);
}

export function clearStored(scope: DropScope, code: string): void {
  removeSession(ownerKey(scope, code));
  removeSession(secretKey(scope, code));
}

export function readSession(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeSession(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // Storage blocked; a reload will need the link again.
  }
}

function removeSession(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Storage blocked.
  }
}
