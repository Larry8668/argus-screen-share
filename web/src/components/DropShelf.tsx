import { useState } from "react";
import type { DropItem } from "../lib/drop/client";
import { formatBytes, isImage, isMedia, type DropView, type PendingText, type Transfer, type Upload } from "../lib/drop/useDrop";
import { PREVIEW_MAX_BYTES } from "../lib/drop/limits";
import { Linkified } from "./DropItems";
import { Icon, type IconName } from "./Icon";

// The standalone /drop layout: a shelf of cards, newest first, like a clipboard you can
// reach from any device. Notes, link cards, image tiles, media and file cards.

type Handlers = {
  canRemove: boolean;
  mine: Record<string, true>;
  urls: Record<string, string>;
  downloads: Record<string, Transfer>;
  onSave: (item: DropItem) => void;
  onFetch: (item: DropItem) => void;
  onOpenImage: (item: DropItem) => void;
  onRemove: (id: string) => void;
};

export function DropShelf({ drop, onOpenImage }: { drop: DropView; onOpenImage: (item: DropItem) => void }) {
  const h: Handlers = {
    canRemove: !!drop.info?.owner,
    mine: drop.mine,
    urls: drop.urls,
    downloads: drop.downloads,
    onSave: (i) => void drop.save(i),
    onFetch: (i) => void drop.fetchFile(i),
    onOpenImage,
    onRemove: (id) => void drop.remove(id),
  };
  return (
    <div className="shelf">
      {[...drop.uploads].reverse().map((u) => (
        <UploadCard key={u.id} upload={u} onCancel={() => drop.cancelUpload(u.id)} onDismiss={() => drop.dismissUpload(u.id)} />
      ))}
      {[...drop.pendingTexts].reverse().map((p) => (
        <PendingCard key={p.id} pending={p} onDismiss={() => drop.dismissText(p.id)} />
      ))}
      {[...drop.items].reverse().map((item) => (
        <ShelfCard key={item.id} item={item} h={h} />
      ))}
    </div>
  );
}

function ShelfCard({ item, h }: { item: DropItem; h: Handlers }) {
  if (item.broken) {
    return (
      <article className="sc sc-broken">
        <Icon name="lock" size={20} />
        <span>Can't open this item. Wrong key or passcode?</span>
      </article>
    );
  }
  if (item.kind === "text") {
    const text = item.text ?? "";
    return /^https?:\/\/\S+$/i.test(text.trim()) ? <LinkCard item={item} url={text.trim()} h={h} /> : <NoteCard item={item} h={h} />;
  }
  const type = item.file!.type;
  if (isImage(type)) return <ImageCard item={item} h={h} />;
  if (isMedia(type)) return <MediaCard item={item} h={h} />;
  return <FileCard item={item} h={h} />;
}

function Byline({ item, h }: { item: DropItem; h: Handlers }) {
  const mine = !!h.mine[item.id];
  return (
    <span className="sc-by">
      <span className={`sc-who ${mine ? "is-me" : ""}`}>{mine ? "You" : item.from || "Someone"}</span>
      <span aria-hidden>·</span>
      <time dateTime={new Date(item.created).toISOString()}>{ago(item.created)}</time>
    </span>
  );
}

function RemoveButton({ item, h }: { item: DropItem; h: Handlers }) {
  if (!h.canRemove) return null;
  return (
    <button className="sc-icon" onClick={() => h.onRemove(item.id)} aria-label="Remove for everyone" title="Remove for everyone">
      <Icon name="trash" size={15} />
    </button>
  );
}

