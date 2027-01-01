import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { mapPool } from '@agy/plugin-utils';
import { getDefaultConfigPaths } from '../src/core/paths.mjs';
import {
  createEmptyProjectConversationSummary,
  parseAnnotationPbtxt,
  parseSqliteTimestampMs,
  computeConversationDiskBytes,
  loadProjectConversations,
  mapPool as reExportedMapPool,
} from '../src/core/conversations-store.mjs';
import { createTestSandbox, createConversationDb, writeAnnotationPbtxt } from './helpers.mjs';

test('conversations-store re-exports the shared mapPool implementation', () => {
  assert.equal(reExportedMapPool, mapPool);
});

test('getDefaultConfigPaths includes antigravityDir with env override', () => {
  const custom = getDefaultConfigPaths({
    AGY_PROJECTS_DIR: '/tmp/p',
    AGY_WORKTREES_DIR: '/tmp/w',
    AGY_ANTIGRAVITY_DIR: '/tmp/agy',
  });
  assert.equal(custom.antigravityDir, '/tmp/agy');
});

test('parseAnnotationPbtxt parses archived flag, archival_status_timestamp, and title', () => {
  const parsed = parseAnnotationPbtxt(
    'title:"Old Chat" archived:true archival_status_timestamp:{seconds:1791170518 nanos:678675000}',
  );
  assert.equal(parsed.archived, true);
  assert.equal(parsed.archivedAtMs, 1791170518678);
  assert.equal(parsed.title, 'Old Chat');

  const active = parseAnnotationPbtxt('title:"Active" last_user_view_time:{seconds:1796743293}');
  assert.equal(active.archived, false);
  assert.equal(active.archivedAtMs, null);
  assert.equal(active.title, 'Active');
});

test('parseSqliteTimestampMs parses SQLite microsecond UTC timestamps and returns null on invalid', () => {
  assert.equal(
    parseSqliteTimestampMs('2026-12-08 15:23:06.968228+00:00'),
    Date.parse('2026-12-08T15:23:06.968Z'),
  );
  assert.equal(parseSqliteTimestampMs(''), null);
  assert.equal(parseSqliteTimestampMs(null), null);
});

test('loadProjectConversations returns empty Map when DB is missing', async () => {
  const sandbox = await createTestSandbox();
  try {
    const map = await loadProjectConversations(sandbox.rootDir);
    assert.equal(map.size, 0);
  } finally {
    await sandbox.cleanup();
  }
});

