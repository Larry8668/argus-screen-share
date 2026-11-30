// Exercises DropDO + DropLedgerDO end to end with the real browser crypto
// (src/lib/drop/crypto.ts, run directly by Node 24's TypeScript support).
// Needs a local Worker with the test switches, which production never sets. Build first:
// wrangler dev runs the built config in dist/ (the source config has no assets folder).
//   npm run build
//   npx wrangler dev --port 8799 --persist-to /tmp/drop-check --var DROP_TEST:1 --var DROP_BUDGET_BYTES:115343360
//   node scripts/drop-check.mjs localhost:8799
// Use a fresh --persist-to folder each run: sessions from a previous run still hold
// ledger budget.
import {
  chunkAad,
  decryptBytes,
  deriveKeys,
  encryptBytes,
  newItemId,
  openJson,
  randomBytes,
  randomSecret,
  randomToken,
  sealJson,
  secretFromPasscode,
  sha256Hex,
} from "../src/lib/drop/crypto.ts";
import { CHUNK_BYTES, MAX_SOCKETS } from "../src/lib/drop/limits.ts";

const ARG = process.argv[2] ?? "localhost:8799";
const BASE = /^https?:\/\//.test(ARG) ? ARG.replace(/\/$/, "") : `http://${ARG}`;
const WS_BASE = BASE.replace(/^http/, "ws");
const MiB = 1024 * 1024;
const results = [];
const check = (name, ok, extra = "") => {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  (" + extra + ")" : ""}`);
  console.log(results.at(-1));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const code = () => "DC" + Math.random().toString(36).slice(2, 6).toUpperCase().padEnd(4, "X");

async function session({ ttlSeconds = 3600, live = false, scope = "d", passcode } = {}) {
  const c = code();
  const secret = passcode === undefined ? randomSecret() : await secretFromPasscode(c, passcode);
  const keys = await deriveKeys(secret);
  const owner = randomToken();
  const res = await fetch(`${BASE}/api/drop/${scope}/${c}`, {
    method: "POST",
    body: JSON.stringify({ authHash: keys.authHash, ownerHash: await sha256Hex(owner), ttlSeconds, live }),
  });
  return { code: c, scope, keys, owner, res, url: `${BASE}/api/drop/${scope}/${c}` };
}

const auth = (token) => ({ Authorization: `Bearer ${token}` });

function socket(s, token = s.keys.authToken, owner) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/api/drop/${s.scope}/${s.code}/ws`);
    const inbox = [];
    const waiters = [];
    ws.closed = new Promise((res) => ws.addEventListener("close", (e) => res(e)));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      // Device counts arrive whenever someone joins or leaves; kept aside, checked below.
      if (m.type === "presence") return void (ws.devices = m.devices);
      const w = waiters.shift();
      if (w) w(m);
      else inbox.push(m);
    };
    ws.next = (ms = 4000) =>
      new Promise((res) => {
        if (inbox.length) return res(inbox.shift());
        const waiter = (m) => {
          clearTimeout(t);
          res(m);
        };
        const t = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          res(null);
        }, ms);
        waiters.push(waiter);
      });
    ws.onopen = () => {
      if (token !== null) ws.send(JSON.stringify({ type: "auth", token, owner }));
      resolve(ws);
    };
    ws.onerror = () => reject(new Error("socket error"));
  });
}

async function upload(s, bytes) {
  const id = newItemId();
  const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
  const meta = await sealJson(s.keys.encKey, { name: "test.bin", type: "application/octet-stream", size: bytes.length, from: "check" });
  const begin = await fetch(`${s.url}/file`, { method: "POST", headers: auth(s.keys.authToken), body: JSON.stringify({ id, bytes: bytes.length, chunks, meta }) });
  if (begin.status !== 201) return { id, begin };
  for (let n = 0; n < chunks; n++) {
    const plain = bytes.slice(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES);
    const sealed = await encryptBytes(s.keys.encKey, plain, chunkAad(id, n, chunks));
    const put = await fetch(`${s.url}/file/${id}/${n}`, { method: "PUT", headers: auth(s.keys.authToken), body: sealed });
    if (put.status !== 204) return { id, begin, put };
  }
  const done = await fetch(`${s.url}/file/${id}/done`, { method: "POST", headers: auth(s.keys.authToken) });
  return { id, begin, done, chunks };
}

async function fetchChunk(s, id, n) {
  const res = await fetch(`${s.url}/file/${id}/${n}`, { headers: auth(s.keys.authToken) });
  return new Uint8Array(await res.arrayBuffer());
}

const beginOnly = (s, bytes) =>
  fetch(`${s.url}/file`, {
    method: "POST",
    headers: auth(s.keys.authToken),
    body: JSON.stringify({ id: newItemId(), bytes, chunks: Math.max(1, Math.ceil(bytes / CHUNK_BYTES)), meta: "AAAA" }),
  });

// ---------- create / resume / conflict ----------
const A = await session();
check("create → 201", A.res.status === 201, `got ${A.res.status}`);
const again = await fetch(A.url, { method: "POST", body: JSON.stringify({ authHash: A.keys.authHash, ownerHash: await sha256Hex(A.owner), ttlSeconds: 3600 }) });
check("create again, same owner → 200 (resume)", again.status === 200, `got ${again.status}`);
const clash = await fetch(A.url, { method: "POST", body: JSON.stringify({ authHash: A.keys.authHash, ownerHash: await sha256Hex(randomToken()), ttlSeconds: 3600 }) });
check("create again, other owner → 409", clash.status === 409, `got ${clash.status}`);
const badTtl = await fetch(`${BASE}/api/drop/d/${code()}`, { method: "POST", body: JSON.stringify({ authHash: A.keys.authHash, ownerHash: A.keys.authHash, ttlSeconds: 999999 }) });
check("ttl over 24 h → 400", badTtl.status === 400, `got ${badTtl.status}`);
const badCode = await fetch(`${BASE}/api/drop/d/abc`, { method: "POST", body: "{}" });
check("bad code → 400", badCode.status === 400, `got ${badCode.status}`);
const badScope = await fetch(`${BASE}/api/drop/x/${A.code}`, { method: "POST", body: "{}" });
check("bad scope → 404", badScope.status === 404, `got ${badScope.status}`);

// ---------- join checks ----------
const right = await fetch(A.url, { headers: auth(A.keys.authToken) });
check("info with right token → 200", right.status === 200, `got ${right.status}`);
const wrong = await fetch(A.url, { headers: auth(randomToken()) });
check("info with wrong token → 401", wrong.status === 401, `got ${wrong.status}`);
const unknown = await fetch(`${BASE}/api/drop/d/ZZZZZZ`, { headers: auth(A.keys.authToken) });
check("unknown session → 404", unknown.status === 404, `got ${unknown.status}`);
const otherScope = await fetch(`${BASE}/api/drop/s/${A.code}`, { headers: auth(A.keys.authToken) });
check("same code, other scope → 404 (scopes never collide)", otherScope.status === 404, `got ${otherScope.status}`);

// ---------- sockets + text ----------
const s1 = await socket(A);
const st1 = await s1.next();
check("socket auth → state", st1?.type === "state" && Array.isArray(st1.items) && st1.owner === false, JSON.stringify(st1)?.slice(0, 80));
const own = await socket(A, A.keys.authToken, A.owner);
const st2 = await own.next();
check("owner socket → state.owner true", st2?.owner === true);
const bad = await socket(A, randomToken());
const badMsg = await bad.next();
const badClose = await bad.closed;
check("wrong token socket → error + close 4012", badMsg?.code === "auth" && badClose.code === 4012, `${badMsg?.code} ${badClose.code}`);
// The server says auth-timeout and closes (4011). Local workerd doesn't always deliver a
// close sent from an alarm, so either signal counts; the browser client closes on the message.
const silent = await socket(A, null);
const silentOutcome = await Promise.race([silent.next(9000).then((m) => m?.code), silent.closed.then((e) => e.code)]);
check("socket that never authenticates → auth-timeout", silentOutcome === "auth-timeout" || silentOutcome === 4011, `got ${silentOutcome}`);
silent.close();

const textId = newItemId();
s1.send(JSON.stringify({ type: "post", id: textId, body: await sealJson(A.keys.encKey, { t: "hello https://example.com", n: "Ana" }) }));
const echo1 = await s1.next();
const echo2 = await own.next();
const opened = echo2?.item ? await openJson(A.keys.encKey, echo2.item.body) : null;
check("text reaches every socket", echo1?.type === "item" && echo2?.item?.id === textId);
check("text decrypts on the other side", opened?.t === "hello https://example.com" && opened?.n === "Ana");
const late = await socket(A);
const lateState = await late.next();
check("late joiner gets the text in state", lateState?.items?.some((i) => i.id === textId));
await sleep(300);
check("presence counts signed-in devices (3)", s1.devices === 3 && late.devices === 3, `${s1.devices} ${late.devices}`);
const big = "A".repeat(4 * 6000); // 18000 bytes decoded > 16 KiB
s1.send(JSON.stringify({ type: "post", id: newItemId(), body: big }));
const bigErr = await s1.next();
check("text over 16 KiB refused", bigErr?.type === "error" && bigErr.code === "too-large", JSON.stringify(bigErr));
const wrongKey = await deriveKeys(randomSecret());
let decryptFailed = false;
try {
  await openJson(wrongKey.encKey, echo2.item.body);
} catch (e) {
  decryptFailed = e.name === "DecryptError";
}
check("wrong key → DecryptError", decryptFailed);

// ---------- files ----------
const data = randomBytes(3 * MiB + 12345);
const up = await upload(A, data);
check("3 MiB file: begin 201, done 200", up.begin.status === 201 && up.done?.status === 200, `${up.begin.status} ${up.done?.status}`);
const fileMsg = await s1.next();
check("file item broadcast after done", fileMsg?.type === "item" && fileMsg.item.id === up.id && fileMsg.item.kind === "file");
const parts = [];
for (let n = 0; n < up.chunks; n++) parts.push(await decryptBytes(A.keys.encKey, await fetchChunk(A, up.id, n), chunkAad(up.id, n, up.chunks)));
const joined = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
let off = 0;
for (const p of parts) {
  joined.set(p, off);
  off += p.length;
}
check("file round trip byte-for-byte", joined.length === data.length && joined.every((b, i) => b === data[i]), `${joined.length} vs ${data.length}`);
const meta = await openJson(A.keys.encKey, fileMsg.item.body);
check("file meta decrypts", meta.name === "test.bin" && meta.size === data.length);
const chunk0 = await fetchChunk(A, up.id, 0);
const tampered = chunk0.slice();
tampered[100] ^= 1;
let tamperFail = false;
try {
  await decryptBytes(A.keys.encKey, tampered, chunkAad(up.id, 0, up.chunks));
} catch {
  tamperFail = true;
}
check("tampered chunk fails to decrypt", tamperFail);
let swapFail = false;
try {
  await decryptBytes(A.keys.encKey, await fetchChunk(A, up.id, 1), chunkAad(up.id, 0, up.chunks));
} catch {
  swapFail = true;
}
check("chunk in the wrong position fails to decrypt", swapFail);
const noAuthChunk = await fetch(`${A.url}/file/${up.id}/0`);
check("chunk without token → 401", noAuthChunk.status === 401, `got ${noAuthChunk.status}`);
const head = await fetch(`${A.url}/file/${up.id}/0`, { headers: auth(A.keys.authToken) });
check("chunk response is no-store", head.headers.get("cache-control") === "no-store");
await head.arrayBuffer();

// remove
const notOwner = await fetch(`${A.url}/item/${textId}`, { method: "DELETE", headers: auth(A.keys.authToken) });
check("remove item with member token → 401", notOwner.status === 401, `got ${notOwner.status}`);
const rm = await fetch(`${A.url}/item/${textId}`, { method: "DELETE", headers: auth(A.owner) });
const removed = await s1.next();
check("owner removes item → 204 + removed broadcast", rm.status === 204 && removed?.type === "removed" && removed.id === textId, `${rm.status} ${JSON.stringify(removed)}`);

// ---------- caps ----------
const tooBig = await beginOnly(A, 26 * MiB);
check("26 MiB file refused → 413", tooBig.status === 413, `got ${tooBig.status}`);
// Parallel begins must not lose updates to the session total (they interleave across
// the ledger call). Five at once: exactly four fit in 100 MiB. Session ended right after
// so it doesn't eat the ledger budget used below.
const R = await session();
const raced = await Promise.all(Array.from({ length: 5 }, () => beginOnly(R, 25 * MiB).then((r) => r.status)));
check("five parallel 25 MiB begins → exactly four accepted", raced.filter((s) => s === 201).length === 4, raced.join(","));
await fetch(R.url, { method: "DELETE", headers: auth(R.owner) });

const B = await session();
const fours = [];
for (let i = 0; i < 4; i++) fours.push((await beginOnly(B, 25 * MiB)).status);
const fifth = await beginOnly(B, 25 * MiB);
const fifthBody = await fifth.json();
check("four 25 MiB uploads accepted", fours.every((s) => s === 201), fours.join(","));
check("fifth 25 MiB refused → 507 session-full", fifth.status === 507 && fifthBody.code === "session-full", `${fifth.status} ${fifthBody.code}`);

// ---------- ledger (budget 110 MiB via DROP_BUDGET_BYTES) ----------
const C = await session();
const overBudget = await beginOnly(C, 25 * MiB);
const overBody = await overBudget.json();
check("account budget exceeded → 507 server-full", overBudget.status === 507 && overBody.code === "server-full", `${overBudget.status} ${overBody.code}`);
const endB = await fetch(B.url, { method: "DELETE", headers: auth(B.owner) });
check("owner ends session → 204", endB.status === 204, `got ${endB.status}`);
const afterRelease = await beginOnly(C, 25 * MiB);
check("budget recovers after a session ends", afterRelease.status === 201, `got ${afterRelease.status}`);
const goneB = await fetch(B.url, { headers: auth(B.keys.authToken) });
check("ended session → 404", goneB.status === 404, `got ${goneB.status}`);

// ---------- socket cap ----------
const D = await session();
const many = [];
for (let i = 0; i < MAX_SOCKETS; i++) {
  const ws = await socket(D);
  await ws.next();
  many.push(ws);
}
const extra = await socket(D);
const extraMsg = await extra.next();
check(`socket ${MAX_SOCKETS + 1} refused (full)`, extraMsg?.code === "full", JSON.stringify(extraMsg));
for (const ws of many) ws.close();

// ---------- auth failure limit ----------
const E = await session();
const fails = [];
for (let i = 0; i < 10; i++) fails.push((await fetch(E.url, { headers: auth(randomToken()) })).status);
const eleventh = await fetch(E.url, { headers: auth(randomToken()) });
const rightButLimited = await fetch(E.url, { headers: auth(E.keys.authToken) });
check("10 wrong tokens → 401s", fails.every((s) => s === 401), fails.join(","));
check("11th → 429, even the right token", eleventh.status === 429 && rightButLimited.status === 429, `${eleventh.status} ${rightButLimited.status}`);

// ---------- passcode mode ----------
const P = await session({ passcode: "tulip 42" });
const emptyTry = await deriveKeys(await secretFromPasscode(P.code, ""));
const emptyRes = await fetch(P.url, { headers: auth(emptyTry.authToken) });
const goodTry = await deriveKeys(await secretFromPasscode(P.code, "tulip 42"));
const goodRes = await fetch(P.url, { headers: auth(goodTry.authToken) });
check("passcode session: empty passcode → 401, right passcode → 200", emptyRes.status === 401 && goodRes.status === 200, `${emptyRes.status} ${goodRes.status}`);

// ---------- timed expiry (2 s via DROP_TEST) ----------
const T = await session({ ttlSeconds: 2 });
const tws = await socket(T);
await tws.next();
const endedMsg = await tws.next(6000);
const tclose = await Promise.race([tws.closed, sleep(3000).then(() => ({ code: "none" }))]);
check("timed session: ended(expired) + close 4010", endedMsg?.type === "ended" && endedMsg.reason === "expired" && tclose.code === 4010, `${JSON.stringify(endedMsg)} ${tclose.code}`);
const tgone = await fetch(T.url, { headers: auth(T.keys.authToken) });
check("expired session → 404", tgone.status === 404, `got ${tgone.status}`);
const recreate = await fetch(T.url, { method: "POST", body: JSON.stringify({ authHash: T.keys.authHash, ownerHash: await sha256Hex(randomToken()), ttlSeconds: 600 }) });
check("expired code is free again (storage cleared)", recreate.status === 201, `got ${recreate.status}`);

// ---------- live session grace (3 s via DROP_TEST) ----------
const L = await session({ live: true, scope: "s" });
const member = await socket(L);
await member.next();
let ownerWs = await socket(L, L.keys.authToken, L.owner);
await ownerWs.next();
ownerWs.close();
await sleep(1500);
ownerWs = await socket(L, L.keys.authToken, L.owner);
await ownerWs.next();
await sleep(2500);
const stillThere = await fetch(L.url, { headers: auth(L.keys.authToken) });
check("live: owner back inside the grace → session kept", stillThere.status === 200, `got ${stillThere.status}`);
ownerWs.close();
const liveEnded = await member.next(8000);
check("live: owner gone past the grace → members get ended", liveEnded?.type === "ended", JSON.stringify(liveEnded));
const lgone = await fetch(L.url, { headers: auth(L.keys.authToken) });
check("live: session gone → 404", lgone.status === 404, `got ${lgone.status}`);

for (const ws of [s1, own, late]) ws.close();
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
