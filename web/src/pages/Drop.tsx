import { useEffect, useRef, useState } from "react";
import { Shell } from "../components/Shell";
import { CodeEntry } from "../components/CodeEntry";
import { DropPanel } from "../components/DropPanel";
import { RoomCard } from "../components/RoomCard";
import { Icon } from "../components/Icon";
import { generateCode, isValidCode, normalizeCode } from "../lib/code";
import { readName, saveName } from "../lib/prefs";
import { DropClient, DropError, clearStored, readSession, secretKey, writeSession } from "../lib/drop/client";
import { fromBase64Url, randomSecret, secretFromPasscode, toBase64Url } from "../lib/drop/crypto";
import { deviceName, useDrop } from "../lib/drop/useDrop";

type Mode = "link" | "passcode" | "open";
type Session = { client: DropClient; code: string; mode: Mode | null; secret: Uint8Array<ArrayBuffer>; n: number };

const LIFETIMES = [
  { seconds: 600, label: "10 min" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 86_400, label: "24 hours" },
];

const MODES: { id: Mode; label: string; icon: "link" | "lock" | "unlock"; body: string }[] = [
  { id: "link", label: "Link", icon: "link", body: "Only people with the link or QR can open it. The key never reaches the server." },
  { id: "passcode", label: "Passcode", icon: "lock", body: "Others type the code and a passcode you choose." },
  { id: "open", label: "Open", icon: "unlock", body: "Anyone with the 6-character code can read it. Fine for a link to yourself, not for secrets." },
];

const modeKey = (code: string) => `argus.drop.mode.d.${code}`;
let sessionCounter = 0;

/**
 * /drop: short-lived encrypted sessions for text, links and files between any devices.
 * Start one (pick a lifetime and how others get in), or join by link, QR, code or
 * code + passcode. The key lives in this tab (sessionStorage), so a reload rejoins.
 */
