/**
 * BotDirectory — one Durable Object per (bot, channel, signed visitor).
 *
 * It owns the visitor's small directory: the conversation list (each
 * conversation is its own BotAgent Think object) and, from B3, the push
 * subscriptions. It never holds transcript text.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { nextRateWindow, retryAfterSeconds, type RateValue } from "./limits";

export interface ConversationMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

const TITLE_MAX = 80;

function cleanTitle(title: string): string {
  return title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX) || "New chat";
}

export class BotDirectory extends DurableObject<Env> {
  private ready(): void {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS rate_limits (bucket TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)",
    );
  }

  /** Consume one unit from a fixed-window bucket (B2R abuse limits). */
  takeRate(bucket: string, limit: number, windowMs: number, now = Date.now()): { allowed: boolean; retryAfter: number; count: number } {
    this.ready();
    const previous = this.ctx.storage.sql
      .exec("SELECT window_start, count FROM rate_limits WHERE bucket = ?", bucket)
      .toArray()[0] as { window_start: number; count: number } | undefined;
    const value: RateValue = nextRateWindow(previous ? { windowStart: previous.window_start, count: previous.count } : null, now, windowMs);
    this.ctx.storage.sql.exec(
      "INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET window_start = excluded.window_start, count = excluded.count",
      bucket,
      value.windowStart,
      value.count,
    );
    const allowed = value.count <= limit;
    return { allowed, retryAfter: allowed ? 0 : retryAfterSeconds(value, now, windowMs), count: value.count };
  }

  /** Read a bucket without consuming it (used for the global daily budget pre-check). */
  peekRate(bucket: string, limit: number, now = Date.now(), windowMs = 24 * 60 * 60_000): { allowed: boolean; retryAfter: number; count: number } {
    this.ready();
    const row = this.ctx.storage.sql
      .exec("SELECT window_start, count FROM rate_limits WHERE bucket = ?", bucket)
      .toArray()[0] as { window_start: number; count: number } | undefined;
    if (!row || now - row.window_start >= windowMs) return { allowed: true, retryAfter: 0, count: 0 };
    const allowed = row.count < limit;
    return { allowed, retryAfter: allowed ? 0 : retryAfterSeconds({ windowStart: row.window_start, count: row.count }, now, windowMs), count: row.count };
  }

  list(): ConversationMeta[] {
    this.ready();
    const rows = this.ctx.storage.sql
      .exec("SELECT id, title, created_at, updated_at FROM conversations ORDER BY updated_at DESC")
      .toArray() as Array<{ id: string; title: string; created_at: number; updated_at: number }>;
    return rows.map((r) => ({ id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  get(id: string): ConversationMeta | null {
    this.ready();
    const row = this.ctx.storage.sql
      .exec("SELECT id, title, created_at, updated_at FROM conversations WHERE id = ?", id)
      .toArray()[0] as { id: string; title: string; created_at: number; updated_at: number } | undefined;
    return row ? { id: row.id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at } : null;
  }

  create(id: string, title?: string): ConversationMeta {
    this.ready();
    const now = Date.now();
    const clean = cleanTitle(title ?? "New chat");
    this.ctx.storage.sql.exec(
      "INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      id,
      clean,
      now,
      now,
    );
    return this.get(id)!;
  }

  rename(id: string, title: string): ConversationMeta | null {
    this.ready();
    this.ctx.storage.sql.exec("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?", cleanTitle(title), Date.now(), id);
    return this.get(id);
  }

  touch(id: string): boolean {
    this.ready();
    const before = this.get(id);
    if (!before) return false;
    this.ctx.storage.sql.exec("UPDATE conversations SET updated_at = ? WHERE id = ?", Date.now(), id);
    return true;
  }

  remove(id: string): boolean {
    this.ready();
    const before = this.get(id);
    if (!before) return false;
    this.ctx.storage.sql.exec("DELETE FROM conversations WHERE id = ?", id);
    return true;
  }

  // — Web Push store (B3 seam; the B2 UI has no notification controls) —
  addPushSubscription(subscription: PushSubscriptionRecord): { ok: true } {
    this.ready();
    this.ctx.storage.sql.exec(
      "INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth",
      subscription.endpoint,
      subscription.keys.p256dh,
      subscription.keys.auth,
      Date.now(),
    );
    return { ok: true };
  }

  removePushSubscription(endpoint: string): { removed: number } {
    this.ready();
    const before = this.countPushSubscriptions();
    this.ctx.storage.sql.exec("DELETE FROM push_subscriptions WHERE endpoint = ?", endpoint);
    return { removed: before - this.countPushSubscriptions() };
  }

  hasPushSubscription(endpoint: string): boolean {
    this.ready();
    const row = this.ctx.storage.sql.exec("SELECT 1 AS found FROM push_subscriptions WHERE endpoint = ?", endpoint).toArray()[0];
    return !!row;
  }

  countPushSubscriptions(): number {
    this.ready();
    const row = this.ctx.storage.sql.exec("SELECT count(*) AS n FROM push_subscriptions").one() as { n: number };
    return Number(row.n);
  }

  listPushSubscriptions(): PushSubscriptionRecord[] {
    this.ready();
    const rows = this.ctx.storage.sql.exec("SELECT endpoint, p256dh, auth FROM push_subscriptions").toArray() as Array<{
      endpoint: string;
      p256dh: string;
      auth: string;
    }>;
    return rows.map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
  }
}
