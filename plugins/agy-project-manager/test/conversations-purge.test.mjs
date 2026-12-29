import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeCutoffMs,
  deleteConversationViaService,
  deleteConversationFiles,
  purgeArchivedConversations,
} from '../src/core/conversations-purge.mjs';
import { loadProjectConversations } from '../src/core/conversations-store.mjs';
import { createTestSandbox, createConversationDb, writeAnnotationPbtxt } from './helpers.mjs';

test('computeCutoffMs calculates days, weeks, and months accurately and rejects invalid inputs', () => {
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  assert.equal(computeCutoffMs(7, 'days', now), now - 7 * 86_400_000);
  assert.equal(computeCutoffMs(2, 'weeks', now), now - 14 * 86_400_000);
  assert.equal(computeCutoffMs(1, 'months', now), now - 30 * 86_400_000);
  assert.throws(() => computeCutoffMs(0, 'days', now));
  assert.throws(() => computeCutoffMs(3651, 'days', now));
  assert.throws(() => computeCutoffMs(1.5, 'days', now));
  assert.throws(() => computeCutoffMs(1, 'years', now));
});

test('deleteConversationViaService follows decision table for missing creds, 2xx, 4xx/5xx, and network errors', async () => {
  const missingCreds = await deleteConversationViaService('c-1', {});
  assert.equal(missingCreds.ok, false);
  assert.equal(missingCreds.fallbackAllowed, true);
  assert.equal(missingCreds.error, 'LS_UNAVAILABLE');

  const invalidId = await deleteConversationViaService('../evil', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
  });
  assert.equal(invalidId.ok, false);
  assert.equal(invalidId.fallbackAllowed, false);

  let capturedUrl = '';
  let capturedInit = null;
  const okRes = await deleteConversationViaService('c-1', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'secret-tok',
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.fallbackAllowed, false);
  assert.equal(
    capturedUrl,
    'http://127.0.0.1:9999/product.v1.ConversationService/DeleteConversation',
  );
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.headers['Content-Type'], 'application/json');
  assert.equal(capturedInit.headers['Connect-Protocol-Version'], '1');
  assert.equal(capturedInit.headers['x-antigravity-csrf-token'], 'secret-tok');
  assert.deepEqual(JSON.parse(capturedInit.body), { conversationId: 'c-1' });

  const errStatus = await deleteConversationViaService('c-1', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.equal(errStatus.ok, false);
  assert.equal(errStatus.fallbackAllowed, true);

  const netErr = await deleteConversationViaService('c-1', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.fallbackAllowed, true);
  assert.match(netErr.error, /ECONNREFUSED/);
});