export function Drop() {
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [askPasscode, setAskPasscode] = useState<string | null>(null);
  const started = useRef(false);

  // Arriving with ?c=CODE (link, QR, reload): join straight away.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = new URLSearchParams(location.search);
    const code = normalizeCode(params.get("c") ?? "");
    if (!isValidCode(code)) return;
    const fragment = new URLSearchParams(location.hash.slice(1)).get("k");
    if (fragment) {
      writeSession(secretKey("d", code), fragment);
      // The key stays out of the address bar (history, screenshots, screen shares).
      history.replaceState(null, "", `/drop?c=${code}`);
    }
    const stored = readSession(secretKey("d", code));
    void (async () => {
      if (stored) {
        try {
          return await enter(code, fromBase64Url(stored), (readSession(modeKey(code)) as Mode | null) ?? (fragment ? "link" : null));
        } catch (err) {
          if (!(err instanceof DropError && err.code === "auth")) return fail(err);
        }
      }
      await tryOpen(code);
    })();
  }, []);

  function fail(err: unknown) {
    setBusy(null);
    setError(err instanceof DropError ? err.message : "Something went wrong. Try again.");
  }

  async function enter(code: string, secret: Uint8Array<ArrayBuffer>, mode: Mode | null): Promise<void> {
    setBusy("Opening the drop…");
    setError(null);
    const client = await DropClient.join("d", code, secret, readName() || deviceName());
    writeSession(secretKey("d", code), toBase64Url(secret));
    if (mode) writeSession(modeKey(code), mode);
    history.replaceState(null, "", `/drop?c=${code}`);
    setAskPasscode(null);
    setBusy(null);
    setSession({ client, code, mode, secret, n: ++sessionCounter });
  }

  // A bare code is either an Open drop (empty passcode) or needs its passcode.
  async function tryOpen(code: string) {
    setBusy("Looking for that drop…");
    setError(null);
    try {
      await enter(code, await secretFromPasscode(code, ""), "open");
    } catch (err) {
      if (err instanceof DropError && err.code === "auth") {
        setBusy(null);
        setAskPasscode(code);
        history.replaceState(null, "", `/drop?c=${code}`);
        return;
      }
      fail(err);
    }
  }

  async function withPasscode(code: string, passcode: string) {
    try {
      await enter(code, await secretFromPasscode(code, passcode), "passcode");
    } catch (err) {
      setBusy(null);
      setError(err instanceof DropError && err.code === "auth" ? "That passcode doesn't open this drop." : err instanceof DropError ? err.message : "Couldn't open it.");
    }
  }

  async function create(ttlSeconds: number, mode: Mode, passcode: string) {
    setBusy("Starting a drop…");
    setError(null);
    for (let attempt = 0; attempt < 4; attempt++) {
      const code = generateCode();
      try {
        const secret = mode === "link" ? randomSecret() : await secretFromPasscode(code, mode === "open" ? "" : passcode);
        const { client } = await DropClient.create("d", code, secret, { ttlSeconds }, readName() || deviceName());
        writeSession(secretKey("d", code), toBase64Url(secret));
        writeSession(modeKey(code), mode);
        history.pushState(null, "", `/drop?c=${code}`);
        setBusy(null);
        setSession({ client, code, mode, secret, n: ++sessionCounter });
        return;
      } catch (err) {
        if (err instanceof DropError && err.code === "code-in-use") continue;
        return fail(err);
      }
    }
    fail(new DropError("code-in-use"));
  }

  function leave() {
    if (session) clearStored("d", session.code);
    setSession(null);
    setAskPasscode(null);
    history.pushState(null, "", "/drop");
  }

  if (session) return <DropSession key={session.n} session={session} onLeave={leave} />;

  return (
    <Shell>
      <section className="hero compact">
        <div className="hero-icon">
          <Icon name="drop" size={28} />
        </div>
        <h1>
          Drop it <span className="accent">across</span>.
        </h1>
        <p className="lede">Send text, links and files between any devices. Encrypted in your browser, deleted when time's up.</p>
      </section>

      {busy && (
        <div className="drop-busy" role="status">
          <span className="spinner small" /> {busy}
        </div>
      )}
      {error && (
        <p className="warn-box drop-start-error" role="alert">
          <Icon name="info" size={16} /> {error}
        </p>
      )}

      {askPasscode ? (
        <PasscodeCard code={askPasscode} busy={!!busy} onSubmit={(p) => void withPasscode(askPasscode, p)} onBack={() => {
          setAskPasscode(null);
          setError(null);
          history.replaceState(null, "", "/drop");
        }} />
      ) : (
        <div className="drop-start">
          <StartCard busy={!!busy} onStart={(ttl, mode, pass) => void create(ttl, mode, pass)} />
          <section className="card drop-join">
            <div className="eyebrow">Join a drop</div>
            <p className="hint">Opened a link or scanned a QR? You're in already. Otherwise type the code.</p>
            <CodeEntry action="Join" autoFocus={false} onSubmit={(code) => void tryOpen(code)} />
          </section>
        </div>
      )}

      <p className="footnote drop-foot">
        Items are encrypted in your browser and held on Cloudflare until the drop ends, then deleted. The server can't read
        them. Open drops are weaker: the code alone is enough to read them.
      </p>
    </Shell>
  );
}

function StartCard({ busy, onStart }: { busy: boolean; onStart: (ttl: number, mode: Mode, passcode: string) => void }) {
  const [ttl, setTtl] = useState(3600);
  const [mode, setMode] = useState<Mode>("link");
  const [passcode, setPasscode] = useState("");
  const weak = mode === "passcode" && passcode.length < 4;
  const chosen = MODES.find((m) => m.id === mode)!;
  return (
    <section className="card drop-create">
      <div className="eyebrow">Start a drop</div>
      <div className="drop-field">
        <span className="drop-label">Lasts</span>
        <div className="segmented" role="radiogroup" aria-label="How long the drop lasts">
          {LIFETIMES.map((l) => (
            <button key={l.seconds} type="button" role="radio" aria-checked={ttl === l.seconds} className={ttl === l.seconds ? "active" : ""} onClick={() => setTtl(l.seconds)}>
              {l.label}
            </button>
          ))}
        </div>
      </div>
      <div className="drop-field">
        <span className="drop-label">Who can open it</span>
        <div className="segmented" role="radiogroup" aria-label="Protection">
          {MODES.map((m) => (
            <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} className={mode === m.id ? "active" : ""} onClick={() => setMode(m.id)}>
              <Icon name={m.icon} size={14} /> {m.label}
            </button>
          ))}
        </div>
        <p className={`hint subtle drop-mode-note ${mode === "open" ? "is-weak" : ""}`}>{chosen.body}</p>
      </div>
      {mode === "passcode" && (
        <input
          className="input"
          type="text"
          value={passcode}
          onChange={(e) => setPasscode(e.target.value)}
          placeholder="Choose a passcode (4+ characters)"
          autoComplete="off"
          spellCheck={false}
          aria-label="Passcode"
        />
      )}
      <button className="btn btn-primary btn-lg" disabled={busy || weak} onClick={() => onStart(ttl, mode, passcode)}>
        Start drop <Icon name="arrow" size={18} />
      </button>
    </section>
  );
}

