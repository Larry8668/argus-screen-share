import { useEffect, useRef, useState } from "react";
import { Shell } from "../components/Shell";
import { CodeEntry } from "../components/CodeEntry";
import { DragOverlay, DropPanel } from "../components/DropPanel";
import { DropComposer, TimerRing } from "../components/DropComposer";
import { QrCode } from "../components/QrCode";
import { CopyButton } from "../components/CopyButton";
import { Icon } from "../components/Icon";
import { HereNow, PeopleChip } from "../components/People";
import { Details } from "../components/Details";
import { useLog } from "../lib/useLog";
import { generateCode, isValidCode, normalizeCode } from "../lib/code";
import { readName, saveName } from "../lib/prefs";
import { DropClient, DropError, clearStored, readSession, secretKey, writeSession } from "../lib/drop/client";
import { fromBase64Url, randomSecret, secretFromPasscode, toBase64Url } from "../lib/drop/crypto";
import { deviceName, useDrop, type DropView } from "../lib/drop/useDrop";
import { catchWindowDrops } from "../lib/drop/dragdrop";
import { formatLeft, useNow } from "../lib/drop/time";

type Mode = "link" | "passcode" | "open";
/** What the person dropped/typed on the start screen; sent once the session is up. */
type Initial = { text?: string; files?: File[] };
type Session = { client: DropClient; code: string; mode: Mode | null; secret: Uint8Array<ArrayBuffer>; n: number; initial?: Initial };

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
 * The start screen is the composer itself: drop, paste or type and the drop starts with
 * the chosen options (1 hour, Link by default; "Customize" to change). Join by link, QR,
 * code or code + passcode. The key lives in this tab (sessionStorage), so a reload rejoins.
 */
