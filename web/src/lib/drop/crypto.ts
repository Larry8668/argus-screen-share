// Drop encryption, WebCrypto only. Also runs under Node (scripts/drop-check.mjs).
//
// One session secret S (32 bytes) → HKDF-SHA-256 → two independent values:
//   encKey     AES-GCM 256, never leaves the browser
//   authToken  32 bytes (base64url), shown to the server as proof of membership;
//              the server keeps only SHA-256(authToken)
// S is random (Link mode, carried in the URL fragment, which browsers never send to a
// server) or PBKDF2(passcode) (Passcode and Open modes).
//
// Every text item, file meta and file chunk is AES-GCM with a fresh 12-byte IV, stored
// as iv || ciphertext. File chunks also bind "itemId|index|count" as associated data, so
// the server can't reorder, drop or swap chunks between files without decryption failing.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const PBKDF2_ITERATIONS = 200_000;

/** Wrong key, wrong passcode, or tampered data: AES-GCM refused to decrypt. */
export class DecryptError extends Error {
  constructor() {
    super("wrong key or passcode");
    this.name = "DecryptError";
  }
}

export type DropKeys = { encKey: CryptoKey; authToken: string; authHash: string };

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  // getRandomValues fills at most 64 KiB per call.
  for (let i = 0; i < n; i += 65_536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65_536)));
  return out;
}

export function randomSecret(): Uint8Array<ArrayBuffer> {
  return randomBytes(32);
}

/** Owner token: random, kept by the creator only; the server stores its hash. */
export function randomToken(): string {
  return toBase64Url(randomBytes(32));
}

/** Item ids: 16 base64url characters. */
export function newItemId(): string {
  return toBase64Url(randomBytes(12));
}

/** S for Passcode and Open (empty passcode) modes. Salted with the code so equal passcodes differ per session. */
export async function secretFromPasscode(code: string, passcode: string): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey("raw", enc.encode(passcode.normalize("NFC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: enc.encode(`argus-drop:${code}`), iterations: PBKDF2_ITERATIONS },
    base,
    256,
  );
  return new Uint8Array(bits);
}

export async function deriveKeys(secret: Uint8Array<ArrayBuffer>): Promise<DropKeys> {
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey", "deriveBits"]);
  const hkdf = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) });
  const encKey = await crypto.subtle.deriveKey(hkdf("argus-drop/enc/v1"), base, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const authToken = toBase64Url(new Uint8Array(await crypto.subtle.deriveBits(hkdf("argus-drop/auth/v1"), base, 256)));
  return { encKey, authToken, authHash: await sha256Hex(authToken) };
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function encryptBytes(key: CryptoKey, data: Uint8Array<ArrayBuffer>, aad?: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const iv = randomBytes(12);
  const params: AesGcmParams = aad ? { name: "AES-GCM", iv, additionalData: aad } : { name: "AES-GCM", iv };
  const sealed = new Uint8Array(await crypto.subtle.encrypt(params, key, data));
  const out = new Uint8Array(12 + sealed.length);
  out.set(iv);
  out.set(sealed, 12);
  return out;
}

export async function decryptBytes(key: CryptoKey, blob: Uint8Array<ArrayBuffer>, aad?: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (blob.length < 28) throw new DecryptError();
  const iv = blob.slice(0, 12);
  const params: AesGcmParams = aad ? { name: "AES-GCM", iv, additionalData: aad } : { name: "AES-GCM", iv };
  try {
    return new Uint8Array(await crypto.subtle.decrypt(params, key, blob.slice(12)));
  } catch {
    throw new DecryptError();
  }
}

/** A JSON value → base64(iv || ciphertext), for text items and file meta. */
export async function sealJson(key: CryptoKey, value: unknown): Promise<string> {
  return toBase64(await encryptBytes(key, enc.encode(JSON.stringify(value))));
}

export async function openJson<T>(key: CryptoKey, sealed: string): Promise<T> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64(sealed);
  } catch {
    throw new DecryptError();
  }
  const plain = await decryptBytes(key, bytes);
  try {
    return JSON.parse(dec.decode(plain)) as T;
  } catch {
    throw new DecryptError();
  }
}

export function chunkAad(itemId: string, index: number, count: number): Uint8Array<ArrayBuffer> {
  return enc.encode(`${itemId}|${index}|${count}`);
}

// ---------- base64 ----------

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return fromBase64(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
}