function CopyChip({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className={`sc-chip ${done ? "is-done" : ""}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          window.setTimeout(() => setDone(false), 1400);
        } catch {
          // Clipboard blocked; the text is selectable.
        }
      }}
    >
      <Icon name={done ? "check" : "copy"} size={14} /> {done ? "Copied" : "Copy"}
    </button>
  );
}

function NoteCard({ item, h }: { item: DropItem; h: Handlers }) {
  const text = item.text ?? "";
  const [open, setOpen] = useState(false);
  const long = text.length > 280 || text.split("\n").length > 7;
  return (
    <article className={`sc sc-note ${text.length > 140 ? "is-wide" : ""}`}>
      <p className={`sc-note-text ${long && !open ? "is-clamped" : ""}`}>
        <Linkified text={text} />
      </p>
      {long && (
        <button className="sc-more" onClick={() => setOpen((o) => !o)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
      <footer className="sc-foot">
        <Byline item={item} h={h} />
        <span className="sc-tools">
          <CopyChip text={text} />
          <RemoveButton item={item} h={h} />
        </span>
      </footer>
    </article>
  );
}

function LinkCard({ item, url, h }: { item: DropItem; url: string; h: Handlers }) {
  let host = url;
  let rest = "";
  try {
    const u = new URL(url);
    host = u.host.replace(/^www\./, "");
    rest = (u.pathname === "/" ? "" : u.pathname) + u.search;
  } catch {
    // Not parseable; show as is.
  }
  return (
    <article className="sc sc-link">
      <a className="sc-link-main" href={url} target="_blank" rel="noopener noreferrer">
        <span className="sc-link-icon" aria-hidden>
          {host.charAt(0).toUpperCase()}
        </span>
        <span className="sc-link-text">
          <strong>{host}</strong>
          {rest && <span>{rest}</span>}
        </span>
        <Icon name="external" size={16} />
      </a>
      <footer className="sc-foot">
        <Byline item={item} h={h} />
        <span className="sc-tools">
          <CopyChip text={url} />
          <RemoveButton item={item} h={h} />
        </span>
      </footer>
    </article>
  );
}

function ImageCard({ item, h }: { item: DropItem; h: Handlers }) {
  const file = item.file!;
  const url = h.urls[item.id];
  const t = h.downloads[item.id];
  const auto = file.size <= PREVIEW_MAX_BYTES;
  return (
    <article className="sc sc-image">
      <button className="sc-image-frame" onClick={() => (url ? h.onOpenImage(item) : h.onFetch(item))} aria-label={url ? `Open ${file.name}` : `Load ${file.name}`}>
        {url ? (
          <img src={url} alt={file.name} loading="lazy" decoding="async" />
        ) : auto && !t?.error ? (
          <span className="sc-shimmer" />
        ) : (
          <span className="sc-image-placeholder">
            <Icon name="image" size={28} />
            <span>{t?.error ?? `Tap to load · ${formatBytes(file.size)}`}</span>
          </span>
        )}
      </button>
      <footer className="sc-image-foot">
        <span className="sc-file-line">
          <strong title={file.name}>{file.name}</strong>
          <span>
            {formatBytes(file.size)} · <Byline item={item} h={h} />
          </span>
        </span>
        <span className="sc-tools">
          <DownloadButton item={item} t={t} h={h} compact />
          <RemoveButton item={item} h={h} />
        </span>
      </footer>
    </article>
  );
}

function MediaCard({ item, h }: { item: DropItem; h: Handlers }) {
  const file = item.file!;
  const url = h.urls[item.id];
  const t = h.downloads[item.id];
  const video = file.type.startsWith("video/");
  return (
    <article className={`sc sc-media ${video ? "is-video" : "is-audio"}`}>
      {url ? (
        video ? (
          <video className="sc-video" src={url} controls playsInline preload="metadata" />
        ) : (
          <audio className="sc-audio" src={url} controls preload="metadata" />
        )
      ) : (
        <button className="sc-play" onClick={() => h.onFetch(item)} disabled={!!t && !t.error} aria-label={`Play ${file.name}`}>
          <span className="sc-play-btn">{t && !t.error ? <span className="spinner small" /> : <Icon name="play" size={22} />}</span>
          <span>{t && !t.error ? `Loading ${pct(t)}%` : video ? "Play video" : "Play audio"}</span>
        </button>
      )}
      <FileMeta item={item} h={h} kind={video ? "film" : "music"} />
    </article>
  );
}

function FileCard({ item, h }: { item: DropItem; h: Handlers }) {
  const file = item.file!;
  return (
    <article className="sc sc-file">
      <FileMeta item={item} h={h} kind={iconFor(file.type, file.name)} big />
      <DownloadButton item={item} t={h.downloads[item.id]} h={h} />
    </article>
  );
}

function FileMeta({ item, h, kind, big }: { item: DropItem; h: Handlers; kind: IconName; big?: boolean }) {
  const file = item.file!;
  return (
    <div className={`sc-meta ${big ? "is-big" : ""}`}>
      <span className={`sc-kind kind-${kind}`}>
        <Icon name={kind} size={big ? 24 : 20} />
      </span>
      <span className="sc-file-line">
        <strong title={file.name}>{file.name}</strong>
        <span>
          {formatBytes(file.size)} · {extOf(file.name, file.type)}
        </span>
        <Byline item={item} h={h} />
      </span>
      <RemoveButton item={item} h={h} />
    </div>
  );
}

function DownloadButton({ item, t, h, compact }: { item: DropItem; t?: Transfer; h: Handlers; compact?: boolean }) {
  const busy = !!t && !t.error;
  const p = t ? pct(t) : 0;
  if (compact) {
    return (
      <button className="sc-icon" onClick={() => h.onSave(item)} disabled={busy} aria-label={`Download ${item.file!.name}`} title="Download">
        {busy ? <span className="spinner small" /> : <Icon name="download" size={16} />}
      </button>
    );
  }
  return (
    <button className={`sc-download ${busy ? "is-busy" : ""}`} onClick={() => h.onSave(item)} disabled={busy} style={{ "--p": `${p}%` } as React.CSSProperties}>
      <Icon name="download" size={16} />
      {busy ? `Decrypting ${p}%` : t?.error ? "Retry download" : "Download"}
    </button>
  );
}

function UploadCard({ upload, onCancel, onDismiss }: { upload: Upload; onCancel: () => void; onDismiss: () => void }) {
  const p = upload.size ? Math.round((upload.done / upload.size) * 100) : 0;
  const r = 17;
  const c = 2 * Math.PI * r;
  return (
    <article className={`sc sc-upload ${upload.error ? "is-error" : ""}`}>
      {upload.localUrl && isImage(upload.type) && <img className="sc-upload-bg" src={upload.localUrl} alt="" />}
      <div className="sc-upload-body">
        <span className="sc-progress" aria-hidden>
          <svg width="42" height="42" viewBox="0 0 42 42">
            <circle cx="21" cy="21" r={r} className="sc-progress-track" />
            <circle cx="21" cy="21" r={r} className="sc-progress-fill" strokeDasharray={c} strokeDashoffset={c * (1 - p / 100)} transform="rotate(-90 21 21)" />
          </svg>
          <Icon name={upload.error ? "close" : "lock"} size={14} />
        </span>
        <span className="sc-file-line">
          <strong title={upload.name}>{upload.name}</strong>
          <span>{upload.error ?? `Encrypting & sending · ${p}%`}</span>
        </span>
        <button className="sc-icon" onClick={upload.error ? onDismiss : onCancel} aria-label={upload.error ? "Dismiss" : "Cancel upload"} title={upload.error ? "Dismiss" : "Cancel"}>
          <Icon name="close" size={16} />
        </button>
      </div>
    </article>
  );
}

function PendingCard({ pending, onDismiss }: { pending: PendingText; onDismiss: () => void }) {
  return (
    <article className={`sc sc-note ${pending.error ? "is-error" : "is-pending"}`}>
      <p className="sc-note-text is-clamped">{pending.text}</p>
      <footer className="sc-foot">
        <span className="sc-by">{pending.error ?? "Sending…"}</span>
        {pending.error && (
          <button className="sc-chip" onClick={onDismiss}>
            Dismiss
          </button>
        )}
      </footer>
    </article>
  );
}

function pct(t: Transfer): number {
  return t.total ? Math.round((t.done / t.total) * 100) : 0;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function iconFor(type: string, name: string): IconName {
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
  return type.split("/")[1]?.toUpperCase().slice(0, 8) || "FILE";
}
