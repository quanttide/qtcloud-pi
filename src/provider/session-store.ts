import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import type { AppConfig } from "./config.js";

export type SessionStatus = "active" | "expired" | "deleted";

export interface SessionRecord {
  id: string;
  status: SessionStatus;
  model: string | null;
  template: string | null;
  nasDir: string;
  caller: string | null;
  externalRef: string | null;
  fcInstanceId: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  createdAt: Date;
  lastActiveAt: Date;
  expiresAt: Date | null;
  deletedAt: Date | null;
}

export interface CreateSessionInput {
  id: string;
  nasDir: string;
  model?: string | null;
  template?: string | null;
  caller?: string | null;
  externalRef?: string | null;
  fcInstanceId?: string | null;
  ttlMs?: number | null;
}

export interface SessionStore {
  migrate(): Promise<void>;
  create(input: CreateSessionInput): Promise<SessionRecord>;
  get(id: string): Promise<SessionRecord | null>;
  touch(id: string, now?: Date): Promise<void>;
  setLease(id: string, owner: string, expiresAt: Date): Promise<boolean>;
  clearLease(id: string, owner: string): Promise<void>;
  markStatus(id: string, status: SessionStatus, now?: Date): Promise<void>;
  addEvent(id: string, type: string, actor: string | null, detail?: unknown): Promise<void>;
  listActive(limit?: number): Promise<SessionRecord[]>;
  listExpiredActive(now?: Date, limit?: number): Promise<SessionRecord[]>;
  listDeleted(limit?: number): Promise<SessionRecord[]>;
  listAll(limit?: number): Promise<SessionRecord[]>;
  close(): Promise<void>;
}

interface SessionRow {
  id: string;
  status: string;
  model: string | null;
  template: string | null;
  nas_dir: string;
  caller: string | null;
  external_ref: string | null;
  fc_instance_id: string | null;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  created_at: Date;
  last_active_at: Date;
  expires_at: Date | null;
  deleted_at: Date | null;
}

const SESSION_COLUMNS = `id, status, model, template, nas_dir, caller, external_ref, fc_instance_id,
  lease_owner, lease_expires_at, created_at, last_active_at, expires_at, deleted_at`;

function toRecord(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    status: row.status as SessionStatus,
    model: row.model,
    template: row.template,
    nasDir: row.nas_dir,
    caller: row.caller,
    externalRef: row.external_ref,
    fcInstanceId: row.fc_instance_id,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    expiresAt: row.expires_at,
    deletedAt: row.deleted_at,
  };
}

async function resolveMigrationSql(): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "migrations", "001_init.sql"),
    join(here, "..", "migrations", "001_init.sql"),
    join(process.cwd(), "migrations", "001_init.sql"),
  ];
  for (const candidate of candidates) {
    try {
      return await readFile(candidate, "utf8");
    } catch {
      // try next candidate
    }
  }
  throw new Error(`migration file not found; tried: ${candidates.join(", ")}`);
}

export class PgSessionStore implements SessionStore {
  constructor(private readonly pool: Pool) {}

  async migrate(): Promise<void> {
    const sql = await resolveMigrationSql();
    await this.pool.query(sql);
  }

  async create(input: CreateSessionInput): Promise<SessionRecord> {
    const expiresAt =
      input.ttlMs === undefined || input.ttlMs === null
        ? null
        : new Date(Date.now() + input.ttlMs);
    const result = await this.pool.query<SessionRow>(
      `insert into pi_sessions
        (id, status, model, template, nas_dir, caller, external_ref, fc_instance_id, expires_at)
       values ($1, 'active', $2, $3, $4, $5, $6, $7, $8)
       returning ${SESSION_COLUMNS}`,
      [
        input.id,
        input.model ?? null,
        input.template ?? null,
        input.nasDir,
        input.caller ?? null,
        input.externalRef ?? null,
        input.fcInstanceId ?? null,
        expiresAt,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("insert into pi_sessions returned no row");
    return toRecord(row);
  }

  async get(id: string): Promise<SessionRecord | null> {
    const result = await this.pool.query<SessionRow>(
      `select ${SESSION_COLUMNS} from pi_sessions where id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? toRecord(row) : null;
  }

  async touch(id: string, now: Date = new Date()): Promise<void> {
    await this.pool.query("update pi_sessions set last_active_at = $2 where id = $1", [id, now]);
  }

  async setLease(id: string, owner: string, expiresAt: Date): Promise<boolean> {
    const result = await this.pool.query(
      `update pi_sessions
       set lease_owner = $2, lease_expires_at = $3
       where id = $1
         and (lease_owner is null or lease_owner = $2 or lease_expires_at is null or lease_expires_at < now())`,
      [id, owner, expiresAt],
    );
    return result.rowCount === 1;
  }

  async clearLease(id: string, owner: string): Promise<void> {
    await this.pool.query(
      `update pi_sessions
       set lease_owner = null, lease_expires_at = null
       where id = $1 and lease_owner = $2`,
      [id, owner],
    );
  }

  async markStatus(id: string, status: SessionStatus, now: Date = new Date()): Promise<void> {
    if (status === "deleted") {
      await this.pool.query(
        `update pi_sessions
         set status = $2, deleted_at = coalesce(deleted_at, $3)
         where id = $1`,
        [id, status, now],
      );
      return;
    }
    await this.pool.query("update pi_sessions set status = $2 where id = $1", [id, status]);
  }

  async addEvent(id: string, type: string, actor: string | null, detail?: unknown): Promise<void> {
    await this.pool.query(
      `insert into session_events (session_id, type, actor, detail)
       values ($1, $2, $3, $4::jsonb)`,
      [id, type, actor, detail === undefined ? null : JSON.stringify(detail)],
    );
  }

  async listActive(limit = 100): Promise<SessionRecord[]> {
    const result = await this.pool.query<SessionRow>(
      `select ${SESSION_COLUMNS} from pi_sessions
       where status = 'active'
       order by created_at desc
       limit $1`,
      [limit],
    );
    return result.rows.map(toRecord);
  }

  async listExpiredActive(now: Date = new Date(), limit = 100): Promise<SessionRecord[]> {
    const result = await this.pool.query<SessionRow>(
      `select ${SESSION_COLUMNS} from pi_sessions
       where status = 'active' and expires_at is not null and expires_at < $1
       order by expires_at asc
       limit $2`,
      [now, limit],
    );
    return result.rows.map(toRecord);
  }

  async listDeleted(limit = 500): Promise<SessionRecord[]> {
    const result = await this.pool.query<SessionRow>(
      `select ${SESSION_COLUMNS} from pi_sessions
       where status = 'deleted'
       order by deleted_at asc nulls last
       limit $1`,
      [limit],
    );
    return result.rows.map(toRecord);
  }

  async listAll(limit = 500): Promise<SessionRecord[]> {
    const result = await this.pool.query<SessionRow>(
      `select ${SESSION_COLUMNS} from pi_sessions
       order by created_at desc
       limit $1`,
      [limit],
    );
    return result.rows.map(toRecord);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export function createSessionStore(config: AppConfig, pool?: Pool): SessionStore {
  if (pool) return new PgSessionStore(pool);
  if (config.databaseUrl) {
    return new PgSessionStore(new Pool({ connectionString: config.databaseUrl }));
  }
  if (!config.db) {
    throw new Error("database configuration is missing");
  }
  return new PgSessionStore(
    new Pool({
      host: config.db.host,
      port: config.db.port,
      database: config.db.name,
      user: config.db.user,
      password: config.db.password,
    }),
  );
}
