import { useCallback, useEffect, useRef, useState } from "react";
import { DropClient, DropError, newItemId, readSession, writeSession, type DropItem, type DropStatus, type Person, type SessionInfo } from "./client";
import { MAX_FILE_BYTES, PREVIEW_MAX_BYTES } from "./limits";

/** A file on its way up: shown in the list right away, with progress and a cancel. */
export type Upload = { id: string; name: string; type: string; size: number; done: number; error?: string; localUrl?: string };
/** A text sent but not yet confirmed by the server. */
export type PendingText = { id: string; text: string; error?: string };
export type Transfer = { done: number; total: number; error?: string };

export type DropView = {
  status: DropStatus;
  info: SessionInfo | null;
  /** Devices in the session right now. */
  devices: number;
  /** Who those devices are (decrypted names), this one marked `me`. */
  people: Person[];
  items: DropItem[];
  uploads: Upload[];
  pendingTexts: PendingText[];
  /** Decrypted files kept in memory as blob: URLs, by item id (previews, saved files). */
  urls: Record<string, string>;
  downloads: Record<string, Transfer>;
  ended: "expired" | "closed" | null;
  /** Last action error worth a toast (too large, full…); cleared by dismissError. */
  notice: string | null;
  /** Ids this tab sent, so its own items can sit on the right like a chat. */
  mine: Record<string, true>;
  sendText: (text: string) => Promise<void>;
  sendFiles: (files: File[]) => void;
  cancelUpload: (id: string) => void;
  dismissUpload: (id: string) => void;
  dismissText: (id: string) => void;
  /** Downloads (if needed) and saves the file to the device. */
  save: (item: DropItem) => Promise<void>;
  /** Downloads into memory without saving (play a video, show an image). */
  fetchFile: (item: DropItem) => Promise<string | null>;
  remove: (id: string) => Promise<void>;
  end: () => Promise<void>;
  dismissNotice: () => void;
};

/**
 * React state for one Drop session. Pass a connected-to-be client (from DropClient.create
 * or .join); the hook connects, keeps the item list, and tears down on unmount. Mount the
 * component using it with key={client} so a new session starts from clean state.
 */