test('loadProjectConversations aggregates active/archived counts, timestamps, descendant disk bytes, and survives cycles', async () => {
  const sandbox = await createTestSandbox();
  try {
    createConversationDb(
      sandbox.rootDir,
      [
        {
          conversation_id: 'c-active',
          project_id: 'proj-1',
          parent_conversation_id: '',
          title: 'Active chat',
          last_modified_time: '2026-12-08 12:00:00.000000+00:00',
          last_user_input_time: '2026-12-08 11:30:00.000000+00:00',
          status: 'CASCADE_RUN_STATUS_IDLE',
          not_fully_idle: 0,
        },
        {
          conversation_id: 'c-archived',
          project_id: 'proj-1',
          parent_conversation_id: '',
          title: 'Archived chat',
          last_modified_time: '2026-11-01 10:00:00.000000+00:00',
          last_user_input_time: '2026-11-01 09:00:00.000000+00:00',
          status: 'CASCADE_RUN_STATUS_IDLE',
          not_fully_idle: 0,
        },
        {
          conversation_id: 'c-sub-1',
          project_id: 'proj-1',
          parent_conversation_id: 'c-archived',
          title: 'Subagent',
          last_modified_time: '2026-11-01 10:01:00.000000+00:00',
          last_user_input_time: '',
          status: 'CASCADE_RUN_STATUS_IDLE',
          not_fully_idle: 0,
        },
        {
          conversation_id: 'c-purged-ghost',
          project_id: 'proj-1',
          parent_conversation_id: '',
          title: 'Already purged from disk',
          last_modified_time: '2026-10-01 00:00:00+00:00',
          last_user_input_time: '',
          status: 'CASCADE_RUN_STATUS_IDLE',
          not_fully_idle: 0,
        },
      ],
      [
        // Back-edge from c-sub-1 to c-archived so BFS traverses a cycle starting from top-level c-archived
        { conversation_id: 'c-archived', parent_id: 'c-sub-1' },
      ],
    );
    await writeAnnotationPbtxt(
      sandbox.rootDir,
      'c-archived',
      'title:"Archived chat" archived:true archival_status_timestamp:{seconds:1793527200 nanos:0}',
    );
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-active.db'),
      Buffer.alloc(100),
    );
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-archived.db'),
      Buffer.alloc(1000),
    );
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-sub-1.db'),
      Buffer.alloc(500),
    );
    await fs.mkdir(path.join(sandbox.rootDir, 'brain', 'c-archived'), { recursive: true });
    await fs.writeFile(
      path.join(sandbox.rootDir, 'brain', 'c-archived', 'note.md'),
      Buffer.alloc(250),
    );

    const map = await loadProjectConversations(sandbox.rootDir);
    const proj = map.get('proj-1');
    assert.ok(proj);
    assert.equal(proj.totalCount, 2);
    assert.equal(proj.activeCount, 1);
    assert.equal(proj.archivedCount, 1);
    assert.equal(proj.lastUpdatedMs, Date.parse('2026-12-08T12:00:00.000Z'));
    assert.equal(proj.lastPromptedMs, Date.parse('2026-12-08T11:30:00.000Z'));
    assert.equal(proj.archivedConversations.length, 1);
    assert.equal(proj.archivedConversations[0].id, 'c-archived');
    assert.equal(proj.archivedConversations[0].archivedAtMs, 1793527200000);
    assert.equal(proj.archivedConversations[0].subagentCount, 1);
    assert.deepEqual(proj.archivedConversations[0].descendantIds, ['c-sub-1']);
    assert.equal(proj.archivedConversations[0].isRunning, false);
    assert.ok(proj.archivedBytes >= 1750);
  } finally {
    await sandbox.cleanup();
  }
});

test('computeConversationDiskBytes sums all conversation artifacts, skips symlinks and ENOENT, and enforces containment', async () => {
  const sandbox = await createTestSandbox();
  try {
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.mkdir(path.join(sandbox.rootDir, 'annotations'), { recursive: true });
    await fs.mkdir(path.join(sandbox.rootDir, 'presence'), { recursive: true });
    await fs.mkdir(path.join(sandbox.rootDir, 'brain', 'conv-1', 'nested'), { recursive: true });

    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'conv-1.db'), Buffer.alloc(100));
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'conv-1.db-wal'),
      Buffer.alloc(25),
    );
    await fs.writeFile(path.join(sandbox.rootDir, 'annotations', 'conv-1.pbtxt'), Buffer.alloc(40));
    await fs.writeFile(path.join(sandbox.rootDir, 'presence', 'conv-1.lock'), Buffer.alloc(10));
    await fs.writeFile(
      path.join(sandbox.rootDir, 'brain', 'conv-1', 'nested', 'plan.md'),
      Buffer.alloc(60),
    );

    // Symlink inside brain should be skipped
    const outsideFile = path.join(sandbox.rootDir, 'outside.bin');
    await fs.writeFile(outsideFile, Buffer.alloc(5000));
    await fs.symlink(outsideFile, path.join(sandbox.rootDir, 'brain', 'conv-1', 'escape'));

    const bytes = await computeConversationDiskBytes(sandbox.rootDir, ['conv-1', 'nonexistent']);
    assert.equal(bytes, 235);

    await assert.rejects(
      () => computeConversationDiskBytes(sandbox.rootDir, ['../escape']),
      /Invalid conversation ID|PATH_OUTSIDE_ROOT/,
    );
  } finally {
    await sandbox.cleanup();
  }
});

