import { DurableObject } from "cloudflare:workers";
import { ACCOUNT_BUDGET_BYTES } from "../src/lib/drop/limits.js";

/**
 * DropLedgerDO: one global instance ("ledger") that keeps the sum of file bytes held by
 * all Drop sessions under ACCOUNT_BUDGET_BYTES, so the free plan's 5 GB storage can't
 * fill up and break every other Durable Object (rooms, reports).
 *
 * A reservation is taken before an upload starts and carries its session's expiry, so
 * a session that vanished without releasing (crash, eviction) still frees its share on
 * its own. Only DropDO calls this, over RPC.
 */
export class DropLedgerDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS reservations (
        session TEXT NOT NULL,
        item TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL,
        PRIMARY KEY (session, item)
      );
    `);
  }

  /** True when the bytes fit in the account budget (and are now reserved). */
  reserve(session: string, item: string, bytes: number, expiresAt: number): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM reservations WHERE expiresAt < ?", Date.now());
    const used = sql.exec<{ total: number | null }>("SELECT SUM(bytes) AS total FROM reservations").one().total ?? 0;
    if (used + bytes > this.budget()) {
      console.log(JSON.stringify({ event: "drop-ledger-full", usedMiB: Math.round(used / 1048576) }));
      return false;
    }
    sql.exec("INSERT OR REPLACE INTO reservations VALUES (?, ?, ?, ?)", session, item, bytes, expiresAt);
    return true;
  }

  // DROP_BUDGET_BYTES (a var, never set in production) lets the check script test refusal
  // without filling 4 GiB.
  private budget(): number {
    const override = Number((this.env as Env & { DROP_BUDGET_BYTES?: string }).DROP_BUDGET_BYTES);
    return override > 0 ? override : ACCOUNT_BUDGET_BYTES;
  }

  releaseItem(session: string, item: string): void {
    this.ctx.storage.sql.exec("DELETE FROM reservations WHERE session = ? AND item = ?", session, item);
  }

  release(session: string): void {
    this.ctx.storage.sql.exec("DELETE FROM reservations WHERE session = ?", session);
  }

  /** For the check script: bytes currently reserved. */
  used(): number {
    this.ctx.storage.sql.exec("DELETE FROM reservations WHERE expiresAt < ?", Date.now());
    return this.ctx.storage.sql.exec<{ total: number | null }>("SELECT SUM(bytes) AS total FROM reservations").one().total ?? 0;
  }
}
