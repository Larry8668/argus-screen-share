// Drop caps, shared by the browser and the Worker (worker/drop.ts imports this file),
// so the two can't drift. Sized for the Cloudflare free plan: 5 GB of Durable Object
// storage per account, 2 MB per SQLite row.

const MiB = 1024 * 1024;

export const MAX_FILE_BYTES = 25 * MiB;
export const MAX_SESSION_BYTES = 100 * MiB;
/** Plaintext per file chunk. Each stored chunk is this + 28 bytes (IV + GCM tag). */
export const CHUNK_BYTES = 1 * MiB;
/** IV (12) + AES-GCM tag (16). */
export const CHUNK_OVERHEAD = 28;
/** A text item's ciphertext, base64-decoded. */
export const MAX_TEXT_BYTES = 16 * 1024;
/** Encrypted file meta (name, type, size, sender). */
export const MAX_META_BYTES = 2048;
export const MAX_ITEMS = 200;
export const MAX_SOCKETS = 10;

export const TTL_CHOICES = [600, 3600, 86_400] as const;
export const MAX_TTL_SECONDS = 86_400;
/** A live session (stream chat) survives its owner dropping off for this long. */
export const LIVE_GRACE_MS = 60_000;
/** An upload that never finished is swept after this. */
export const UPLOAD_STALE_MS = 600_000;
/** Ceiling on what all sessions together may hold, under the 5 GB account limit. */
export const ACCOUNT_BUDGET_BYTES = 4 * 1024 * MiB;
/** Wrong tokens allowed per session per window before every auth gets 429. */
export const AUTH_FAIL_LIMIT = 10;
export const AUTH_FAIL_WINDOW_MS = 600_000;
/** A socket must authenticate this soon after opening. */
export const AUTH_TIMEOUT_MS = 5000;

/** Images up to this size get an inline preview (downloaded automatically). */
export const PREVIEW_MAX_BYTES = 5 * MiB;

export type DropScope = "d" | "s";

// WebSocket close codes.
export const CLOSE_EXPIRED = 4010;
export const CLOSE_AUTH_TIMEOUT = 4011;
export const CLOSE_AUTH_FAILED = 4012;
export const CLOSE_FULL = 4013;
export const CLOSE_ENDED = 4014;