export function useDrop(client: DropClient | null, log?: (line: string) => void): DropView {
  const [status, setStatus] = useState<DropStatus>("connecting");
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [devices, setDevices] = useState(1);
  const [people, setPeople] = useState<Person[]>([]);
  const [items, setItems] = useState<DropItem[]>([]);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [pendingTexts, setPendingTexts] = useState<PendingText[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [downloads, setDownloads] = useState<Record<string, Transfer>>({});
  const [ended, setEnded] = useState<"expired" | "closed" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Remembered per tab, so your own items stay on your side after a reload.
  const mineKey = client ? `argus.drop.mine.${client.scope}.${client.code}` : null;
  const [mine, setMine] = useState<Record<string, true>>(() => {
    try {
      return mineKey ? (JSON.parse(readSession(mineKey) ?? "{}") as Record<string, true>) : {};
    } catch {
      return {};
    }
  });
  useEffect(() => {
    if (mineKey) writeSession(mineKey, JSON.stringify(mine));
  }, [mineKey, mine]);
  const controllers = useRef(new Map<string, AbortController>());
  const urlsRef = useRef<Record<string, string>>({});
  const inflight = useRef(new Map<string, Promise<string | null>>());
  const logRef = useRef(log);
  useEffect(() => {
    logRef.current = log;
  }, [log]);

  const keepUrl = useCallback((id: string, url: string) => {
    urlsRef.current = { ...urlsRef.current, [id]: url };
    setUrls(urlsRef.current);
  }, []);

  useEffect(() => {
    if (!client) return;
    client.connect({
      onStatus: (s) => {
        setStatus(s);
        logRef.current?.(`drop: ${s}`);
      },
      onState: (next, list) => {
        logRef.current?.(
          `drop: in, ${list.length} item${list.length === 1 ? "" : "s"}, ${formatBytes(next.bytes)}, ${next.live ? "live" : `ends ${new Date(next.expiresAt).toLocaleTimeString()}`}${next.owner ? ", owner" : ""}`,
        );
        setInfo(next);
        setItems(list);
        const ids = new Set(list.map((i) => i.id));
        setPendingTexts((p) => p.filter((t) => !ids.has(t.id)));
      },
      onItem: (item, sessionBytes) => {
        setItems((list) => (list.some((i) => i.id === item.id) ? list : [...list, item]));
        setPendingTexts((p) => p.filter((t) => t.id !== item.id));
        setUploads((u) => {
          // Our own upload finished: keep its local preview, drop the placeholder.
          const mine = u.find((x) => x.id === item.id);
          if (mine?.localUrl) keepUrl(item.id, mine.localUrl);
          return u.filter((x) => x.id !== item.id);
        });
        setInfo((i) => (i ? { ...i, bytes: sessionBytes } : i));
      },
      onRemoved: (id, sessionBytes) => {
        setItems((list) => list.filter((i) => i.id !== id));
        setInfo((i) => (i ? { ...i, bytes: sessionBytes } : i));
      },
      onPresence: (n, list) => {
        setDevices(n);
        setPeople(list);
      },
      onEnded: (reason) => {
        setEnded(reason);
        logRef.current?.(`drop: ended (${reason})`);
      },
      onPostError: (id, err) => {
        logRef.current?.(`drop: message refused: ${err.message}`);
        setPendingTexts((p) => p.map((t) => (t.id === id ? { ...t, error: err.message } : t)));
      },
    });
    const ctrls = controllers.current;
    return () => {
      client.close();
      for (const c of ctrls.values()) c.abort();
      ctrls.clear();
    };
  }, [client, keepUrl]);

  // Blob URLs hold decrypted files in memory; free them when the view goes.
  useEffect(
    () => () => {
      for (const url of Object.values(urlsRef.current)) URL.revokeObjectURL(url);
      urlsRef.current = {};
    },
    [client],
  );

  const fetchFile = useCallback(
    async (item: DropItem): Promise<string | null> => {
      if (!client || !item.file) return null;
      const have = urlsRef.current[item.id];
      if (have) return have;
      const running = inflight.current.get(item.id);
      if (running) return running;
      const job = (async () => {
        setDownloads((d) => ({ ...d, [item.id]: { done: 0, total: item.file!.size } }));
        try {
          const t0 = performance.now();
          const blob = await client.download(item, (done, total) => setDownloads((d) => ({ ...d, [item.id]: { done, total } })));
          logRef.current?.(`drop: downloaded ${formatBytes(blob.size)} in ${rate(blob.size, performance.now() - t0)}`);
          const url = URL.createObjectURL(blob);
          keepUrl(item.id, url);
          setDownloads((d) => {
            const { [item.id]: _, ...rest } = d;
            return rest;
          });
          return url;
        } catch (err) {
          const message = err instanceof DropError ? err.message : "Download failed.";
          setDownloads((d) => ({ ...d, [item.id]: { done: 0, total: item.file!.size, error: message } }));
          logRef.current?.(`drop: download failed: ${message}`);
          return null;
        } finally {
          inflight.current.delete(item.id);
        }
      })();
      inflight.current.set(item.id, job);
      return job;
    },
    [client, keepUrl],
  );

  // Small images preview by themselves, one at a time, oldest first.
  useEffect(() => {
    const next = items.find(
      (i) => i.file && isImage(i.file.type) && i.file.size <= PREVIEW_MAX_BYTES && !urls[i.id] && !downloads[i.id] && !inflight.current.has(i.id),
    );
    if (next) void fetchFile(next);
  }, [items, urls, downloads, fetchFile]);

  const sendText = useCallback(
    async (text: string) => {
      if (!client) return;
      const id = await client.sendText(text);
      setMine((m) => ({ ...m, [id]: true }));
      setPendingTexts((p) => [...p, { id, text }]);
    },
    [client],
  );

  const sendFiles = useCallback(
    (files: File[]) => {
      if (!client) return;
      for (const file of files) {
        const id = newItemId();
        if (file.size > MAX_FILE_BYTES) {
          setNotice(`“${file.name}” is ${formatBytes(file.size)}. Files can be up to 25 MB.`);
          continue;
        }
        const localUrl = isImage(file.type) || isMedia(file.type) ? URL.createObjectURL(file) : undefined;
        setMine((m) => ({ ...m, [id]: true }));
        const controller = new AbortController();
        controllers.current.set(id, controller);
        setUploads((u) => [...u, { id, name: file.name, type: file.type, size: file.size, done: 0, localUrl }]);
        logRef.current?.(`drop: uploading a ${formatBytes(file.size)} file`);
        const t0 = performance.now();
        client
          .sendFile(file, (done) => setUploads((u) => u.map((x) => (x.id === id ? { ...x, done } : x))), controller.signal, id)
          .then(() => logRef.current?.(`drop: uploaded ${formatBytes(file.size)} in ${rate(file.size, performance.now() - t0)}`))
          .catch((err: unknown) => {
            const e = err instanceof DropError ? err : new DropError("network");
            if (e.code === "aborted") {
              logRef.current?.("drop: upload cancelled");
              setUploads((u) => u.filter((x) => x.id !== id));
              if (localUrl) URL.revokeObjectURL(localUrl);
            } else {
              setUploads((u) => u.map((x) => (x.id === id ? { ...x, error: e.message } : x)));
              logRef.current?.(`drop: upload failed: ${e.message}`);
            }
          })
          .finally(() => controllers.current.delete(id));
      }
    },
    [client],
  );

  const save = useCallback(
    async (item: DropItem) => {
      if (!item.file) return;
      const url = await fetchFile(item);
      if (!url) return;
      const a = document.createElement("a");
      a.href = url;
      a.download = item.file.name;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
    [fetchFile],
  );

  const remove = useCallback(
    async (id: string) => {
      try {
        await client?.remove(id);
      } catch (err) {
        setNotice(err instanceof DropError ? err.message : "Couldn't remove that.");
      }
    },
    [client],
  );

  const end = useCallback(async () => {
    try {
      await client?.end();
    } catch (err) {
      setNotice(err instanceof DropError ? err.message : "Couldn't end the drop.");
    }
  }, [client]);

  return {
    status,
    info,
    devices,
    people,
    items,
    uploads,
    pendingTexts,
    urls,
    downloads,
    ended,
    notice,
    mine,
    sendText,
    sendFiles,
    cancelUpload: (id) => controllers.current.get(id)?.abort(),
    dismissUpload: (id) => setUploads((u) => u.filter((x) => x.id !== id)),
    dismissText: (id) => setPendingTexts((p) => p.filter((t) => t.id !== id)),
    save,
    fetchFile,
    remove,
    end,
    dismissNotice: () => setNotice(null),
  };
}

/** "iPhone", "Mac", "Windows"…: a sender label for people who haven't typed a name. */
export function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/CrOS/.test(ua)) return "Chromebook";
  if (/Linux/.test(ua)) return "Linux PC";
  return "Someone";
}

export function isImage(type: string): boolean {
  return /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml|heic|heif)$/i.test(type);
}

export function isMedia(type: string): boolean {
  return /^(video|audio)\//i.test(type);
}

/** "1.2s (2.5 MB/s)" for the log. */
function rate(bytes: number, ms: number): string {
  return `${(ms / 1000).toFixed(1)}s (${formatBytes(Math.round(bytes / Math.max(ms / 1000, 0.001)))}/s)`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