test('deleteConversationFiles rejects path traversal IDs without deleting outside antigravityDir', async () => {
  const sandbox = await createTestSandbox();
  try {
    const outsideFile = path.join(sandbox.rootDir, 'keep.txt');
    await fs.writeFile(outsideFile, 'safe', 'utf8');

    const res = await deleteConversationFiles(sandbox.rootDir, [
      '../escape',
      'nested/id',
      '..',
      '.',
    ]);
    assert.equal(res.deletedPaths.length, 0);
    assert.equal(res.errors.length, 4);
    await fs.access(outsideFile);
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations respects cutoff, skips running conversations, supports dryRun, prefers service, and falls back to disk', async () => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  const recentSec = Math.floor((now - 5 * 86_400_000) / 1000);
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-old',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Old archived',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '2026-10-01 00:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-old-sub',
        project_id: 'proj-1',
        parent_conversation_id: 'c-old',
        title: 'Old subagent',
        last_modified_time: '2026-10-01 00:01:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-old-running',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Running archived',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
      },
      {
        conversation_id: 'c-recent',
        project_id: 'proj-1',
        parent_conversation_id: '',
        title: 'Recent archived',
        last_modified_time: '2026-12-03 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(
      sandbox.rootDir,
      'c-old',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );
    await writeAnnotationPbtxt(
      sandbox.rootDir,
      'c-old-running',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );
    await writeAnnotationPbtxt(
      sandbox.rootDir,
      'c-recent',
      `archived:true archival_status_timestamp:{seconds:${recentSec} nanos:0}`,
    );
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'c-old.db'), Buffer.alloc(2048));
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-old-sub.db'),
      Buffer.alloc(1024),
    );
    await fs.mkdir(path.join(sandbox.rootDir, 'brain', 'c-old'), { recursive: true });
    await fs.writeFile(path.join(sandbox.rootDir, 'brain', 'c-old', 'a.md'), Buffer.alloc(512));

    // 1. Dry run
    const dry = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      { projectId: 'proj-1', amount: 30, unit: 'days', dryRun: true, nowMs: now, env: {} },
    );
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.matchedCount, 1);
    assert.equal(dry.skippedRunningCount, 1);
    assert.equal(dry.deletedCount, 0);
    assert.equal(dry.method, 'none');
    assert.ok(dry.matchedBytes >= 3584);

    // 2. Service path when env vars present
    const calls = [];
    const svcRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      {
        projectId: 'proj-1',
        amount: 30,
        unit: 'days',
        dryRun: false,
        nowMs: now,
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
        fetchImpl: async (url, init) => {
          calls.push({ url, body: JSON.parse(init.body) });
          return { ok: true, status: 200 };
        },
      },
    );
    assert.equal(svcRes.ok, true);
    assert.equal(svcRes.method, 'service');
    assert.equal(svcRes.deletedCount, 1);
    assert.ok(svcRes.freedBytes >= 3584);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.conversationId, 'c-old');

    // 3. Disk fallback when LS env vars absent
    const diskRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      { projectId: 'proj-1', amount: 30, unit: 'days', dryRun: false, nowMs: now, env: {} },
    );
    assert.equal(diskRes.ok, true);
    assert.equal(diskRes.method, 'disk');
    assert.equal(diskRes.deletedCount, 1);
    assert.ok(diskRes.freedBytes >= 3584);
    await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'conversations', 'c-old.db')));
    await assert.rejects(() =>
      fs.stat(path.join(sandbox.rootDir, 'conversations', 'c-old-sub.db')),
    );
    await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'brain', 'c-old')));
    // conversation_summaries.db remains intact, and reloading omits the purged conversation
    const dbStat = await fs.stat(path.join(sandbox.rootDir, 'conversation_summaries.db'));
    assert.ok(dbStat.size > 0);
    const reloaded = await loadProjectConversations(sandbox.rootDir);
    assert.equal(
      reloaded.get('proj-1')?.archivedConversations.some((c) => c.id === 'c-old'),
      false,
    );
    assert.equal(reloaded.get('proj-1')?.activeCount ?? 0, 0);
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations reports mixed method when service succeeds for one and falls back to disk for another', async () => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-svc',
        project_id: 'proj-mix',
        parent_conversation_id: '',
        title: 'Service deleted',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-disk',
        project_id: 'proj-mix',
        parent_conversation_id: '',
        title: 'Disk fallback',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(
      sandbox.rootDir,
      'c-svc',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );
    await writeAnnotationPbtxt(
      sandbox.rootDir,
      'c-disk',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(sandbox.rootDir, 'conversations', 'c-svc.db'), Buffer.alloc(1000));
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-disk.db'),
      Buffer.alloc(2000),
    );

    const res = await purgeArchivedConversations(
      { worktreesDir: sandbox.worktreesDir },
      {
        projectId: 'proj-mix',
        amount: 30,
        unit: 'days',
        dryRun: false,
        nowMs: now,
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
        fetchImpl: async (_url, init) => {
          const { conversationId } = JSON.parse(init.body);
          if (conversationId === 'c-svc') {
            return { ok: true, status: 200 };
          }
          return { ok: false, status: 503 };
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.method, 'mixed');
    assert.equal(res.deletedCount, 2);
    assert.ok(res.freedBytes >= 3000);
    await fs.access(path.join(sandbox.rootDir, 'conversations', 'c-svc.db'));
    await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'conversations', 'c-disk.db')));
  } finally {
    await sandbox.cleanup();
  }
});

