import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeOpencodeDb,
  collectOpencodeSubagentText,
  discoverOpencodeSessions,
  opencodeFilePath,
  opencodeStat,
  readOpencodeSession,
  serializeOpencodeSession,
  sessionIdFromPath,
} from './opencode';
import { firstPrompt, customTitle, extractMessages } from '../parser';
import { readSessionLines } from '../session-io';
import { extractCommands } from '../extract-commands';
import { extractErrors } from '../extract-errors';
import { extractFiles, extractFilesRead } from '../extract-files';
import { parseOpencode } from '../report/parsers/opencode';
import { compactTranscript } from '../vault/compact';
import type { JsonValue } from '../extract-util';

const j = (o: JsonValue): string => JSON.stringify(o);

let tmp: string;
let priorDb: string | undefined;

/** OpenCode 2 tables with the column names of its `session/sql.ts`, limited to what Pacifico reads. */
function createV2Tables(db: Database, withParts: boolean): void {
  db.run(
    'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)',
  );
  db.run(
    'CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)',
  );
  if (withParts)
    db.run(
      'CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))',
    );
}

function insertSession(db: Database, id: string, parent: string | null, title: string, time: number): void {
  db.query(
    "INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'p1', ?, 'slug', '/repo/v2', ?, '2.4.0', ?, ?)",
  ).run(id, parent, title, time, time + 100);
}

function insertMessage(db: Database, id: string, session: string, type: string, seq: number, data: JsonValue): void {
  db.query(
    'INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, session, type, seq, 5000 - seq, 5000 - seq, j(data));
}

function insertPart(db: Database, message: string, session: string, ordinal: number, data: JsonValue): void {
  db.query(
    'INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, NULL, 6000, 6000, ?)',
  ).run(message, session, ordinal, String((data as { type: string }).type), j(data));
}

const assistant = (content: JsonValue[]): JsonValue => ({
  agent: 'build',
  model: { id: 'gpt-6', providerID: 'openai' },
  content,
  cost: 0.02,
  tokens: { input: 40, output: 20, reasoning: 5, cache: { read: 7, write: 3 } },
  time: { created: 4000, completed: 4100 },
});

/** An OpenCode 2.4 database with no legacy tables. */
function buildV2Db(path: string): void {
  const db = new Database(path);
  createV2Tables(db, true);
  insertSession(db, 'ses_v2', null, 'Port the scheduler', 4000);
  // Timestamps run backwards so ordering by seq is observable.
  insertMessage(db, 'msg_1', 'ses_v2', 'model-switched', 1, { model: { id: 'gpt-6', providerID: 'openai' } });
  insertMessage(db, 'msg_2', 'ses_v2', 'user', 2, { text: 'port the scheduler quillbeam', time: { created: 1 } });
  // A 2.3 store kept assistant content inline; 2.4 leaves it empty and writes session_part rows.
  insertMessage(
    db,
    'msg_3',
    'ses_v2',
    'assistant',
    3,
    assistant([{ type: 'text', text: 'inline content is stale when parts exist' }]),
  );
  insertPart(db, 'msg_3', 'ses_v2', 0, { type: 'reasoning', text: 'weighing cron parsers' });
  insertPart(db, 'msg_3', 'ses_v2', 1, { type: 'text', text: 'Ported the scheduler' });
  insertPart(db, 'msg_3', 'ses_v2', 2, {
    type: 'tool',
    id: 'call_1',
    name: 'shell',
    state: { status: 'completed', input: { command: 'bun test' }, content: [{ type: 'text', text: '12 pass' }] },
    time: { created: 4010 },
  });
  insertPart(db, 'msg_3', 'ses_v2', 3, {
    type: 'tool',
    id: 'call_2',
    name: 'edit',
    state: { status: 'completed', input: { path: '/repo/v2/cron.ts' }, content: [{ type: 'text', text: 'Edited' }] },
    time: { created: 4020 },
  });
  insertPart(db, 'msg_3', 'ses_v2', 4, {
    type: 'tool',
    id: 'call_3',
    name: 'read',
    state: { status: 'error', input: { path: '/repo/v2/missing.ts' }, error: { message: 'file not found zentrax' } },
    time: { created: 4030 },
  });
  insertPart(db, 'msg_3', 'ses_v2', 5, {
    type: 'tool',
    id: 'call_4',
    name: 'patch',
    state: {
      status: 'completed',
      input: { patchText: '*** Begin Patch\n*** Add File: /repo/v2/jobs.ts\n+x\n*** End Patch' },
      content: [{ type: 'text', text: 'Applied' }],
    },
    time: { created: 4040 },
  });
  insertMessage(db, 'msg_4', 'ses_v2', 'shell', 4, { shellID: 'sh_1', command: 'ls', status: 'completed' });
  insertMessage(db, 'msg_5', 'ses_v2', 'compaction', 5, {
    status: 'completed',
    reason: 'auto',
    summary: 'compaction summary glimmerfen',
  });
  insertMessage(db, 'msg_6', 'ses_v2', 'idle', 6, { outcome: 'succeeded' });

  insertSession(db, 'ses_v2_child', 'ses_v2', 'Explore', 4200);
  insertMessage(db, 'msg_c1', 'ses_v2_child', 'user', 1, { text: 'child prompt brambleton' });
  db.close();
}

/** A legacy database whose session OpenCode 2.3 migrated, then continued with inline v2 content. */
function buildMigratedDb(path: string): void {
  const db = new Database(path);
  db.run(
    'CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)',
  );
  db.run('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
  db.run('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)');
  db.query("INSERT INTO session VALUES ('ses_shared', 'p1', NULL, '/repo/v2', 'Old title', 1000, 2000)").run();
  db.query('INSERT INTO message VALUES (?, ?, ?, ?)').run(
    'msg_old_u',
    'ses_shared',
    1100,
    j({ role: 'user', time: { created: 1100 } }),
  );
  db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(
    'prt_1',
    'msg_old_u',
    'ses_shared',
    1100,
    j({ type: 'text', text: 'legacy prompt' }),
  );
  db.query('INSERT INTO message VALUES (?, ?, ?, ?)').run(
    'msg_old_a',
    'ses_shared',
    1200,
    j({
      role: 'assistant',
      modelID: 'claude-opus-4-6',
      providerID: 'anthropic',
      tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1200, completed: 1300 },
    }),
  );
  db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(
    'prt_2',
    'msg_old_a',
    'ses_shared',
    1200,
    j({ type: 'text', text: 'legacy answer' }),
  );
  // The migration drops patch parts; the legacy rows keep them.
  db.query('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(
    'prt_3',
    'msg_old_a',
    'ses_shared',
    1201,
    j({ type: 'patch', files: ['/repo/v2/legacy.ts'] }),
  );

  createV2Tables(db, false);
  insertSession(db, 'ses_shared', null, 'Renamed after migration', 1000);
  insertMessage(db, 'msg_old_u', 'ses_shared', 'user', 1, { text: 'legacy prompt' });
  insertMessage(db, 'msg_old_a', 'ses_shared', 'assistant', 2, {
    agent: 'build',
    model: { id: 'claude-opus-4-6', providerID: 'anthropic' },
    content: [{ type: 'text', text: 'legacy answer' }],
    tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1200, completed: 1300 },
  });
  insertMessage(db, 'msg_new_u', 'ses_shared', 'user', 3, { text: 'follow-up after migration' });
  insertMessage(db, 'msg_new_a', 'ses_shared', 'assistant', 4, assistant([{ type: 'text', text: 'new answer' }]));
  db.close();
}