export function Drop() {
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [askPasscode, setAskPasscode] = useState<string | null>(null);
  const started = useRef(false);
  // Never logs keys, passcodes or contents: codes, modes, sizes and outcomes only.
  const [lines, log] = useLog();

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
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function fail(err: unknown) {
    log(`failed: ${err instanceof DropError ? err.code : (err as Error)?.message ?? String(err)}`);
    setBusy(null);
    setError(err instanceof DropError ? err.message : "Something went wrong. Try again.");
  }

  async function enter(code: string, secret: Uint8Array<ArrayBuffer>, mode: Mode | null): Promise<void> {
    setBusy("Opening the drop…");
    setError(null);
    log(`joining ${code}${mode ? ` (${mode})` : ""}`);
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
        log(`${code} isn't open; asking for its passcode`);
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
      log(`passcode attempt failed: ${err instanceof DropError ? err.code : "error"}`);
      setBusy(null);
      setError(err instanceof DropError && err.code === "auth" ? "That passcode doesn't open this drop." : err instanceof DropError ? err.message : "Couldn't open it.");
    }
  }

  async function create(ttlSeconds: number, mode: Mode, passcode: string, initial?: Initial) {
    setBusy("Starting a drop…");
    setError(null);
    for (let attempt = 0; attempt < 4; attempt++) {
      const code = generateCode();
      try {
        const secret = mode === "link" ? randomSecret() : await secretFromPasscode(code, mode === "open" ? "" : passcode);
        const { client } = await DropClient.create("d", code, secret, { ttlSeconds }, readName() || deviceName());
        log(`created ${code}: ${ttlSeconds / 60} min, ${mode}${initial?.files ? `, starting with ${initial.files.length} file(s)` : initial?.text ? ", starting with a note" : ""}`);
        writeSession(secretKey("d", code), toBase64Url(secret));
        writeSession(modeKey(code), mode);
        history.pushState(null, "", `/drop?c=${code}`);
        setBusy(null);
        setSession({ client, code, mode, secret, n: ++sessionCounter, initial });
        return;
      } catch (err) {
        if (err instanceof DropError && err.code === "code-in-use") {
          log(`code ${code} taken, trying another`);
          continue;
        }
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

  if (session) return <DropSession key={session.n} session={session} onLeave={leave} lines={lines} log={log} />;

  return (
    <Shell>
      {askPasscode ? (
        <PasscodeCard
          code={askPasscode}
          busy={!!busy}
          error={error}
          onSubmit={(p) => void withPasscode(askPasscode, p)}
          onBack={() => {
            setAskPasscode(null);
            setError(null);
            history.replaceState(null, "", "/drop");
          }}
        />
      ) : (
        <StartScreen busy={busy} error={error} onStart={(ttl, mode, pass, initial) => void create(ttl, mode, pass, initial)} onJoin={(c) => void tryOpen(c)} />
      )}
      {error && <Details lines={lines} />}
    </Shell>
  );
}

function StartScreen({
  busy,
  error,
  onStart,
  onJoin,
}: {
  busy: string | null;
  error: string | null;
  onStart: (ttl: number, mode: Mode, passcode: string, initial?: Initial) => void;
  onJoin: (code: string) => void;
}) {
  const [ttl, setTtl] = useState(3600);
  const [mode, setMode] = useState<Mode>("link");
  const [passcode, setPasscode] = useState("");
  const [custom, setCustom] = useState(false);
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const needsPasscode = mode === "passcode" && passcode.length < 4;
  const start = (initial?: Initial) => {
    if (needsPasscode) {
      setCustom(true);
      return;
    }
    onStart(ttl, mode, passcode, initial);
  };
  const startRef = useRef(start);
  useEffect(() => {
    startRef.current = start;
  });

  // Drop a file anywhere on the page to start a drop with it.
  useEffect(() => catchWindowDrops(setDragging, depth, (files) => startRef.current({ files })), []);

  const lifetime = LIFETIMES.find((l) => l.seconds === ttl)!.label;
  const chosen = MODES.find((m) => m.id === mode)!;

  return (
    <div className="ds">
      <section className="ds-hero">
        <h1>Drop</h1>
        <p className="lede">Move text, links and files between your devices. Encrypted, and gone when time's up.</p>
      </section>

      <section className={`ds-target ${dragging ? "is-dragging" : ""} ${busy ? "is-busy" : ""}`}>
        <DropComposer
          variant="hero"
          placeholder="Type or paste a note or link, or drop files anywhere…"
          sendLabel="Start drop"
          disabled={!!busy}
          autoFocus={window.matchMedia?.("(pointer: fine)").matches}
          onText={(text) => start({ text })}
          onFiles={(files) => start({ files })}
        />
        <div className="ds-options">
          <button type="button" className={`ds-custom ${custom ? "is-open" : ""}`} onClick={() => setCustom((c) => !c)} aria-expanded={custom}>
            <Icon name="clock" size={14} /> {lifetime}
            <span className="ds-dot" aria-hidden />
            <Icon name={chosen.icon} size={14} /> {chosen.label}
            <span className="ds-custom-label">Customize</span>
          </button>
          <button type="button" className="ds-empty-start" onClick={() => start()} disabled={!!busy}>
            or start an empty drop
          </button>
        </div>
        {custom && (
          <div className="ds-panel">
            <div className="ds-field">
              <span className="ds-label">Lasts</span>
              <div className="segmented" role="radiogroup" aria-label="How long the drop lasts">
                {LIFETIMES.map((l) => (
                  <button key={l.seconds} type="button" role="radio" aria-checked={ttl === l.seconds} className={ttl === l.seconds ? "active" : ""} onClick={() => setTtl(l.seconds)}>
                    {l.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="ds-field">
              <span className="ds-label">Who can open it</span>
              <div className="segmented" role="radiogroup" aria-label="Protection">
                {MODES.map((m) => (
                  <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} className={mode === m.id ? "active" : ""} onClick={() => setMode(m.id)}>
                    <Icon name={m.icon} size={14} /> {m.label}
                  </button>
                ))}
              </div>
              <p className={`ds-note ${mode === "open" ? "is-weak" : ""}`}>{chosen.body}</p>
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
            </div>
          </div>
        )}
        {busy && (
          <div className="ds-busy" role="status">
            <span className="spinner small" /> {busy}
          </div>
        )}
        {error && (
          <p className="ds-error" role="alert">
            <Icon name="info" size={15} /> {error}
          </p>
        )}
        {dragging && <DragOverlay />}
      </section>

      <div className="ds-join">
        <span className="ds-join-label">Have a code?</span>
        <CodeEntry action="Join" autoFocus={false} onSubmit={onJoin} />
      </div>

      <p className="ds-points">
        <span>
          <Icon name="lock" size={13} /> Encrypted in your browser
        </span>
        <span>
          <Icon name="clock" size={13} /> Deleted when time's up
        </span>
        <span>
          <Icon name="qr" size={13} /> Any device, no app · files up to 25 MB
        </span>
      </p>
    </div>
  );
}

function PasscodeCard({
  code,
  busy,
  error,
  onSubmit,
  onBack,
}: {
  code: string;
  busy: boolean;
  error: string | null;
  onSubmit: (passcode: string) => void;
  onBack: () => void;
}) {
  const [passcode, setPasscode] = useState("");
  return (
    <section className="ds-passcode">
      <div className="ds-lock" aria-hidden>
        <Icon name="lock" size={26} />
      </div>
      <h2>This drop is locked</h2>
      <p className="muted">
        Drop <span className="code-inline">{code}</span> needs its passcode. Ask whoever started it.
      </p>
      <form
        className="ds-passcode-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (passcode) onSubmit(passcode);
        }}
      >
        <input className="input" type="password" value={passcode} onChange={(e) => setPasscode(e.target.value)} placeholder="Passcode" autoFocus aria-label="Passcode" />
        <button className="btn btn-primary" type="submit" disabled={!passcode || busy}>
          {busy ? <span className="spinner small" /> : <>Unlock <Icon name="arrow" size={16} /></>}
        </button>
      </form>
      {error && (
        <p className="ds-error" role="alert">
          <Icon name="info" size={15} /> {error}
        </p>
      )}
      <button className="btn btn-ghost small" onClick={onBack}>
        <Icon name="back" size={14} /> Different code
      </button>
    </section>
  );
}

function DropSession({ session, onLeave, lines, log }: { session: Session; onLeave: () => void; lines: string[]; log: (line: string) => void }) {
  const drop = useDrop(session.client, log);
  const [sheet, setSheet] = useState(false);
  const sentInitial = useRef(false);
  const { code, mode } = session;
  const link = `${location.origin}/drop?c=${code}${mode === "link" ? `#k=${toBase64Url(session.secret)}` : ""}`;

  // Whatever started the drop goes in as soon as the session is up.
  useEffect(() => {
    if (sentInitial.current || drop.status !== "open" || !session.initial) return;
    sentInitial.current = true;
    if (session.initial.text) void drop.sendText(session.initial.text);
    if (session.initial.files?.length) drop.sendFiles(session.initial.files);
  }, [drop, drop.status, session.initial]);

  return (
    <Shell status={drop.ended ? "Ended" : drop.status === "open" ? "Connected" : "Connecting"} tone={drop.ended ? "idle" : drop.status === "open" ? "ok" : "wait"}>
      <div className="drop-layout">
        <button className="pair-bar" onClick={() => setSheet(true)}>
          <span className="pair-bar-icon">
            <Icon name="qr" size={18} />
          </span>
          <span className="pair-bar-text">
            <strong>Add a device</strong>
            <span>
              Code <span className="code-inline">{code}</span>
            </span>
          </span>
          {drop.people.length > 1 && <PeopleChip people={drop.people} count={drop.devices} />}
          <BarTimer drop={drop} />
        </button>
        <div className="drop-main">
          <DropPanel drop={drop} variant="page" />
        </div>
        <aside className={`drop-side ${sheet ? "is-open" : ""}`}>
          <div className="sheet-backdrop" onClick={() => setSheet(false)} />
          <PairCard drop={drop} code={code} link={link} mode={mode} client={session.client} onLeave={onLeave} onClose={() => setSheet(false)} />
        </aside>
      </div>
      <Details
        lines={lines}
        stats={[
          { label: "Drop", value: `${code} · ${mode ?? "joined by link"} · ${drop.status}` },
          { label: "Items", value: `${drop.items.length} · ${(drop.info?.bytes ?? 0) / 1048576 < 0.1 ? "<0.1" : ((drop.info?.bytes ?? 0) / 1048576).toFixed(1)} MB` },
          { label: "Here", value: String(drop.devices) },
        ]}
      />
    </Shell>
  );
}

function BarTimer({ drop }: { drop: DropView }) {
  const now = useNow(!!drop.info && !drop.ended);
  if (!drop.info || drop.ended) return null;
  return <span className="pair-bar-time">{formatLeft(drop.info.expiresAt - now).replace(" left", "")}</span>;
}

function PairCard({
  drop,
  code,
  link,
  mode,
  client,
  onLeave,
  onClose,
}: {
  drop: DropView;
  code: string;
  link: string;
  mode: Mode | null;
  client: DropClient;
  onLeave: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(readName);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const now = useNow(!!drop.info && !drop.ended);
  const info = drop.info;
  const total = info ? info.expiresAt - info.createdAt : 1;
  const left = info ? info.expiresAt - now : 0;
  const owner = !!info?.owner;

  useEffect(() => {
    if (!confirmEnd) return;
    const t = window.setTimeout(() => setConfirmEnd(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmEnd]);

  return (
    <section className="pair" aria-label="Add a device">
      <button className="pair-close icon-btn" onClick={onClose} aria-label="Close">
        <Icon name="close" size={18} />
      </button>
      <div className="pair-qr">
        <TimerRing fraction={drop.ended ? 0 : left / total} size={212} urgent={left < total * 0.1}>
          <QrCode text={link} size={132} label="QR code to join this drop" />
        </TimerRing>
      </div>
      <p className="pair-time">
        {drop.ended ? (
          "Ended"
        ) : info ? (
          <>
            <strong>{formatLeft(left)}</strong>
            <span> · ends {new Date(info.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          </>
        ) : (
          "Connecting…"
        )}
      </p>
      <p className="pair-hint">Scan with a phone camera, or open the link on another device.</p>
      <div className="pair-code" aria-label={`Code ${code.split("").join(" ")}`}>
        {code.split("").map((c, i) => (
          <span key={i}>{c}</span>
        ))}
      </div>
      <div className="pair-actions">
        <CopyButton text={link} label="Copy link" />
        <CopyButton text={code} label="Copy code" />
      </div>
      <HereNow people={drop.people} />
      <p className={`pair-mode ${mode === "open" ? "is-weak" : ""}`}>
        <Icon name={mode === "open" ? "unlock" : mode === "passcode" ? "lock" : "link"} size={14} />
        {mode === "passcode"
          ? "Passcode drop: others need the code and the passcode."
          : mode === "open"
            ? "Open drop: anyone with the code can read it."
            : mode === "link"
              ? "The link carries the key. Share it only with your devices or people you trust."
              : "Share the link you joined with."}
      </p>
      <label className="pair-name">
        <span>Show my items as</span>
        <input
          className="input"
          value={name}
          maxLength={40}
          placeholder={deviceName()}
          onChange={(e) => {
            setName(e.target.value);
            saveName(e.target.value);
            client.setName(e.target.value.trim() || deviceName());
          }}
        />
      </label>
      <div className="pair-foot">
        <button className="btn btn-ghost small" onClick={onLeave}>
          <Icon name="logout" size={14} /> Leave
        </button>
        {owner && !drop.ended && (
          <button className={`btn small ${confirmEnd ? "btn-danger" : "btn-ghost danger"}`} onClick={() => (confirmEnd ? void drop.end() : setConfirmEnd(true))}>
            <Icon name="trash" size={14} /> {confirmEnd ? "Delete everything now?" : "End drop"}
          </button>
        )}
      </div>
    </section>
  );
}
