import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { DropItem } from "../lib/drop/client";
import { formatBytes, type DropView } from "../lib/drop/useDrop";
import { MAX_SESSION_BYTES, MAX_TEXT_BYTES } from "../lib/drop/limits";
import { FileItem, Lightbox, PendingTextItem, TextItem, UploadItem } from "./DropItems";
import { formatLeft, useNow } from "../lib/drop/time";
import { Icon } from "./Icon";
import "./drop.css";

// Plaintext that still fits in MAX_TEXT_BYTES once wrapped in JSON, encrypted and tagged.
const MAX_TEXT_INPUT = MAX_TEXT_BYTES - 512;
const enc = new TextEncoder();

/**
 * One Drop session's items plus a composer. Used full-page on /drop ("page") and as the
 * stream chat beside a share ("chat"). Files can be picked, pasted or dragged in; on the
 * page variant, a file dropped anywhere on the window lands here.
 */
export function DropPanel({
  drop,
  variant,
  title,
  emptyHint,
}: {
  drop: DropView;
  variant: "page" | "chat";
  title?: string;
  emptyHint?: string;
}) {
  const { info, items, uploads, pendingTexts, urls, downloads, ended, status, notice, mine } = drop;
  const [text, setText] = useState("");
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<DropItem | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);
  const dragDepth = useRef(0);
  const now = useNow(!!info && !info.live && !ended);
  const canRemove = !!info?.owner;
  const closed = !!ended || status === "auth-failed" || status === "rate-limited" || status === "full";
  const tooLong = enc.encode(text).length > MAX_TEXT_INPUT;
  const count = items.length + uploads.length + pendingTexts.length;

  // Follow new items (and images that finish loading) while the reader is at the bottom;
  // leave them be if they scrolled up.
  useLayoutEffect(() => {
    const list = listRef.current;
    const content = list?.firstElementChild;
    if (!list || !content) return;
    const follow = () => {
      if (stickRef.current) list.scrollTop = list.scrollHeight;
    };
    follow();
    const ro = new ResizeObserver(follow);
    ro.observe(content);
    return () => ro.disconnect();
  }, [count]);

  // Grow the text box with its content, up to a few lines.
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  // Page variant: a file dropped anywhere goes to the drop instead of the browser opening it.
  useEffect(() => {
    if (variant !== "page" || closed) return;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current++;
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const dropped = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      drop.sendFiles(Array.from(e.dataTransfer!.files));
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", dropped);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", dropped);
    };
  }, [variant, closed, drop]);

  // Chat variant: only drops on the panel itself count (not on the video next to it).
  const panelDrag =
    variant === "chat" && !closed
      ? {
          onDragEnter: (e: React.DragEvent) => {
            if (!e.dataTransfer.types.includes("Files")) return;
            dragDepth.current++;
            setDragging(true);
          },
          onDragLeave: () => {
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) setDragging(false);
          },
          onDragOver: (e: React.DragEvent) => {
            if (e.dataTransfer.types.includes("Files")) e.preventDefault();
          },
          onDrop: (e: React.DragEvent) => {
            e.preventDefault();
            dragDepth.current = 0;
            setDragging(false);
            drop.sendFiles(Array.from(e.dataTransfer.files));
          },
        }
      : {};

  function submit(e?: FormEvent) {
    e?.preventDefault();
    const value = text.trim();
    if (!value || tooLong || closed) return;
    void drop.sendText(value);
    setText("");
    stickRef.current = true;
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends on keyboards; on touch screens Enter is a new line and the button sends.
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    e.preventDefault();
    submit();
  }

  const left = info && !info.live ? info.expiresAt - now : 0;

  return (
    <section className={`drop-panel drop-panel--${variant} ${dragging ? "is-dragging" : ""} ${closed ? "is-closed" : ""}`} {...panelDrag}>
      <header className="drop-head">
        <div className="drop-title">
          <Icon name={variant === "chat" ? "chat" : "drop"} size={18} />
          <span>{title ?? "Drop"}</span>
          <span className={`drop-conn ${status}`} title={statusText(status)} aria-label={statusText(status)} />
        </div>
        {info && !closed && (
          <div className="drop-facts">
            {info.live ? (
              <span className="drop-chip live">
                <span className="dot" aria-hidden /> Live
              </span>
            ) : (
              <span className={`drop-chip ${left < 120_000 ? "soon" : ""}`}>
                <Icon name="clock" size={14} /> {formatLeft(left)}
              </span>
            )}
            <span className="drop-chip usage" title={`${formatBytes(info.bytes)} of ${formatBytes(MAX_SESSION_BYTES)} used`}>
              <span className="drop-usage" aria-hidden>
                <span style={{ transform: `scaleX(${Math.min(1, info.bytes / MAX_SESSION_BYTES)})` }} />
              </span>
              {formatBytes(info.bytes)}
            </span>
          </div>
        )}
      </header>

      {status === "reconnecting" && !closed && <div className="drop-banner">Reconnecting…</div>}
      {notice && (
        <div className="drop-banner warn" role="alert">
          <span>{notice}</span>
          <button className="icon-btn small" onClick={drop.dismissNotice} aria-label="Dismiss">
            <Icon name="close" size={14} />
          </button>
        </div>
      )}

      <div
        className="drop-list"
        ref={listRef}
        role="log"
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        <div className="drop-items">
        {count === 0 && !closed && (
          <button className="drop-empty" onClick={() => fileRef.current?.click()} type="button">
            <span className="drop-empty-icon">
              <Icon name="upload" size={26} />
            </span>
            <span className="drop-empty-title">{variant === "chat" ? "No messages yet" : "Nothing here yet"}</span>
            <span className="drop-empty-body">{emptyHint ?? "Type a message, paste, or drop files here. Up to 25 MB each."}</span>
          </button>
        )}
        {items.map((item) =>
          item.kind === "text" && !item.broken ? (
            <TextItem key={item.id} item={item} mine={!!mine[item.id]} canRemove={canRemove} onRemove={() => void drop.remove(item.id)} />
          ) : (
            <FileItem
              key={item.id}
              item={item}
              mine={!!mine[item.id]}
              url={urls[item.id]}
              transfer={downloads[item.id]}
              canRemove={canRemove}
              onSave={() => void drop.save(item)}
              onFetch={() => void drop.fetchFile(item)}
              onOpenImage={() => setViewing(item)}
              onRemove={() => void drop.remove(item.id)}
            />
          ),
        )}
        {pendingTexts.map((p) => (
          <PendingTextItem key={p.id} pending={p} onDismiss={() => drop.dismissText(p.id)} />
        ))}
        {uploads.map((u) => (
          <UploadItem key={u.id} upload={u} onCancel={() => drop.cancelUpload(u.id)} onDismiss={() => drop.dismissUpload(u.id)} />
        ))}
        </div>
      </div>

      {closed ? (
        <div className="drop-closed">
          <Icon name={ended ? "clock" : "lock"} size={18} />
          <span>{closedText(ended, status, variant)}</span>
        </div>
      ) : (
        <form className="drop-composer" onSubmit={submit}>
          <button type="button" className="drop-attach" onClick={() => fileRef.current?.click()} aria-label="Attach files" title="Attach files">
            <Icon name="clip" size={20} />
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              drop.sendFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <textarea
            ref={textRef}
            className="drop-input"
            rows={1}
            value={text}
            placeholder={variant === "chat" ? "Message everyone…" : "Type, paste a link, or paste an image…"}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (!files.length) return;
              e.preventDefault();
              drop.sendFiles(files.map((f, i) => (f.name && f.name !== "image.png" ? f : renamePasted(f, i))));
            }}
            enterKeyHint="send"
            aria-label="Message"
          />
          <button type="submit" className="drop-send" disabled={!text.trim() || tooLong} aria-label="Send" title="Send">
            <Icon name="send" size={18} />
          </button>
          {tooLong && <p className="drop-too-long">Too long for one message. Send it as a file instead.</p>}
        </form>
      )}

      {dragging && (
        <div className="drop-overlay" aria-hidden>
          <div className="drop-overlay-card">
            <Icon name="upload" size={34} />
            <strong>Drop to send</strong>
            <span>Encrypted before it leaves this device · up to 25 MB each</span>
          </div>
        </div>
      )}

      {viewing?.file && urls[viewing.id] && (
        <Lightbox url={urls[viewing.id]} name={viewing.file.name} onSave={() => void drop.save(viewing)} onClose={() => setViewing(null)} />
      )}
    </section>
  );
}

// Pasted screenshots arrive as "image.png"; give them a findable name.
function renamePasted(file: File, i: number): File {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
  const ext = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
  return new File([file], `pasted-${stamp}${i ? `-${i}` : ""}.${ext}`, { type: file.type });
}

function statusText(status: DropView["status"]): string {
  switch (status) {
    case "open":
      return "Connected";
    case "connecting":
      return "Connecting";
    case "reconnecting":
      return "Reconnecting";
    default:
      return "Not connected";
  }
}

function closedText(ended: DropView["ended"], status: DropView["status"], variant: "page" | "chat"): string {
  if (ended === "closed") return variant === "chat" ? "The share ended, so the chat did too. Everything in it was deleted." : "This drop was ended. Everything in it was deleted.";
  if (ended === "expired") return "This drop has expired. Everything in it was deleted.";
  if (status === "rate-limited") return "Too many wrong attempts. Try again in a few minutes.";
  if (status === "full") return "This drop already has 10 devices connected.";
  return "Wrong key or passcode.";
}
