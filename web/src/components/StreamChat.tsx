import { useEffect } from "react";
import type { DropClient } from "../lib/drop/client";
import { useDrop } from "../lib/drop/useDrop";
import { DropPanel } from "./DropPanel";

/**
 * A screen share's chat: a live Drop session (scope "s", same code as the room) that the
 * sharer owns and every admitted viewer joins. It ends with the share.
 * Mount with key per client so a new session starts clean.
 */
export function StreamChat({
  client,
  who,
  log,
  onEnded,
  onCount,
}: {
  client: DropClient;
  who: "sharer" | "viewer";
  log?: (line: string) => void;
  onEnded?: () => void;
  /** Items in the chat, for an unread badge while it's hidden. */
  onCount?: (n: number) => void;
}) {
  const drop = useDrop(client, log);
  useEffect(() => {
    if (drop.ended) onEnded?.();
  }, [drop.ended, onEnded]);
  useEffect(() => {
    onCount?.(drop.items.length);
  }, [drop.items.length, onCount]);
  return (
    <DropPanel
      drop={drop}
      variant="chat"
      title="Chat"
      emptyHint={
        who === "sharer"
          ? "Messages, links and files for everyone watching. Encrypted; deleted when you stop sharing."
          : "Messages, links and files for the sharer and everyone watching. Deleted when the share ends."
      }
    />
  );
}