test('deleteConversationViaService preserves https:// scheme and defaults bare address to http://', async () => {
  const calledUrls = [];
  const httpsRes = await deleteConversationViaService('c-https', {
    lsAddress: 'https://127.0.0.1:8443/',
    csrfToken: 'tok',
    fetchImpl: async (url) => {
      calledUrls.push(url);
      return { ok: true, status: 200 };
    },
  });
  assert.equal(httpsRes.ok, true);
  assert.equal(
    calledUrls[0],
    'https://127.0.0.1:8443/product.v1.ConversationService/DeleteConversation',
  );
  assert.ok(calledUrls[0].startsWith('https://127.0.0.1:8443/'));

  const httpRes = await deleteConversationViaService('c-http', {
    lsAddress: '127.0.0.1:9999',
    csrfToken: 'tok',
    fetchImpl: async (url) => {
      calledUrls.push(url);
      return { ok: true, status: 200 };
    },
  });
  assert.equal(httpRes.ok, true);
  assert.equal(
    calledUrls[1],
    'http://127.0.0.1:9999/product.v1.ConversationService/DeleteConversation',
  );
});

test('deleteConversationFiles skips internal symlinks inside antigravityDir without deleting targets', async () => {
  const sandbox = await createTestSandbox();
  try {
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    const targetPath = path.join(sandbox.rootDir, 'conversations', 'keep-me.db');
    await fs.writeFile(targetPath, 'important-db-data', 'utf8');
    const symlinkPath = path.join(sandbox.rootDir, 'conversations', 'c-symlink.db');
    await fs.symlink(targetPath, symlinkPath);

    const res = await deleteConversationFiles(sandbox.rootDir, ['c-symlink']);
    assert.equal(res.errors.length, 0);
    assert.equal(res.deletedPaths.length, 0);
    assert.equal(res.freedBytes, 0);
    assert.equal(await fs.readFile(targetPath, 'utf8'), 'important-db-data');
  } finally {
    await sandbox.cleanup();
  }
});

