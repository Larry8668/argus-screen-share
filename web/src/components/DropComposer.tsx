import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { MAX_TEXT_BYTES } from "../lib/drop/limits";
import { Icon } from "./Icon";

// Plaintext that still fits in MAX_TEXT_BYTES once wrapped in JSON, encrypted and tagged.
const MAX_TEXT_INPUT = MAX_TEXT_BYTES - 512;
const enc = new TextEncoder();

/**
 * Text box + attach + send. Paste a file or screenshot and it goes as a file; Enter sends
 * on keyboards (on touch screens Enter is a new line and the button sends).
 * "dock" sits under a list; "hero" is the big start-a-drop box.
 */
export function DropComposer({
  onText,
  onFiles,
  placeholder,
  variant = "dock",
  disabled = false,
  sendLabel,
  autoFocus = false,
  footer,
}: {
  onText: (text: string) => void;
  onFiles: (files: File[]) => void;
  placeholder: string;
  variant?: "dock" | "hero";
  disabled?: boolean;
  sendLabel?: string;
  autoFocus?: boolean;
  footer?: ReactNode;
}) {
  const [text, setText] = useState("");
  const textRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const tooLong = enc.encode(text).length > MAX_TEXT_INPUT;
  const max = variant === "hero" ? 220 : 160;

  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  }, [text, max]);

  function submit() {
    const value = text.trim();
    if (!value || tooLong || disabled) return;
    onText(value);
    setText("");
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    e.preventDefault();
    submit();
  }

  return (
    <form
      className={`dc dc--${variant}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="dc-box">
        <textarea
          ref={textRef}
          className="dc-input"
          rows={variant === "hero" ? 2 : 1}
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (!files.length) return;
            e.preventDefault();
            onFiles(files.map((f, i) => (f.name && f.name !== "image.png" ? f : renamePasted(f, i))));
          }}
          enterKeyHint="send"
          autoFocus={autoFocus}
          disabled={disabled}
          aria-label="Message"
        />
        <div className="dc-actions">
          <button type="button" className="dc-attach" onClick={() => fileRef.current?.click()} disabled={disabled} aria-label="Add files" title="Add files">
            <Icon name="clip" size={19} />
            {variant === "hero" && <span>Add files</span>}
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length) onFiles(files);
            }}
          />
          <button type="submit" className="dc-send" disabled={disabled || !text.trim() || tooLong} aria-label={sendLabel ?? "Send"} title={sendLabel ?? "Send"}>
            {variant === "hero" && <span>{sendLabel ?? "Send"}</span>}
            <Icon name={variant === "hero" ? "arrow" : "send"} size={18} />
          </button>
        </div>
      </div>
      {tooLong && <p className="dc-error">Too long for one note. Send it as a file instead.</p>}
      {footer}
    </form>
  );
}

// Pasted screenshots arrive as "image.png"; give them a findable name.
function renamePasted(file: File, i: number): File {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
  const ext = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
  return new File([file], `pasted-${stamp}${i ? `-${i}` : ""}.${ext}`, { type: file.type });
}

/** A ring that drains as time runs out, around whatever it wraps (the QR code). */
export function TimerRing({ fraction, size, children, urgent }: { fraction: number; size: number; children: ReactNode; urgent?: boolean }) {
  const stroke = 4;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const f = Math.max(0, Math.min(1, fraction));
  return (
    <div className={`ring ${urgent ? "is-urgent" : ""}`} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
        <circle className="ring-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} fill="none" />
        <circle
          className="ring-fill"
          cx={size / 2}
          cy={size / 2}
          r={r}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - f)}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <div className="ring-inner">{children}</div>
    </div>
  );
}