function useDb(path: string): void {
  closeOpencodeDb();
  process.env.SESSIONS_OPENCODE_DB = path;
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'pacifico-opencode-v2-'));
  priorDb = process.env.SESSIONS_OPENCODE_DB;
  buildV2Db(join(tmp, 'v2.db'));
  buildMigratedDb(join(tmp, 'migrated.db'));
});

afterAll(() => {
  closeOpencodeDb();
  if (priorDb === undefined) delete process.env.SESSIONS_OPENCODE_DB;
  else process.env.SESSIONS_OPENCODE_DB = priorDb;
  rmSync(tmp, { recursive: true, force: true });
});

describe('OpenCode 2 sessions', () => {
  test('discovers sessions in a database without legacy tables', () => {
    useDb(join(tmp, 'v2.db'));
    expect(discoverOpencodeSessions().map((s) => sessionIdFromPath(s.path))).toEqual(['ses_v2', 'ses_v2_child']);
  });

  test('projects turns in seq order and reads session_part content over inline content', () => {
    useDb(join(tmp, 'v2.db'));
    const lines = readOpencodeSession(opencodeFilePath('ses_v2'));
    expect(firstPrompt(lines, 'opencode')).toBe('port the scheduler quillbeam');
    expect(customTitle(lines)).toBe('Port the scheduler');
    const messages = extractMessages(lines);
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'port the scheduler quillbeam'],
      ['assistant', 'Ported the scheduler'],
    ]);
  });

  test('extractors read renamed tools, path arguments and structured errors', () => {
    useDb(join(tmp, 'v2.db'));
    const lines = readOpencodeSession(opencodeFilePath('ses_v2'));
    expect(extractCommands(lines, 'opencode')).toEqual(['bun test']);
    expect(extractFiles(lines, 'opencode')).toEqual(['/repo/v2/cron.ts', '/repo/v2/jobs.ts']);
    expect(extractFilesRead(lines, 'opencode')).toEqual(['/repo/v2/missing.ts']);
    expect(extractErrors(lines, 'opencode').messages).toEqual(['file not found zentrax']);
  });

  test('collects child user text for parent recall', () => {
    useDb(join(tmp, 'v2.db'));
    expect(collectOpencodeSubagentText(opencodeFilePath('ses_v2'))).toBe('child prompt brambleton');
    const child = JSON.parse(readOpencodeSession(opencodeFilePath('ses_v2_child'))[0]!);
    expect(child.session.parent_id).toBe('ses_v2');
  });

  test('a new session_part row changes the session stamp', () => {
    const path = join(tmp, 'stamp.db');
    buildV2Db(path);
    useDb(path);
    const before = opencodeStat(opencodeFilePath('ses_v2'));
    const writer = new Database(path);
    try {
      insertPart(writer, 'msg_3', 'ses_v2', 6, { type: 'text', text: 'streamed later' });
    } finally {
      writer.close();
    }
    expect(opencodeStat(opencodeFilePath('ses_v2'))).not.toEqual(before);
    expect(opencodeStat(opencodeFilePath('ses_absent'))).toBeNull();
  });

  test('archive compaction keeps message rows the projection does not read', () => {
    useDb(join(tmp, 'v2.db'));
    const compacted = compactTranscript(serializeOpencodeSession(opencodeFilePath('ses_v2')), 'opencode')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    const retained = compacted.find((record) => record.type === 'unclassified_source_records');
    expect(retained.parts.map((row: { type: string }) => row.type)).toEqual(['shell', 'compaction']);
    expect(compacted.find((record) => record.type === 'pacifico_summary').tokens).toMatchObject({
      input: 40,
      output: 25,
    });
  });

  test('usage reports read OpenCode 2 assistant rows', async () => {
    const events = await parseOpencode(join(tmp, 'v2.db'));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      provider: 'openai',
      model: 'gpt-6',
      sessionId: 'ses_v2',
      projectPath: '/repo/v2',
      tokens: { input: 40, output: 25, cacheRead: 7, cacheWrite: 3 },
      costUSD: 0.02,
    });
  });
});