test('loadProjectConversations marks archived conversation as running if root or descendant is running/not idle', async () => {
  const sandbox = await createTestSandbox();
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-arch-running',
        project_id: 'proj-run',
        parent_conversation_id: '',
        title: 'Running descendant',
        last_modified_time: '2026-12-01 10:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-arch-child',
        project_id: 'proj-run',
        parent_conversation_id: 'c-arch-running',
        title: 'Busy subagent',
        last_modified_time: '2026-12-01 10:05:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
      },
    ]);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-arch-running', 'archived:true');

    const map = await loadProjectConversations(sandbox.rootDir);
    const proj = map.get('proj-run');
    assert.ok(proj);
    assert.equal(proj.archivedConversations.length, 1);
    assert.equal(proj.archivedConversations[0].isRunning, true);
  } finally {
    await sandbox.cleanup();
  }
});

test('parseSqliteTimestampMs returns null for Go zero-value and pre-epoch timestamps', () => {
  assert.equal(parseSqliteTimestampMs('0001-01-01 00:00:00+00:00'), null);
  assert.equal(parseSqliteTimestampMs('0001-01-01T00:00:00Z'), null);
  assert.equal(parseSqliteTimestampMs('1970-01-01 00:00:00+00:00'), null);
});

test('parseAnnotationPbtxt ignores archived:true inside quoted title strings', () => {
  const parsed = parseAnnotationPbtxt(
    'title:"Fix archived: true bug" last_user_view_time:{seconds:1796743293}',
  );
  assert.equal(parsed.archived, false);
  assert.equal(parsed.archivedAtMs, null);
  assert.equal(parsed.title, 'Fix archived: true bug');
});

test('loadProjectConversations and computeConversationDiskBytes ignore internal and dangling symlinks', async () => {
  const sandbox = await createTestSandbox();
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-dangling',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Dangling',
        last_modified_time: '2026-12-08 12:00:00+00:00',
        last_user_input_time: '2026-12-08 12:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-internal-link',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Internal Symlink',
        last_modified_time: '2026-12-08 12:00:00+00:00',
        last_user_input_time: '2026-12-08 12:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-good',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Good',
        last_modified_time: '2026-12-08 12:00:00+00:00',
        last_user_input_time: '2026-12-08 12:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.mkdir(path.join(sandbox.rootDir, 'annotations'), { recursive: true });
    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'c-good.db'), Buffer.alloc(128));
    await fs.symlink(
      '/nonexistent/target/outside.db',
      path.join(sandbox.rootDir, 'conversations', 'c-dangling.db'),
    );
    await fs.symlink(
      '/nonexistent/target/outside.pbtxt',
      path.join(sandbox.rootDir, 'annotations', 'c-dangling.pbtxt'),
    );
    await fs.symlink(
      path.join(sandbox.rootDir, 'conversations', 'c-good.db'),
      path.join(sandbox.rootDir, 'conversations', 'c-internal-link.db'),
    );

    assert.equal(await computeConversationDiskBytes(sandbox.rootDir, ['c-internal-link']), 0);

    const map = await loadProjectConversations(sandbox.rootDir);
    const proj = map.get('proj-1');
    assert.ok(proj);
    assert.equal(proj.totalCount, 1);
    assert.equal(proj.activeCount, 1);
  } finally {
    await sandbox.cleanup();
  }
});