function PasscodeCard({ code, busy, onSubmit, onBack }: { code: string; busy: boolean; onSubmit: (passcode: string) => void; onBack: () => void }) {
  const [passcode, setPasscode] = useState("");
  return (
    <section className="card drop-passcode">
      <div className="hero-icon small">
        <Icon name="lock" size={22} />
      </div>
      <h2>
        Drop <span className="code-inline">{code}</span> needs a passcode
      </h2>
      <p className="hint">Ask whoever started it.</p>
      <form
        className="field-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (passcode) onSubmit(passcode);
        }}
      >
        <input className="input" type="password" value={passcode} onChange={(e) => setPasscode(e.target.value)} placeholder="Passcode" autoFocus aria-label="Passcode" />
        <button className="btn btn-primary" type="submit" disabled={!passcode || busy}>
          Open <Icon name="arrow" size={16} />
        </button>
      </form>
      <button className="btn btn-ghost small self-center" onClick={onBack}>
        <Icon name="back" size={14} /> Different code
      </button>
    </section>
  );
}

function DropSession({ session, onLeave }: { session: Session; onLeave: () => void }) {
  const drop = useDrop(session.client);
  const [name, setName] = useState(readName);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const { code, mode } = session;
  const link = `${location.origin}/drop?c=${code}${mode === "link" ? `#k=${toBase64Url(session.secret)}` : ""}`;
  const owner = !!drop.info?.owner;

  useEffect(() => {
    if (!confirmEnd) return;
    const t = window.setTimeout(() => setConfirmEnd(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmEnd]);

  const invite = (
    <RoomCard code={code} link={link} linkLabel={mode === "link" ? "Link (includes the key)" : "Link"} qrOpen={false}>
      {mode === "passcode" && <p className="hint subtle">Others also need the passcode.</p>}
      {mode === "open" && <p className="hint subtle drop-weak">Open drop: anyone with the code can read it.</p>}
      {mode === null && <p className="hint subtle">Share the link you joined with.</p>}
      <label className="drop-name">
        <span className="drop-label">Your name</span>
        <input
          className="input"
          value={name}
          maxLength={40}
          placeholder={`Optional · you show as “${deviceName()}”`}
          onChange={(e) => {
            setName(e.target.value);
            saveName(e.target.value);
            session.client.setName(e.target.value.trim() || deviceName());
          }}
        />
      </label>
      <div className="btn-row">
        <button className="btn btn-ghost" onClick={onLeave}>
          <Icon name="logout" size={16} /> Leave
        </button>
        {owner && !drop.ended && (
          <button className={`btn ${confirmEnd ? "btn-danger" : "btn-ghost danger"}`} onClick={() => (confirmEnd ? void drop.end() : setConfirmEnd(true))}>
            <Icon name="trash" size={16} /> {confirmEnd ? "Delete everything now?" : "End drop"}
          </button>
        )}
      </div>
    </RoomCard>
  );

  return (
    <Shell status={drop.ended ? "Ended" : drop.status === "open" ? "Connected" : "Connecting"} tone={drop.ended ? "idle" : drop.status === "open" ? "ok" : "wait"}>
      <div className="drop-layout">
        <div className="drop-main">
          <DropPanel drop={drop} variant="page" />
        </div>
        <aside className="drop-side">
          <details className="drop-invite-toggle" open={window.matchMedia?.("(min-width: 861px)").matches ?? true}>
            <summary>
              <Icon name="qr" size={16} /> Invite another device <span className="code-inline">{code}</span>
            </summary>
            {invite}
          </details>
        </aside>
      </div>
    </Shell>
  );
}