describe('sessions in both schemas', () => {
  test('are discovered once', () => {
    useDb(join(tmp, 'migrated.db'));
    expect(discoverOpencodeSessions().map((s) => sessionIdFromPath(s.path))).toEqual(['ses_shared']);
  });

  test('keep legacy turns and append turns written after migration', () => {
    useDb(join(tmp, 'migrated.db'));
    const lines = readOpencodeSession(opencodeFilePath('ses_shared'));
    expect(lines.filter((line) => JSON.parse(line).type === 'source_records')).toHaveLength(2);
    expect(customTitle(lines)).toBe('Renamed after migration');
    expect(extractMessages(lines).map((m) => m.text)).toEqual([
      'legacy prompt',
      'legacy answer',
      'follow-up after migration',
      'new answer',
    ]);
    expect(extractFiles(lines, 'opencode')).toEqual(['/repo/v2/legacy.ts']);
  });

  test('count a migrated assistant message once in usage', async () => {
    const report = await parseOpencode(join(tmp, 'migrated.db'));
    expect(report.map((e) => e.model)).toEqual(['claude-opus-4-6', 'gpt-6']);
    useDb(join(tmp, 'migrated.db'));
    const compacted = compactTranscript(serializeOpencodeSession(opencodeFilePath('ses_shared')), 'opencode')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(compacted.find((record) => record.type === 'pacifico_summary').tokens).toMatchObject({
      input: 140,
      output: 75,
    });
  });
});

test('search finds OpenCode 2 sessions and recovers them from the archive', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pacifico-opencode-v2-search-'));
  const environment = {
    SESSIONS_OPENCODE_DB: join(root, 'opencode.db'),
    SESSIONS_CACHE_DIR: join(root, 'cache'),
    SESSIONS_ARCHIVE_DIR: join(root, 'archive'),
    SESSIONS_NATIVE_HOME: root,
    SESSIONS_CLAUDE_DIR: join(root, 'claude'),
    SESSIONS_CODEX_DIR: join(root, 'codex'),
    SESSIONS_CODEX_ARCHIVED_DIR: join(root, 'codex-archived'),
    SESSIONS_CURSOR_DIR: join(root, 'cursor'),
    SESSIONS_ANTIGRAVITY_DIR: join(root, 'gemini'),
  };
  const prior = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  const cache = await import('../cache');
  Object.assign(process.env, environment);
  cache.closeDb();
  closeOpencodeDb();
  try {
    buildV2Db(environment.SESSIONS_OPENCODE_DB);
    const results = await cache.searchSessions('quillbeam');
    expect(results.map((row) => [row.sessionId, row.tool, row.cwd])).toEqual([['ses_v2', 'opencode', '/repo/v2']]);
    expect((await cache.searchSessions('brambleton')).map((row) => row.sessionId).sort()).toEqual([
      'ses_v2',
      'ses_v2_child',
    ]);

    // After the database disappears, the compacted archive is the only copy.
    const original = readSessionLines(results[0]!.filePath, 'opencode');
    closeOpencodeDb();
    rmSync(environment.SESSIONS_OPENCODE_DB);
    cache.closeDb();
    cache.clearCache();
    const recovered = await cache.searchSessions('quillbeam');
    expect(recovered.map((row) => row.sessionId)).toEqual(['ses_v2']);
    expect(readSessionLines(recovered[0]!.filePath, 'opencode')).toEqual(original);
    expect(extractCommands(original, 'opencode')).toEqual(['bun test']);
  } finally {
    cache.closeDb();
    closeOpencodeDb();
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
