import { useEffect, useState } from "react";
import type { DropClient } from "../lib/drop/client";
import { useDrop } from "../lib/drop/useDrop";
import { DropPanel } from "./DropPanel";
import { Icon } from "./Icon";

/**
 * A screen share's chat: a Drop session (scope "s", same code as the room) that the
 * sharer starts and owns, and every admitted viewer joins. Mount with key per client so a
 * new session starts clean.
 */
export function StreamChat({
  client,
  who,
  live = true,
  log,
  onEnded,
  onCount,
  onEnd,
}: {
  client: DropClient;
  who: "sharer" | "viewer";
  /** Ends with the stream (otherwise it runs until its timer). */
  live?: boolean;
  log?: (line: string) => void;
  onEnded?: () => void;
  /** Items in the chat, for an unread badge while it's hidden. */
  onCount?: (n: number) => void;
  /** Sharer only: end the chat now (deletes it for everyone). */
  onEnd?: () => void;
}) {
  const drop = useDrop(client, log);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (drop.ended) onEnded?.();
  }, [drop.ended, onEnded]);
  useEffect(() => {
    onCount?.(drop.items.length);
  }, [drop.items.length, onCount]);
  useEffect(() => {
    if (!confirm) return;
    const t = window.setTimeout(() => setConfirm(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirm]);

  const ending = onEnd && !drop.ended && (
    <button className={`dp-chip dp-chip-btn ${confirm ? "live" : ""}`} onClick={() => (confirm ? onEnd() : setConfirm(true))} title="Delete the chat for everyone">
      <Icon name="close" size={12} /> {confirm ? "Delete chat?" : "End chat"}
    </button>
  );

  return (
    <DropPanel
      drop={drop}
      variant="chat"
      title="Chat"
      subtitle={live ? "Encrypted · ends with the stream" : "Encrypted · runs until its timer"}
      actions={ending}
      emptyHint={
        who === "sharer"
          ? "Messages, links and files for everyone watching."
          : "Messages, links and files for the sharer and everyone watching."
      }
    />
  );
}

export type ChatLifetime = "live" | 600 | 3600 | 86_400;

const CHAT_LIFETIMES: { value: ChatLifetime; label: string }[] = [
  { value: "live", label: "Until the stream ends" },
  { value: 600, label: "10 min" },
  { value: 3600, label: "1 hour" },
  { value: 86_400, label: "24 hours" },
];

/** The sharer's "Start chat": off until asked for. Lasts as long as the stream unless customized. */
export function ChatStarter({ onStart, busy }: { onStart: (lifetime: ChatLifetime) => void; busy?: boolean }) {
  const [lifetime, setLifetime] = useState<ChatLifetime>("live");
  const [custom, setCustom] = useState(false);
  const label = CHAT_LIFETIMES.find((l) => l.value === lifetime)!.label;
  return (
    <section className="chat-start">
      <span className="chat-start-icon">
        <Icon name="chat" size={20} />
      </span>
      <span className="chat-start-text">
        <strong>Chat with viewers</strong>
        <span>Messages, links and files, encrypted. Only people you let in can join.</span>
      </span>
      <span className="chat-start-actions">
        <button type="button" className={`ds-custom ${custom ? "is-open" : ""}`} onClick={() => setCustom((c) => !c)} aria-expanded={custom}>
          <Icon name="clock" size={14} /> {label}
          <span className="ds-custom-label">Customize</span>
        </button>
        <button className="btn btn-primary" onClick={() => onStart(lifetime)} disabled={busy}>
          {busy ? <span className="spinner small" /> : <Icon name="chat" size={16} />} Start chat
        </button>
      </span>
      {custom && (
        <div className="ds-panel">
          <div className="ds-field">
            <span className="ds-label">Chat lasts</span>
            <div className="segmented" role="radiogroup" aria-label="How long the chat lasts">
              {CHAT_LIFETIMES.map((l) => (
                <button key={l.value} type="button" role="radio" aria-checked={lifetime === l.value} className={lifetime === l.value ? "active" : ""} onClick={() => setLifetime(l.value)}>
                  {l.label}
                </button>
              ))}
            </div>
            <p className="ds-note">
              {lifetime === "live"
                ? "Deleted for everyone when you stop sharing."
                : "Keeps going after the stream ends, so viewers can still grab files. Deleted when the timer runs out."}
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