test('deleteConversationFiles preserves annotations/<id>.pbtxt if an earlier artifact fails to delete', async () => {
  const sandbox = await createTestSandbox();
  try {
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.mkdir(path.join(sandbox.rootDir, 'annotations'), { recursive: true });
    const dbPath = path.join(sandbox.rootDir, 'conversations', 'c-partial.db');
    const pbtxtPath = path.join(sandbox.rootDir, 'annotations', 'c-partial.pbtxt');
    await fs.writeFile(dbPath, Buffer.alloc(256));
    await fs.writeFile(pbtxtPath, 'archived:true', 'utf8');

    const res = await deleteConversationFiles(sandbox.rootDir, ['c-partial'], {
      rmImpl: async (targetPath, options) => {
        if (targetPath.endsWith('c-partial.db')) {
          throw new Error('EPERM: locked');
        }
        return fs.rm(targetPath, options);
      },
    });

    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0].message, /EPERM: locked/);
    assert.equal(await fs.readFile(pbtxtPath, 'utf8'), 'archived:true');
    await fs.access(dbPath);
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations trips circuit breaker after first network failure and falls back to disk for remaining chats', async () => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  const count = 20;
  try {
    const rows = [];
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    for (let i = 0; i < count; i += 1) {
      const id = `c-net-${String(i).padStart(2, '0')}`;
      rows.push({
        conversation_id: id,
        project_id: 'proj-cb',
        parent_conversation_id: '',
        title: `Archived ${i}`,
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      });
      await writeAnnotationPbtxt(
        sandbox.rootDir,
        id,
        `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
      );
      await fs.writeFile(
        path.join(sandbox.rootDir, 'conversations', `${id}.db`),
        Buffer.alloc(512),
      );
    }
    createConversationDb(sandbox.rootDir, rows);

    let fetchCalls = 0;
    const res = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      {
        projectId: 'proj-cb',
        amount: 30,
        unit: 'days',
        dryRun: false,
        nowMs: now,
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('ECONNREFUSED');
        },
      },
    );

    assert.equal(fetchCalls, 1);
    assert.equal(res.ok, true);
    assert.equal(res.method, 'disk');
    assert.equal(res.deletedCount, count);
    assert.ok(res.freedBytes >= count * 512);
    for (let i = 0; i < count; i += 1) {
      const id = `c-net-${String(i).padStart(2, '0')}`;
      await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'conversations', `${id}.db`)));
    }
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations executes healthy RPCs with bounded concurrency and preserves mixed mode on HTTP 503', async () => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  const count = 12;
  const workerLimit = 4;
  try {
    const rows = [];
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    for (let i = 0; i < count; i += 1) {
      const id = `c-conc-${String(i).padStart(2, '0')}`;
      rows.push({
        conversation_id: id,
        project_id: 'proj-conc',
        parent_conversation_id: '',
        title: `Concurrent ${i}`,
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      });
      await writeAnnotationPbtxt(
        sandbox.rootDir,
        id,
        `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
      );
      await fs.writeFile(
        path.join(sandbox.rootDir, 'conversations', `${id}.db`),
        Buffer.alloc(1024),
      );
    }
    createConversationDb(sandbox.rootDir, rows);

    let inFlight = 0;
    let maxInFlight = 0;
    let rpcCalls = 0;
    const res = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      {
        projectId: 'proj-conc',
        amount: 30,
        unit: 'days',
        dryRun: false,
        nowMs: now,
        concurrency: workerLimit,
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
        fetchImpl: async (_url, init) => {
          rpcCalls += 1;
          inFlight += 1;
          if (inFlight > maxInFlight) {
            maxInFlight = inFlight;
          }
          try {
            await new Promise((resolve) => setTimeout(resolve, 15));
            const { conversationId } = JSON.parse(init.body);
            if (conversationId === 'c-conc-03') {
              return { ok: false, status: 503 };
            }
            return { ok: true, status: 200 };
          } finally {
            inFlight -= 1;
          }
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.method, 'mixed');
    assert.equal(res.deletedCount, count);
    assert.equal(rpcCalls, count);
    assert.ok(maxInFlight > 1, `expected parallel RPCs, got maxInFlight=${maxInFlight}`);
    assert.ok(
      maxInFlight <= workerLimit,
      `expected maxInFlight <= ${workerLimit}, got ${maxInFlight}`,
    );
    await assert.rejects(() =>
      fs.stat(path.join(sandbox.rootDir, 'conversations', 'c-conc-03.db')),
    );
    await fs.access(path.join(sandbox.rootDir, 'conversations', 'c-conc-00.db'));
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations reuses conv.diskBytes on clean disk fallback and reports exact deleted bytes on partial errors', async (t) => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-clean',
        project_id: 'proj-clean',
        parent_conversation_id: '',
        title: 'Clean disk fallback',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-partial-db',
        project_id: 'proj-partial-db',
        parent_conversation_id: '',
        title: 'Partial error on db',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-partial-brain',
        project_id: 'proj-partial-brain',
        parent_conversation_id: '',
        title: 'Partial error on brain',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);

    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    const pbtxtContent = `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`;
    const pbtxtBytes = Buffer.byteLength(pbtxtContent, 'utf8');

    for (const id of ['c-clean', 'c-partial-db', 'c-partial-brain']) {
      await writeAnnotationPbtxt(sandbox.rootDir, id, pbtxtContent);
      await fs.writeFile(
        path.join(sandbox.rootDir, 'conversations', `${id}.db`),
        Buffer.alloc(256),
      );
      const brainDir = path.join(sandbox.rootDir, 'brain', id);
      await fs.mkdir(brainDir, { recursive: true });
      await fs.writeFile(path.join(brainDir, 'a.md'), Buffer.alloc(300));
      await fs.writeFile(path.join(brainDir, 'b.md'), Buffer.alloc(212));
    }

    // 1. Clean disk fallback: brain/c-clean should be walked only once (during loadProjectConversations)
    const cleanBrainDir = await fs.realpath(path.join(sandbox.rootDir, 'brain', 'c-clean'));
    let cleanBrainReaddirCalls = 0;
    const origReaddir = fs.readdir.bind(fs);
    t.mock.method(fs, 'readdir', async (targetPath, options) => {
      if (String(targetPath) === cleanBrainDir) {
        cleanBrainReaddirCalls += 1;
      }
      return origReaddir(targetPath, options);
    });

    const cleanRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      { projectId: 'proj-clean', amount: 30, unit: 'days', dryRun: false, nowMs: now, env: {} },
    );
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.method, 'disk');
    assert.equal(cleanRes.deletedCount, 1);
    assert.equal(cleanRes.freedBytes, 256 + 512 + pbtxtBytes);
    assert.equal(cleanBrainReaddirCalls, 1);

    // 2. Partial error where .db fails while brain/ deletes: pbtxt preserved, only brain bytes reported
    const partialDbRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      {
        projectId: 'proj-partial-db',
        amount: 30,
        unit: 'days',
        dryRun: false,
        nowMs: now,
        env: {},
        rmImpl: async (targetPath, options) => {
          if (targetPath.endsWith('c-partial-db.db')) {
            throw new Error('EPERM: locked');
          }
          return fs.rm(targetPath, options);
        },
      },
    );
    assert.equal(partialDbRes.ok, false);
    assert.equal(partialDbRes.deletedCount, 0);
    assert.equal(partialDbRes.errors.length, 1);
    assert.equal(partialDbRes.freedBytes, 512);
    await fs.access(path.join(sandbox.rootDir, 'conversations', 'c-partial-db.db'));
    await fs.access(path.join(sandbox.rootDir, 'annotations', 'c-partial-db.pbtxt'));
    await assert.rejects(() => fs.stat(path.join(sandbox.rootDir, 'brain', 'c-partial-db')));

    // 3. Partial error where brain/ fails while .db deletes: pbtxt preserved, only .db bytes reported
    const partialBrainRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      {
        projectId: 'proj-partial-brain',
        amount: 30,
        unit: 'days',
        dryRun: false,
        nowMs: now,
        env: {},
        rmImpl: async (targetPath, options) => {
          if (targetPath.endsWith(path.join('brain', 'c-partial-brain'))) {
            throw new Error('EPERM: locked');
          }
          return fs.rm(targetPath, options);
        },
      },
    );
    assert.equal(partialBrainRes.ok, false);
    assert.equal(partialBrainRes.deletedCount, 0);
    assert.equal(partialBrainRes.errors.length, 1);
    assert.equal(partialBrainRes.freedBytes, 256);
    await fs.access(path.join(sandbox.rootDir, 'brain', 'c-partial-brain'));
    await fs.access(path.join(sandbox.rootDir, 'annotations', 'c-partial-brain.pbtxt'));
    await assert.rejects(() =>
      fs.stat(path.join(sandbox.rootDir, 'conversations', 'c-partial-brain.db')),
    );
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations never walks brain/ directories of excluded conversations in dryRun or live purge', async (t) => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  const recentSec = Math.floor((now - 5 * 86_400_000) / 1000);
  try {
    createConversationDb(sandbox.rootDir, [
      {
        conversation_id: 'c-match-old',
        project_id: 'proj-defer',
        parent_conversation_id: '',
        title: 'Matched old',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-excluded-recent',
        project_id: 'proj-defer',
        parent_conversation_id: '',
        title: 'Excluded recent',
        last_modified_time: '2026-12-03 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
      {
        conversation_id: 'c-excluded-running',
        project_id: 'proj-defer',
        parent_conversation_id: '',
        title: 'Excluded running',
        last_modified_time: '2026-10-01 00:00:00+00:00',
        last_user_input_time: '',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        not_fully_idle: 1,
      },
    ]);

    const oldPbtxt = `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`;
    const recentPbtxt = `archived:true archival_status_timestamp:{seconds:${recentSec} nanos:0}`;
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-match-old', oldPbtxt);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-excluded-recent', recentPbtxt);
    await writeAnnotationPbtxt(sandbox.rootDir, 'c-excluded-running', oldPbtxt);

    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    for (const id of ['c-match-old', 'c-excluded-recent', 'c-excluded-running']) {
      await fs.writeFile(
        path.join(sandbox.rootDir, 'conversations', `${id}.db`),
        Buffer.alloc(512),
      );
      const brainDir = path.join(sandbox.rootDir, 'brain', id, 'nested');
      await fs.mkdir(brainDir, { recursive: true });
      await fs.writeFile(path.join(brainDir, 'artifact.md'), Buffer.alloc(256));
    }

    const excludedBrainDirs = await Promise.all([
      fs.realpath(path.join(sandbox.rootDir, 'brain', 'c-excluded-recent')),
      fs.realpath(path.join(sandbox.rootDir, 'brain', 'c-excluded-running')),
    ]);
    const touchedExcludedPaths = [];

    const origReaddir = fs.readdir.bind(fs);
    const origLstat = fs.lstat.bind(fs);
    t.mock.method(fs, 'readdir', async (targetPath, options) => {
      const targetStr = String(targetPath);
      if (
        excludedBrainDirs.some(
          (dir) => targetStr === dir || targetStr.startsWith(`${dir}${path.sep}`),
        )
      ) {
        touchedExcludedPaths.push(`readdir:${targetStr}`);
      }
      return origReaddir(targetPath, options);
    });
    t.mock.method(fs, 'lstat', async (targetPath, options) => {
      const targetStr = String(targetPath);
      if (
        excludedBrainDirs.some(
          (dir) => targetStr === dir || targetStr.startsWith(`${dir}${path.sep}`),
        )
      ) {
        touchedExcludedPaths.push(`lstat:${targetStr}`);
      }
      return origLstat(targetPath, options);
    });

    const dryRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      { projectId: 'proj-defer', amount: 30, unit: 'days', dryRun: true, nowMs: now, env: {} },
    );
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.matchedCount, 1);
    assert.equal(dryRes.skippedRunningCount, 1);
    assert.equal(dryRes.matchedBytes, 512 + 256 + Buffer.byteLength(oldPbtxt, 'utf8'));
    assert.deepEqual(touchedExcludedPaths, []);

    const liveRes = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      { projectId: 'proj-defer', amount: 30, unit: 'days', dryRun: false, nowMs: now, env: {} },
    );
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.deletedCount, 1);
    assert.equal(liveRes.freedBytes, dryRes.matchedBytes);
    assert.deepEqual(touchedExcludedPaths, []);
  } finally {
    await sandbox.cleanup();
  }
});

