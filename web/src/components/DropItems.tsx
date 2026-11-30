import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { DropItem } from "../lib/drop/client";
import { formatBytes, isImage, isMedia, type PendingText, type Transfer, type Upload } from "../lib/drop/useDrop";
import { PREVIEW_MAX_BYTES } from "../lib/drop/limits";
import { CopyButton } from "./CopyButton";
import { Icon, type IconName } from "./Icon";

// The pieces of a Drop list: text bubbles, file cards (with image/video/audio previews),
// in-flight uploads, and a full-screen image viewer.

const URL_RE = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]}])/gi;

/** Plain text with http(s) links made clickable. Everything else stays text (React escapes it). */
export function Linkified({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const at = m.index ?? 0;
    if (at > last) parts.push(text.slice(last, at));
    parts.push(
      <a key={at} href={m[0]} target="_blank" rel="noopener noreferrer">
        {m[0]}
      </a>,
    );
    last = at + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

function timeOf(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function fileIcon(type: string, name: string): IconName {
  if (isImage(type)) return "image";
  if (type.startsWith("video/")) return "film";
  if (type.startsWith("audio/")) return "music";
  if (/zip|rar|7z|tar|gzip|compressed/.test(type) || /\.(zip|rar|7z|tar|gz)$/i.test(name)) return "archive";
  if (/pdf|text|document|sheet|presentation|msword|rtf/.test(type)) return "doc";
  return "file";
}

function extOf(name: string, type: string): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0 && name.length - dot <= 6) return name.slice(dot + 1).toUpperCase();
  return type.split("/")[1]?.toUpperCase().slice(0, 8) ?? "FILE";
}

function Meta({ from, created, mine, pending }: { from: string; created?: number; mine: boolean; pending?: boolean }) {
  return (
    <div className="drop-meta">
      <span className="drop-from">{mine ? "You" : from || "Someone"}</span>
      <span>{pending ? "sending…" : created ? timeOf(created) : ""}</span>
    </div>
  );
}

export function TextItem({ item, mine, canRemove, onRemove }: { item: DropItem; mine: boolean; canRemove: boolean; onRemove: () => void }) {
  const text = item.text ?? "";
  const onlyLink = /^https?:\/\/\S+$/i.test(text.trim());
  return (
    <div className={`drop-row ${mine ? "mine" : ""}`}>
      <Meta from={item.from} created={item.created} mine={mine} />
      <div className={`drop-bubble ${onlyLink ? "is-link" : ""}`}>
        {onlyLink && <Icon name="link" size={15} />}
        <span className="drop-text">
          <Linkified text={text} />
        </span>
        <div className="drop-tools">
          <CopyButton text={text} label="Copy" />
          {canRemove && (
            <button className="btn btn-ghost icon-only" onClick={onRemove} aria-label="Remove for everyone" title="Remove for everyone">
              <Icon name="trash" size={15} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function PendingTextItem({ pending, onDismiss }: { pending: PendingText; onDismiss: () => void }) {
  return (
    <div className="drop-row mine">
      <Meta from="" mine pending={!pending.error} />
      <div className={`drop-bubble ${pending.error ? "is-error" : "is-pending"}`}>
        <span className="drop-text">{pending.text}</span>
        {pending.error && (
          <div className="drop-item-error">
            {pending.error}
            <button className="btn btn-ghost small" onClick={onDismiss}>
              Dismiss
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function FileItem({
  item,
  mine,
  url,
  transfer,
  canRemove,
  onSave,
  onFetch,
  onOpenImage,
  onRemove,
}: {
  item: DropItem;
  mine: boolean;
  url?: string;
  transfer?: Transfer;
  canRemove: boolean;
  onSave: () => void;
  onFetch: () => void;
  onOpenImage: () => void;
  onRemove: () => void;
}) {
  if (item.broken || !item.file) {
    return (
      <div className={`drop-row ${mine ? "mine" : ""}`}>
        <Meta from={item.from} created={item.created} mine={mine} />
        <div className="drop-file is-broken">
          <Icon name="lock" size={18} /> Can't open this item: wrong key or passcode.
        </div>
      </div>
    );
  }
  const { name, type, size } = item.file;
  const image = isImage(type);
  const media = isMedia(type);
  const busy = !!transfer && !transfer.error;
  const pct = transfer && transfer.total ? Math.round((transfer.done / transfer.total) * 100) : 0;
  return (
    <div className={`drop-row ${mine ? "mine" : ""}`}>
      <Meta from={item.from} created={item.created} mine={mine} />
      <div className="drop-file">
        {image && (url || (size <= PREVIEW_MAX_BYTES && !transfer?.error)) && (
          <button className="drop-thumb" onClick={url ? onOpenImage : undefined} aria-label={`Open ${name}`} disabled={!url}>
            {url ? <img src={url} alt={name} loading="lazy" decoding="async" /> : <span className="drop-thumb-loading" />}
          </button>
        )}
        {media && url && (type.startsWith("video/") ? <video className="drop-media" src={url} controls playsInline preload="metadata" /> : <audio className="drop-media audio" src={url} controls preload="metadata" />)}
        <div className="drop-file-row">
          <span className={`drop-file-icon kind-${fileIcon(type, name)}`}>
            <Icon name={fileIcon(type, name)} size={20} />
          </span>
          <div className="drop-file-text">
            <span className="drop-file-name" title={name}>
              {name}
            </span>
            <span className="drop-file-sub">
              {formatBytes(size)} · {extOf(name, type)}
              {busy && ` · ${pct}%`}
            </span>
          </div>
          <div className="drop-file-actions">
            {media && !url && (
              <button className="btn btn-ghost icon-only" onClick={onFetch} disabled={busy} aria-label={`Play ${name}`} title="Play here">
                <Icon name="play" size={16} />
              </button>
            )}
            <button className="btn btn-ghost icon-only" onClick={onSave} disabled={busy} aria-label={`Download ${name}`} title="Download">
              {busy ? <span className="spinner small" /> : <Icon name="download" size={16} />}
            </button>
            {canRemove && (
              <button className="btn btn-ghost icon-only" onClick={onRemove} aria-label="Remove for everyone" title="Remove for everyone">
                <Icon name="trash" size={15} />
              </button>
            )}
          </div>
        </div>
        {busy && <Bar pct={pct} />}
        {transfer?.error && <div className="drop-item-error">{transfer.error}</div>}
      </div>
    </div>
  );
}

export function UploadItem({ upload, onCancel, onDismiss }: { upload: Upload; onCancel: () => void; onDismiss: () => void }) {
  const pct = upload.size ? Math.round((upload.done / upload.size) * 100) : 0;
  return (
    <div className="drop-row mine">
      <Meta from="" mine pending={!upload.error} />
      <div className={`drop-file is-uploading ${upload.error ? "is-error" : ""}`}>
        {upload.localUrl && isImage(upload.type) && (
          <div className="drop-thumb">
            <img src={upload.localUrl} alt="" />
          </div>
        )}
        <div className="drop-file-row">
          <span className={`drop-file-icon kind-${fileIcon(upload.type, upload.name)}`}>
            <Icon name={upload.error ? "close" : "upload"} size={20} />
          </span>
          <div className="drop-file-text">
            <span className="drop-file-name" title={upload.name}>
              {upload.name}
            </span>
            <span className="drop-file-sub">
              {upload.error ? upload.error : `${formatBytes(upload.done)} of ${formatBytes(upload.size)} · encrypting and sending`}
            </span>
          </div>
          <div className="drop-file-actions">
            <button
              className="btn btn-ghost icon-only"
              onClick={upload.error ? onDismiss : onCancel}
              aria-label={upload.error ? "Dismiss" : `Cancel ${upload.name}`}
              title={upload.error ? "Dismiss" : "Cancel"}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </div>
        {!upload.error && <Bar pct={pct} />}
      </div>
    </div>
  );
}

function Bar({ pct }: { pct: number }) {
  return (
    <div className="drop-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className="drop-bar-fill" style={{ transform: `scaleX(${Math.max(0.02, pct / 100)})` }} />
    </div>
  );
}

/** Full-screen image viewer: Esc or a click outside closes it. */
export function Lightbox({ url, name, onSave, onClose }: { url: string; name: string; onSave: () => void; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);
  // Portalled to <body> so no ancestor (sticky header, clipped panel) can sit on top of it.
  return createPortal(
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={name} onClick={onClose}>
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <span className="lightbox-name">{name}</span>
        <button className="btn btn-ghost" onClick={onSave}>
          <Icon name="download" size={16} /> Download
        </button>
        <button className="icon-btn" onClick={onClose} aria-label="Close" autoFocus>
          <Icon name="close" size={20} />
        </button>
      </div>
      <img src={url} alt={name} onClick={(e) => e.stopPropagation()} />
    </div>,
    document.body,
  );
}
