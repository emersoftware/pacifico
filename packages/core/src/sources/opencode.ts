import { buildContent, buildV2Content, isoTime } from './opencode-content';
import {
  discoverLegacyOpencode,
  isLegacyOpencodePath,
  readLegacyOpencode,
  statLegacyOpencode,
} from './opencode-legacy';
import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { getHome } from '../paths';
import { join, dirname, basename } from 'node:path';
import { type Tool } from '../types';
import { tryParse, asJsonObject, asJsonNumber, type JsonObject } from '../extract-util';

// OpenCode stores sessions in a single SQLite database (it migrated off the old
// file-per-session `storage/` layout). Everything else in this codebase reads one
// JSONL file per session into `lines: string[]`; this module bridges that gap by
// synthesizing an equivalent `lines[]` from the DB's legacy session/message/part
// tables and the OpenCode 2 session_v2/session_message/session_part tables,
// so the parser and extractors treat OpenCode like any other tool. Env override
// keeps tests hermetic (they point at a temp fixture DB), matching SESSIONS_*_DIR.

/** Absolute path to the OpenCode SQLite DB, honoring SESSIONS_OPENCODE_DB. I.e. ~/.local/share/opencode/opencode.db */
export function getOpencodeDbPath(): string {
  return process.env.SESSIONS_OPENCODE_DB || join(getHome(), '.local/share/opencode/opencode.db');
}

/** Synthetic file_path for a session: join(dbPath, sessionId) so dirname===dbPath and basename===sessionId. */
export function opencodeFilePath(sessionId: string): string {
  return join(getOpencodeDbPath(), sessionId);
}

/** Whether a stored file_path denotes an OpenCode session (its parent dir is the DB file). */
export function isOpencodePath(filePath: string): boolean {
  return dirname(filePath) === getOpencodeDbPath() || isLegacyOpencodePath(filePath, getOpencodeDbPath());
}

/** The `ses_…` id embedded in a synthetic OpenCode file_path. I.e. basename of join(dbPath, id). */
export function sessionIdFromPath(filePath: string): string {
  return basename(filePath);
}

let _conn: { path: string; db: Database } | null = null;

/** Cached read-only DB handle for the current db path, or null if the DB is absent/unreadable.
 *  Re-checks existence even on a cache hit so a DB deleted mid-process (e.g. under a
 *  long-running MCP server) stops serving stale sessions instead of riding the open inode. */
function db(): Database | null {
  const path = getOpencodeDbPath();
  if (_conn && _conn.path === path && existsSync(path)) return _conn.db;
  closeOpencodeDb();
  if (!existsSync(path)) return null;
  try {
    // Read-only so we never contend with a running OpenCode's write lock (WAL mode).
    const opened = new Database(path, { readonly: true });
    opened.run('PRAGMA busy_timeout=5000');
    _conn = { path, db: opened };
    return opened;
  } catch {
    return null;
  }
}

/** Close and drop the cached DB handle so the next call reopens against getOpencodeDbPath(). Idempotent. */
export function closeOpencodeDb(): void {
  try {
    _conn?.db.close();
  } catch {}
  _conn = null;
}

/** A discovered session as a synthetic file path (OpenCode keeps a DB, not files). */
interface DiscoveredSession {
  path: string;
  tool: Tool;
}

/**
 * Session tables present in the database. OpenCode 2 writes `session_v2` and
 * `session_message`, and since 2.4 keeps assistant content in `session_part`.
 * Its migration copies legacy sessions with the same session and message IDs but
 * drops some legacy parts, and leaves the legacy `session`/`message`/`part` rows
 * in place. A session can therefore exist in both schemas.
 */
interface OpencodeTables {
  legacy: boolean;
  v2: boolean;
  v2Parts: boolean;
}