test('purgeArchivedConversations skips archived parent when running subagent descendant has empty project_id', async () => {
  const sandbox = await createTestSandbox();
  const now = Date.UTC(2026, 11, 8, 0, 0, 0);
  const oldSec = Math.floor((now - 45 * 86_400_000) / 1000);
  try {
    createConversationDb(
      sandbox.rootDir,
      [
        {
          conversation_id: 'c-parent-idle',
          project_id: 'proj-sub-run',
          parent_conversation_id: '',
          title: 'Parent idle',
          last_modified_time: '2026-10-01 00:00:00+00:00',
          last_user_input_time: '',
          status: 'CASCADE_RUN_STATUS_IDLE',
          not_fully_idle: 0,
        },
        {
          conversation_id: 'c-child-running-empty-proj',
          project_id: '',
          parent_conversation_id: 'c-parent-idle',
          title: 'Child running with empty project_id',
          last_modified_time: '2026-10-01 00:01:00+00:00',
          last_user_input_time: '',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          not_fully_idle: 1,
        },
      ],
      [],
    );
    await writeAnnotationPbtxt(
      sandbox.rootDir,
      'c-parent-idle',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );
    await fs.mkdir(path.join(sandbox.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(
      path.join(sandbox.rootDir, 'conversations', 'c-parent-idle.db'),
      Buffer.alloc(512),
    );

    const res = await purgeArchivedConversations(
      { antigravityDir: sandbox.rootDir },
      { projectId: 'proj-sub-run', amount: 30, unit: 'days', dryRun: false, nowMs: now, env: {} },
    );
    assert.equal(res.ok, true);
    assert.equal(res.matchedCount, 0);
    assert.equal(res.skippedRunningCount, 1);
    assert.equal(res.deletedCount, 0);
    await fs.access(path.join(sandbox.rootDir, 'conversations', 'c-parent-idle.db'));
  } finally {
    await sandbox.cleanup();
  }
});
