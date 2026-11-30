import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { DropItem } from "../lib/drop/client";
import { formatBytes, type DropView } from "../lib/drop/useDrop";
import { MAX_SESSION_BYTES } from "../lib/drop/limits";
import { catchWindowDrops } from "../lib/drop/dragdrop";
import { FileItem, Lightbox, PendingTextItem, TextItem, UploadItem } from "./DropItems";
import { DropShelf } from "./DropShelf";
import { DropComposer } from "./DropComposer";
import { Icon } from "./Icon";
import { PeopleChip } from "./People";
import "./drop.css";

/**
 * One Drop session: header, items, composer, drag-and-drop. "page" (/drop) lays items
 * out as a shelf of cards, newest first; "chat" (beside a stream) as chat bubbles, oldest
 * first. On the page, a file dropped anywhere on the window lands here.
 */
export function DropPanel({
  drop,
  variant,
  title,
  subtitle,
  emptyHint,
  actions,
}: {
  drop: DropView;
  variant: "page" | "chat";
  title?: string;
  subtitle?: string;
  emptyHint?: string;
  /** Extra header controls (e.g. the sharer's "End chat"). */
  actions?: ReactNode;
}) {
  const { info, items, uploads, pendingTexts, urls, downloads, ended, status, notice, mine, devices, people } = drop;
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<DropItem | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const dragDepth = useRef(0);
  const canRemove = !!info?.owner;
  const closed = !!ended || status === "auth-failed" || status === "rate-limited" || status === "full";
  const count = items.length + uploads.length + pendingTexts.length;
  const chat = variant === "chat";

  // Chat follows new messages (and images that finish loading) while the reader is at
  // the bottom. The shelf puts new things on top, so it just stays put.
  useLayoutEffect(() => {
    if (!chat) return;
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
  }, [count, chat]);

  // Page: a file dropped anywhere goes to the drop instead of the browser opening it.
  useEffect(() => {
    if (chat || closed) return;
    return catchWindowDrops(setDragging, dragDepth, drop.sendFiles);
  }, [chat, closed, drop.sendFiles]);

  // Chat: only drops on the panel itself count (not on the video next to it).
  const panelDrag =
    chat && !closed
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

  const used = info ? Math.min(1, info.bytes / MAX_SESSION_BYTES) : 0;

  return (
    <section className={`drop-panel drop-panel--${variant} ${dragging ? "is-dragging" : ""} ${closed ? "is-closed" : ""}`} {...panelDrag}>
      <header className="dp-head">
        <div className="dp-title">
          <span className="dp-mark">
            <Icon name={chat ? "chat" : "drop"} size={18} />
            <span className={`dp-conn ${closed ? "closed" : status}`} title={statusText(status)} />
          </span>
          <span className="dp-title-text">
            <strong>{title ?? "Drop"}</strong>
            <span>
              <Icon name="lock" size={11} /> {subtitle ?? "End-to-end encrypted"}
            </span>
          </span>
        </div>
        <div className="dp-facts">
          {info && !closed && (
            <>
              {info.live && (
                <span className="dp-chip live">
                  <span className="dot" aria-hidden /> Live
                </span>
              )}
              <PeopleChip people={people} count={devices} />
              <span className="dp-chip dp-usage" title={`${formatBytes(info.bytes)} of ${formatBytes(MAX_SESSION_BYTES)} used`}>
                <span className="dp-usage-bar" aria-hidden>
                  <span style={{ transform: `scaleX(${used})` }} />
                </span>
                {formatBytes(info.bytes)}
              </span>
            </>
          )}
          {actions}
        </div>
      </header>

      {status === "reconnecting" && !closed && (
        <div className="dp-banner">
          <span className="spinner small" /> Reconnecting…
        </div>
      )}
      {notice && (
        <div className="dp-banner warn" role="alert">
          <span>{notice}</span>
          <button className="icon-btn" onClick={drop.dismissNotice} aria-label="Dismiss">
            <Icon name="close" size={14} />
          </button>
        </div>
      )}

      <div
        className="dp-scroll"
        ref={listRef}
        role="log"
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        <div className="dp-content">
          {count === 0 && !closed && <Empty chat={chat} hint={emptyHint} />}
          {chat ? (
            <div className="chat-list">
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
          ) : (
            <DropShelf drop={drop} onOpenImage={setViewing} />
          )}
        </div>
      </div>

      {closed ? (
        <div className="dp-closed">
          <Icon name={ended ? "clock" : "lock"} size={18} />
          <span>{closedText(ended, status, variant)}</span>
        </div>
      ) : (
        <div className="dp-dock">
          <DropComposer
            onText={(t) => {
              stickRef.current = true;
              void drop.sendText(t);
            }}
            onFiles={(f) => {
              stickRef.current = true;
              drop.sendFiles(f);
            }}
            placeholder={chat ? "Message everyone…" : "Add a note or paste a link…"}
          />
        </div>
      )}

      {dragging && <DragOverlay />}

      {viewing?.file && urls[viewing.id] && (
        <Lightbox url={urls[viewing.id]} name={viewing.file.name} onSave={() => void drop.save(viewing)} onClose={() => setViewing(null)} />
      )}
    </section>
  );
}

function Empty({ chat, hint }: { chat: boolean; hint?: string }) {
  return (
    <div className={`dp-empty ${chat ? "is-chat" : ""}`}>
      <div className="dp-empty-art" aria-hidden>
        <span />
        <span />
        <span />
        <Icon name={chat ? "chat" : "upload"} size={26} />
      </div>
      <strong>{chat ? "Say hi" : "Nothing here yet"}</strong>
      <p>{hint ?? "Drag files in, paste a screenshot, or type below. Up to 25 MB a file."}</p>
      {!chat && (
        <div className="dp-keys" aria-hidden>
          <kbd>{/Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘" : "Ctrl"}</kbd>
          <kbd>V</kbd>
          <span>paste anything</span>
        </div>
      )}
    </div>
  );
}

export function DragOverlay() {
  return (
    <div className="drop-overlay" aria-hidden>
      <div className="drop-overlay-card">
        <span className="drop-overlay-icon">
          <Icon name="upload" size={30} />
        </span>
        <strong>Drop to send</strong>
        <span>
          <Icon name="lock" size={12} /> Encrypted before it leaves this device
        </span>
      </div>
    </div>
  );
}

function statusText(status: DropView["status"]): string {
  if (status === "open") return "Connected";
  if (status === "connecting") return "Connecting";
  if (status === "reconnecting") return "Reconnecting";
  return "Not connected";
}

function closedText(ended: DropView["ended"], status: DropView["status"], variant: "page" | "chat"): string {
  if (ended && variant === "chat") return "The chat has ended. Everything in it was deleted.";
  if (ended === "closed") return "This drop was ended. Everything in it was deleted.";
  if (ended === "expired") return "This drop has expired. Everything in it was deleted.";
  if (status === "rate-limited") return "Too many wrong attempts. Try again in a few minutes.";
  if (status === "full") return "Already 10 devices connected.";
  return "Wrong key or passcode.";
}
