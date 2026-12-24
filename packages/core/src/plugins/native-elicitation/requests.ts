import type Database from "better-sqlite3";
import { z } from "zod";
import { SECRET_TTL_MS } from "../../core/thread-secrets.js";
import type { ChannelRef, MessageRef } from "../../platforms/chat-adapter.js";

export const FORM_TTL_MS = 15 * 60_000;
export const ANSWER_MAX_LENGTH = 4000;
/** One-time codes live about 30 seconds, so their file goes much sooner than other answers. */
export const CODE_TTL_MS = 5 * 60_000;
export const NATIVE_ELICITATION_PREFIX = "native-elicitation:";
export const NATIVE_ELICITATION_DISPATCH_PREFIX = "native-elicitation-";

export const requestSchema = z.object({
  reason: z.string().trim().min(1).max(45),
  fields: z.array(z.object({
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/),
    label: z.string().trim().min(1).max(45),
    style: z.enum(["short", "paragraph"]).optional(),
    required: z.boolean().optional(),
    kind: z.enum(["text", "password", "code"]).optional(),
  }).strict()).min(1).max(5),
}).strict().refine(form =>
  new Set(form.fields.map(field => field.name)).size === form.fields.length
);

export interface RequestOwner {
  channel: ChannelRef;
  userId: string;
  sessionId: string;
  acpSessionId: string;
  location: string;
  /** The asking turn ran restricted, so its continuation does too. */
  restricted?: boolean;
}

export type RequestStatus = "open" | "answered" | "declined" | "cancelled" | "expired";

export type NativeRequest = z.infer<typeof requestSchema> & RequestOwner & {
  id: string;
  expiresAt: number;
  status: RequestStatus;
  message?: MessageRef;
  privateForm?: MessageRef;
  answer?: { path: string; expiresAt: number };
};

interface RequestRow { data: string }

export class NativeElicitationRequests {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_elicitation_requests (
      id TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL,
      status TEXT NOT NULL, refresh INTEGER NOT NULL DEFAULT 0
    )`);
  }

  create(request: NativeRequest): void {
    this.db.prepare(`INSERT INTO native_elicitation_requests (id, data, expires_at, status)
      VALUES (?, ?, ?, 'open')`).run(request.id, JSON.stringify(request), request.expiresAt);
  }

  get(id: string): NativeRequest | undefined {
    const row = this.db.prepare<[string], RequestRow>(
      "SELECT data FROM native_elicitation_requests WHERE id = ?"
    ).get(id);
    return row && JSON.parse(row.data);
  }

  attach(id: string, key: "message" | "privateForm", message: MessageRef): boolean {
    return this.db.prepare(`UPDATE native_elicitation_requests
      SET data = json_set(data, ?, json(?)) WHERE id = ? AND status = 'open'`)
      .run(`$.${key}`, JSON.stringify(message), id).changes === 1;
  }

  removeUnposted(id: string): void {
    this.db.prepare(`DELETE FROM native_elicitation_requests
      WHERE id = ? AND status = 'open' AND json_extract(data, '$.message') IS NULL`).run(id);
  }

  /** May run inside the continuation's SQL admission transaction. */
  close(request: NativeRequest, now: number): void {
    const result = this.db.prepare(`UPDATE native_elicitation_requests
      SET data = ?, status = ?, refresh = 1 WHERE id = ? AND status = 'open'
      AND (? != 'answered' OR expires_at > ?)`)
      .run(JSON.stringify(request), request.status, request.id, request.status, now);
    if (!result.changes) throw new Error("The request is already closed.");
  }

  refreshed(id: string): void {
    this.db.prepare("UPDATE native_elicitation_requests SET refresh = 0 WHERE id = ?").run(id);
  }

  due(now: number): NativeRequest[] {
    this.db.prepare(`DELETE FROM native_elicitation_requests
      WHERE status != 'open' AND expires_at < ?`).run(now - SECRET_TTL_MS);
    return this.db.prepare<[number], RequestRow>(`SELECT data FROM native_elicitation_requests
      WHERE refresh = 1 OR (status = 'open' AND expires_at <= ?) ORDER BY expires_at`)
      .all(now).map(row => JSON.parse(row.data));
  }
}