function tablesOf(d: Database): OpencodeTables {
  const names = new Set(
    d
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  return {
    legacy: names.has('session') && names.has('message') && names.has('part'),
    v2: names.has('session_v2') && names.has('session_message'),
    v2Parts: names.has('session_part'),
  };
}

/** Discover every native session; child snapshots retain their parent_id in source records. */
export function discoverOpencodeSessions(): DiscoveredSession[] {
  const legacy = discoverLegacyOpencode(getOpencodeDbPath());
  const d = db();
  if (!d) return legacy;
  try {
    const tables = tablesOf(d);
    const selects = [tables.legacy && 'SELECT id FROM session', tables.v2 && 'SELECT id FROM session_v2'];
    const sql = selects.filter(Boolean).join(' UNION ');
    const rows = sql ? d.query<{ id: string }, []>(`${sql} ORDER BY id`).all() : [];
    return [...rows.map((r) => ({ path: opencodeFilePath(r.id), tool: 'opencode' as const })), ...legacy];
  } catch {
    return legacy;
  }
}

/** Include database/WAL changes because parts can change without a session timestamp update. */
export function opencodeStat(filePath: string): { mtimeMs: number; size: number } | null {
  if (isLegacyOpencodePath(filePath, getOpencodeDbPath())) return statLegacyOpencode(filePath);
  const d = db();
  if (!d) return null;
  const id = sessionIdFromPath(filePath);
  try {
    const tables = tablesOf(d);
    const stamps = [
      tables.legacy &&
        'SELECT time_updated, (SELECT COUNT(*) FROM message WHERE session_id = ?1) AS c FROM session WHERE id = ?1',
      tables.v2 &&
        `SELECT time_updated, (SELECT COUNT(*) FROM session_message WHERE session_id = ?1)${
          tables.v2Parts ? ' + (SELECT COUNT(*) FROM session_part WHERE session_id = ?1)' : ''
        } AS c FROM session_v2 WHERE id = ?1`,
    ].flatMap((sql) => (sql ? d.query<{ time_updated: number; c: number }, [string]>(sql).all(id) : []));
    if (stamps.length === 0) return null;
    let mtimeMs = Math.max(...stamps.map((row) => row.time_updated));
    let size = stamps.reduce((sum, row) => sum + row.c, 0);
    for (const path of [getOpencodeDbPath(), getOpencodeDbPath() + '-wal']) {
      try {
        const stat = statSync(path);
        mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
        size += stat.size;
      } catch {}
    }
    return { mtimeMs, size };
  } catch {
    return null;
  }
}

/**
 * Reconstruct a session as JSONL-style `lines[]` built entirely from shapes the
 * shared parser already understands: a `session` line carrying the cwd,
 * an optional `custom-title` line, then one `message` line per turn whose
 * `message.content[]` mixes text, thinking, tool, and patch blocks (the generic
 * shared `type:'message'` shape).
 */
export function readOpencodeSession(filePath: string): string[] {
  if (isLegacyOpencodePath(filePath, getOpencodeDbPath())) return readLegacyOpencode(filePath);
  const d = db();
  if (!d) return [];
  return d.transaction(() => readSessionSnapshot(d, sessionIdFromPath(filePath)))();
}

/** Columns read from both `session` and `session_v2`. */
interface SessionRow {
  directory: string;
  title: string | null;
  time_created: number;
}

/** Complete native rows for one session in one schema. */
interface SchemaRows {
  session: SessionRow & Record<string, unknown>;
  messages: ({ id: string; time_created: number; data: string } & Record<string, unknown>)[];
  parts: ({ message_id: string; data: string } & Record<string, unknown>)[];
}

function legacyRows(d: Database, id: string): SchemaRows | null {
  const session = d.query<SchemaRows['session'], [string]>('SELECT * FROM session WHERE id = ?').get(id);
  if (!session) return null;
  return {
    session,
    messages: d
      .query<SchemaRows['messages'][number], [string]>(
        'SELECT * FROM message WHERE session_id = ? ORDER BY time_created, id',
      )
      .all(id),
    parts: d
      .query<SchemaRows['parts'][number], [string]>('SELECT * FROM part WHERE session_id = ? ORDER BY time_created, id')
      .all(id),
  };
}

function v2Rows(d: Database, id: string, tables: OpencodeTables): SchemaRows | null {
  const session = d.query<SchemaRows['session'], [string]>('SELECT * FROM session_v2 WHERE id = ?').get(id);
  if (!session) return null;
  return {
    session,
    messages: d
      .query<SchemaRows['messages'][number], [string]>(
        'SELECT * FROM session_message WHERE session_id = ? ORDER BY seq',
      )
      .all(id),
    parts: tables.v2Parts
      ? d
          .query<SchemaRows['parts'][number], [string]>(
            'SELECT * FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal',
          )
          .all(id)
      : [],
  };
}

function readSessionSnapshot(d: Database, id: string): string[] {
  const tables = tablesOf(d);
  const legacy = tables.legacy ? legacyRows(d, id) : null;
  const v2 = tables.v2 ? v2Rows(d, id, tables) : null;
  // The live title and directory are in session_v2 once a session has migrated.
  const session = v2?.session ?? legacy?.session;
  if (!session) return [];

  const lines: string[] = [];
  // Keep exact JSON column strings and row metadata, including unknown parts.
  // These records are archival evidence, separate from the searchable projection.
  if (legacy) lines.push(JSON.stringify({ type: 'source_records', source: 'opencode', ...legacy }));
  if (v2) lines.push(JSON.stringify({ type: 'source_records', source: 'opencode', format: 'session-v2', ...v2 }));
  lines.push(
    JSON.stringify({
      type: 'session',
      sessionId: id,
      subagentText: collectOpencodeSubagentText(opencodeFilePath(id)),
      cwd: session.directory,
      timestamp: isoTime((legacy?.session ?? session).time_created),
    }),
  );
  // Skip OpenCode's auto-generated "New session - <date>" placeholder; a real,
  // summarized title becomes a custom-title (reused by display/context as the intent).
  if (session.title && !session.title.startsWith('New session')) {
    lines.push(JSON.stringify({ type: 'custom-title', customTitle: session.title }));
  }

  // Legacy rows keep the parts the v2 migration drops, and their message numbering
  // is already archived. Version 2 contributes only the turns written after migration.
  const legacyMessageIds = new Set(legacy?.messages.map((m) => m.id));
  if (legacy) {
    const partsByMessage = groupParts(legacy.parts);
    for (const m of legacy.messages) {
      const md = tryParse(m.data);
      const role = md?.role === 'assistant' ? 'assistant' : 'user';
      const ts = isoTime(asJsonNumber(asJsonObject(md?.time)?.created) ?? legacy.session.time_created);
      pushMessage(lines, ts, role, buildContent(partsByMessage.get(m.id) ?? []));
    }
  }
  if (v2) {
    const partsByMessage = groupParts(v2.parts);
    for (const m of v2.messages) {
      if (legacyMessageIds.has(m.id)) continue;
      const md = tryParse(m.data);
      const ts = isoTime(m.time_created);
      if (m.type === 'user') pushMessage(lines, ts, 'user', buildContent([{ type: 'text', text: md?.text ?? null }]));
      else if (m.type === 'assistant') {
        // OpenCode 2.4 moved assistant content from data.content into session_part rows.
        const inline: JsonObject[] = Array.isArray(md?.content)
          ? md.content.flatMap((c) => {
              const block = asJsonObject(c);
              return block ? [block] : [];
            })
          : [];
        pushMessage(lines, ts, 'assistant', buildV2Content(partsByMessage.get(m.id) ?? inline));
      }
    }
  }

  return lines;
}

/** A turn with no renderable content (e.g. a synthetic or empty turn) is not a message. */
function pushMessage(lines: string[], timestamp: string, role: 'user' | 'assistant', content: JsonObject[]): void {
  if (content.length > 0) lines.push(JSON.stringify({ type: 'message', timestamp, message: { role, content } }));
}

/**
 * Serialize an OpenCode session to the normalized JSONL text the vault archives.
 *
 * The export contains source rows as well as the searchable message projection.
 * Reads share one SQLite transaction so both describe the same committed state.
 * Empty string means the native session is no longer present.
 */
export function serializeOpencodeSession(filePath: string): string {
  return readOpencodeSession(filePath).join('\n');
}

/** Genuine user text across a session's subagent (child) sessions, for parent-session search recall. */
export function collectOpencodeSubagentText(filePath: string): string {
  const d = db();
  if (!d) return '';
  const id = sessionIdFromPath(filePath);
  try {
    const tables = tablesOf(d);
    const legacy = tables.legacy
      ? d
          .query<{ id: string; text: string | null }, [string]>(
            `SELECT m.id, json_extract(p.data, '$.text') AS text
             FROM part p JOIN message m ON m.id = p.message_id
             WHERE p.session_id IN (SELECT id FROM session WHERE parent_id = ?)
               AND json_extract(p.data, '$.type') = 'text'
               AND json_extract(m.data, '$.role') = 'user'
             ORDER BY p.session_id, p.time_created, p.id`,
          )
          .all(id)
      : [];
    const legacyIds = new Set(legacy.map((row) => row.id));
    const v2 = tables.v2
      ? d
          .query<{ id: string; text: string | null }, [string]>(
            `SELECT id, json_extract(data, '$.text') AS text FROM session_message
             WHERE session_id IN (SELECT id FROM session_v2 WHERE parent_id = ?) AND type = 'user'
             ORDER BY session_id, seq`,
          )
          .all(id)
          .filter((row) => !legacyIds.has(row.id))
      : [];
    return [...legacy, ...v2]
      .map((r) => r.text)
      .filter((t) => t !== null && t.length > 0)
      .join('\n');
  } catch {
    return '';
  }
}

// --- helpers ---

/** Parts grouped by message id, preserving the query order. */
function groupParts(rows: SchemaRows['parts']): Map<string, JsonObject[]> {
  const byMessage = new Map<string, JsonObject[]>();
  for (const r of rows) {
    const parsed = tryParse(r.data);
    if (!parsed) continue;
    const list = byMessage.get(r.message_id) ?? [];
    list.push(parsed);
    byMessage.set(r.message_id, list);
  }
  return byMessage;
}