test('computeConversationDiskBytes works when antigravityDir itself is a symlink', async () => {
  const sandbox = await createTestSandbox();
  const linkDir = path.join(sandbox.rootDir, 'agy-link');
  const realDir = path.join(sandbox.rootDir, 'agy-real');
  try {
    await fs.mkdir(path.join(realDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(realDir, 'conversations', 'c-1.db'), Buffer.alloc(400));
    await fs.symlink(realDir, linkDir);

    const bytes = await computeConversationDiskBytes(linkDir, ['c-1']);
    assert.equal(bytes, 400);
  } finally {
    await sandbox.cleanup();
  }
});

test('createEmptyProjectConversationSummary returns fresh 7-field empty summary objects', () => {
  const first = createEmptyProjectConversationSummary();
  const second = createEmptyProjectConversationSummary();
  assert.deepEqual(first, {
    totalCount: 0,
    activeCount: 0,
    archivedCount: 0,
    archivedBytes: 0,
    lastUpdatedMs: null,
    lastPromptedMs: null,
    archivedConversations: [],
  });
  assert.notEqual(first, second);
  assert.notEqual(first.archivedConversations, second.archivedConversations);
});

test('loadProjectConversations returns empty Map without opening SQLite or indexing disk when projectIds is empty', async (t) => {
  const sandbox = await createTestSandbox();
  try {
    // Write a corrupt DB file that would fail if opened, plus a valid directory structure
    await fs.writeFile(path.join(sandbox.rootDir, 'conversation_summaries.db'), 'not-a-sqlite-db');
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });

    let readdirCalls = 0;
    const origReaddir = fs.readdir.bind(fs);
    t.mock.method(fs, 'readdir', async (targetPath, options) => {
      readdirCalls += 1;
      return origReaddir(targetPath, options);
    });

    const map = await loadProjectConversations(sandbox.rootDir, { projectIds: new Set() });
    assert.equal(map.size, 0);
    assert.equal(readdirCalls, 0);
  } finally {
    await sandbox.cleanup();
  }
});

test('loadProjectConversations filters by projectId/projectIds while resolving descendants with empty or differing project_id', async () => {
  const sandbox = await createTestSandbox();
  try {
    createConversationDb(
      sandbox.rootDir,
      [
        {
          conversation_id: 'c-p1-root',
          project_id: 'proj-1',
          parent_conversation_id: '',
          title: 'Proj 1 Root',
          last_modified_time: '2026-11-01 10:00:00+00:00',
          last_user_input_time: '2026-11-01 09:00:00+00:00',
          status: 'CASCADE_RUN_STATUS_IDLE',
          not_fully_idle: 0,
        },
        {
          conversation_id: 'c-p1-child-empty-proj',
          project_id: '',
          parent_conversation_id: 'c-p1-root',
          title: 'Child with empty project_id',
          last_modified_time: '2026-11-01 10:01:00+00:00',
          last_user_input_time: '',
          status: 'CASCADE_RUN_STATUS_IDLE',
          not_fully_idle: 0,
        },
        {
          conversation_id: 'c-p1-grandchild-edge',
          project_id: 'proj-other',
          parent_conversation_id: '',
          title: 'Grandchild linked via conversation_parents',
          last_modified_time: '2026-11-01 10:02:00+00:00',
          last_user_input_time: '',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          not_fully_idle: 1,
        },
        {
          conversation_id: 'c-p2-root',
          project_id: 'proj-2',
          parent_conversation_id: '',
          title: 'Proj 2 Root',
          last_modified_time: '2026-12-01 10:00:00+00:00',
          last_user_input_time: '',
          status: 'CASCADE_RUN_STATUS_IDLE',
          not_fully_idle: 0,
        },
      ],
      [{ conversation_id: 'c-p1-grandchild-edge', parent_id: 'c-p1-child-empty-proj' }],
    );

    await writeAnnotationPbtxt(sandbox.rootDir, 'c-p1-root', 'archived:true');
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-p1-root.db'),
      Buffer.alloc(300),
    );
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-p1-child-empty-proj.db'),
      Buffer.alloc(200),
    );
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-p1-grandchild-edge.db'),
      Buffer.alloc(100),
    );
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-p2-root.db'),
      Buffer.alloc(900),
    );

    const singleMap = await loadProjectConversations(sandbox.rootDir, { projectId: 'proj-1' });
    assert.deepEqual([...singleMap.keys()], ['proj-1']);
    const p1 = singleMap.get('proj-1');
    assert.ok(p1);
    assert.equal(p1.archivedConversations.length, 1);
    const archived = p1.archivedConversations[0];
    assert.deepEqual(archived.descendantIds.sort(), [
      'c-p1-child-empty-proj',
      'c-p1-grandchild-edge',
    ]);
    assert.equal(archived.subagentCount, 2);
    assert.equal(archived.isRunning, true);
    assert.ok(archived.diskBytes >= 600);

    const multiMap = await loadProjectConversations(sandbox.rootDir, {
      projectIds: new Set(['proj-1', 'proj-2']),
    });
    assert.deepEqual([...multiMap.keys()].sort(), ['proj-1', 'proj-2']);
  } finally {
    await sandbox.cleanup();
  }
});

test('loadProjectConversations handles missing conversation_parents table gracefully when filtered', async () => {
  const sandbox = await createTestSandbox();
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(sandbox.rootDir, 'conversation_summaries.db'));
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          project_id TEXT,
          parent_conversation_id TEXT,
          title TEXT,
          last_modified_time TEXT,
          last_user_input_time TEXT,
          status TEXT,
          not_fully_idle INTEGER
        );
      `);
      db.prepare(
        `INSERT INTO conversation_summaries VALUES ('c-root', 'proj-no-parents', '', 'Root', '2026-11-01 00:00:00+00:00', '', 'CASCADE_RUN_STATUS_IDLE', 0)`,
      ).run();
      db.prepare(
        `INSERT INTO conversation_summaries VALUES ('c-child', '', 'c-root', 'Child', '2026-11-01 00:01:00+00:00', '', 'CASCADE_RUN_STATUS_IDLE', 0)`,
      ).run();
    } finally {
      db.close();
    }

    await writeAnnotationPbtxt(sandbox.rootDir, 'c-root', 'archived:true');
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'c-root.db'), Buffer.alloc(128));

    const map = await loadProjectConversations(sandbox.rootDir, { projectId: 'proj-no-parents' });
    const proj = map.get('proj-no-parents');
    assert.ok(proj);
    assert.equal(proj.archivedCount, 1);
    assert.deepEqual(proj.archivedConversations[0].descendantIds, ['c-child']);
  } finally {
    await sandbox.cleanup();
  }
});

test('loadProjectConversations skips disk and brain traversal when measureDiskBytes is false', async (t) => {
  const sandbox = await createTestSandbox();
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-no-measure',
        project_id: 'proj-nm',
        parent_conversation_id: '',
        title: 'No Measure',
        last_modified_time: '2026-11-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-no-measure', 'archived:true');
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-no-measure.db'),
      Buffer.alloc(2048),
    );
    const brainDir = path.join(sandbox.rootDir, 'brain', 'c-no-measure');
    await fs.mkdir(brainDir, { recursive: true });
    await fs.writeFile(path.join(brainDir, 'plan.md'), Buffer.alloc(1024));

    let brainReaddirCalls = 0;
    const origReaddir = fs.readdir.bind(fs);
    t.mock.method(fs, 'readdir', async (targetPath, options) => {
      if (String(targetPath).startsWith(brainDir)) {
        brainReaddirCalls += 1;
      }
      return origReaddir(targetPath, options);
    });

    const map = await loadProjectConversations(sandbox.rootDir, {
      projectId: 'proj-nm',
      measureDiskBytes: false,
    });
    const proj = map.get('proj-nm');
    assert.ok(proj);
    assert.equal(proj.archivedCount, 1);
    assert.equal(proj.archivedBytes, 0);
    assert.equal(proj.archivedConversations[0].diskBytes, 0);
    assert.equal(brainReaddirCalls, 0);
  } finally {
    await sandbox.cleanup();
  }
});
