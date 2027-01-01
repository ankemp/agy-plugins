import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { isDirectExecution, runPreviewCli } from '@agy/sidecar-server';

import { createStandaloneServer } from '../sidecars/review/main.mjs';
import { extractAnchorsForFindings } from '../sidecars/review/lib/anchor-extract.mjs';
import { createReviewRouter } from '../sidecars/review/lib/router.mjs';
import { createStateStore } from '../sidecars/review/lib/state.mjs';
import { createSwarmWatcher } from '../sidecars/review/lib/swarm.mjs';
import { DEFAULT_MODEL_TIERS } from '../sidecars/review/shared/preferences-schema.mjs';
import {
  captureRepoState,
  createTurnStore,
  reconcileSnapshotDiff,
} from '../sidecars/review/lib/turns.mjs';
import * as env from '../sidecars/review/lib/env.mjs';
import * as git from '../sidecars/review/lib/git.mjs';

const DEFAULT_PORT = 4173;
const BIND_HOST = '127.0.0.1';
const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '../..');
const DIST_ROOT = path.join(REPO_ROOT, 'dist/plugins/agy-review-board/sidecars/review');
const DIST_DIR = path.join(DIST_ROOT, 'dist');
const LAUNCHER_DIR = path.join(DIST_ROOT, 'launcher');
const BRANCH_NAME = 'feat/preview-review';

const GIT_IDENTITY_ARGS = [
  '-c',
  'user.name=Preview',
  '-c',
  'user.email=preview@example.com',
  '-c',
  'commit.gpgsign=false',
];

const PREVIEW_CONVERSATION_ID = 'preview-conv-1';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBytes = Buffer.alloc(4);
  lenBytes.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBytes, typeBytes, data, crcBytes]);
}

function createSamplePng(fillRgba, borderRgba, size = 4) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowStride = 1 + size * 4;
  const raw = Buffer.alloc(rowStride * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0; // filter type: None
    for (let x = 0; x < size; x += 1) {
      const isBorder = x === 0 || y === 0 || x === size - 1 || y === size - 1;
      const rgba = isBorder ? borderRgba : fillRgba;
      const offset = rowStart + 1 + x * 4;
      raw[offset] = rgba[0];
      raw[offset + 1] = rgba[1];
      raw[offset + 2] = rgba[2];
      raw[offset + 3] = rgba[3];
    }
  }

  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function assertBuiltBundle() {
  if (
    !fs.existsSync(path.join(DIST_DIR, 'index.html')) ||
    !fs.existsSync(path.join(LAUNCHER_DIR, 'index.html'))
  ) {
    throw new Error(
      'agy-review-board is not built. Run "pnpm --filter agy-review-board build" first.',
    );
  }
}

function runGit(cwd, args) {
  return execFileSync('git', [...GIT_IDENTITY_ARGS, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function seedSampleRepo(repoDir) {
  const srcDir = path.join(repoDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  runGit(repoDir, ['init', '-b', 'main']);

  fs.writeFileSync(
    path.join(srcDir, 'theme.ts'),
    [
      'export const theme = {',
      '  background: "#f7f7f8",',
      '  surface: "#ffffff",',
      '  foreground: "#1c1c1e",',
      '};',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(srcDir, 'panel.css'),
    [
      '.review-panel {',
      '  background: var(--background);',
      '  color: var(--foreground);',
      '  padding: 12px;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(srcDir, 'legacy-helper.ts'),
    [
      'export function formatLegacyLabel(name: string): string {',
      '  return `[legacy] ${name}`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(srcDir, 'billing-worker.ts'),
    [
      'export interface BillingJob {',
      '  id: string;',
      '  amountCents: number;',
      '  retries: number;',
      '}',
      '',
      'export async function processBillingJob(job: BillingJob): Promise<boolean> {',
      '  if (job.retries > 3) {',
      '    return false;',
      '  }',
      '  return job.amountCents > 0;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'chore: initial baseline']);

  runGit(repoDir, ['checkout', '-b', BRANCH_NAME]);

  fs.writeFileSync(
    path.join(srcDir, 'theme.ts'),
    [
      'export const theme = {',
      '  background: "var(--background, #18181b)",',
      '  surface: "var(--card, #232326)",',
      '  foreground: "var(--foreground, #f4f4f5)",',
      '  border: "var(--border, #3f3f46)",',
      '};',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(srcDir, 'tokens.ts'),
    [
      'export const TOKEN_ALIASES = {',
      '  surface: "--card",',
      '  surfaceMuted: "--muted",',
      '  textPrimary: "--foreground",',
      '  textMuted: "--muted-foreground",',
      '  accent: "--primary",',
      '} as const;',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.rmSync(path.join(srcDir, 'legacy-helper.ts'));

  runGit(repoDir, ['add', '-A']);
  runGit(repoDir, ['commit', '-m', 'feat: add token helpers and drop legacy helper']);

  const headSha = runGit(repoDir, ['rev-parse', 'HEAD']);
  const canonicalRepoDir = fs.realpathSync(repoDir);
  return { headSha, canonicalRepoDir };
}

async function seedPreviewTurns({ dataDir, canonicalRepoDir }) {
  const turnStore = createTurnStore(dataDir);
  const srcDir = path.join(canonicalRepoDir, 'src');
  const assetsDir = path.join(canonicalRepoDir, 'assets');
  const emblemPath = path.join(assetsDir, 'boss-emblem.png');

  const emblemV1 = createSamplePng([99, 102, 241, 255], [165, 180, 252, 255], 4);
  const emblemV2 = createSamplePng([14, 165, 233, 255], [15, 23, 42, 255], 4);

  const now = Date.now();
  const isoAgo = (minutes) => new Date(now - minutes * 60 * 1000).toISOString();

  // Turn 1: uncommitted edit on src/panel.css + initial untracked PNG assets/boss-emblem.png (v1)
  const t1Before = await captureRepoState(canonicalRepoDir, dataDir);
  fs.writeFileSync(
    path.join(srcDir, 'panel.css'),
    [
      '.review-panel {',
      '  background: var(--background);',
      '  color: var(--foreground);',
      '  border: 1px solid var(--border);',
      '  border-radius: 8px;',
      '  padding: 12px 16px;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(emblemPath, emblemV1);
  const t1After = await captureRepoState(canonicalRepoDir, dataDir);
  const t1Diff = await reconcileSnapshotDiff(canonicalRepoDir, t1Before.state, t1After.state);
  await turnStore.appendTurn(
    canonicalRepoDir,
    BRANCH_NAME,
    {
      conversationId: PREVIEW_CONVERSATION_ID,
      prompt: 'Polish panel spacing and add initial boss emblem sprite',
      startedAt: isoAgo(19),
      endedAt: isoAgo(18),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: t1Before.state,
      afterState: t1After.state,
      files: t1Diff.files,
    },
    { nowMs: now },
  );

  // Turn 2: overwrite untracked assets/boss-emblem.png v1 -> v2 (status: 'M', hasImages: true)
  const t2Before = t1After;
  fs.writeFileSync(emblemPath, emblemV2);
  const t2After = await captureRepoState(canonicalRepoDir, dataDir);
  const t2Diff = await reconcileSnapshotDiff(canonicalRepoDir, t2Before.state, t2After.state);
  await turnStore.appendTurn(
    canonicalRepoDir,
    BRANCH_NAME,
    {
      conversationId: PREVIEW_CONVERSATION_ID,
      prompt: 'Regenerate boss emblem sprite with sharper outline',
      startedAt: isoAgo(13),
      endedAt: isoAgo(12),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: t2Before.state,
      afterState: t2After.state,
      files: t2Diff.files,
    },
    { nowMs: now },
  );

  // Turn 3: 0-file no-edit turn
  const t3Before = t2After;
  const t3After = t2After;
  const t3Diff = await reconcileSnapshotDiff(canonicalRepoDir, t3Before.state, t3After.state);
  await turnStore.appendTurn(
    canonicalRepoDir,
    BRANCH_NAME,
    {
      conversationId: PREVIEW_CONVERSATION_ID,
      prompt: 'Investigate existing token naming conventions',
      startedAt: isoAgo(7),
      endedAt: isoAgo(6),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: t3Before.state,
      afterState: t3After.state,
      files: t3Diff.files,
    },
    { nowMs: now },
  );

  // Turn 4: follow-up edit linked to review round-1
  const t4Before = t3After;
  fs.writeFileSync(
    path.join(srcDir, 'theme.ts'),
    [
      'export const theme = {',
      '  background: "var(--background, #18181b)",',
      '  surface: "var(--card, #232326)",',
      '  foreground: "var(--foreground, #f4f4f5)",',
      '  border: "var(--border, #3f3f46)",',
      '  ring: "var(--ring, #6366f1)",',
      '};',
      '',
    ].join('\n'),
    'utf8',
  );
  const t4After = await captureRepoState(canonicalRepoDir, dataDir);
  const t4Diff = await reconcileSnapshotDiff(canonicalRepoDir, t4Before.state, t4After.state);
  await turnStore.appendTurn(
    canonicalRepoDir,
    BRANCH_NAME,
    {
      conversationId: PREVIEW_CONVERSATION_ID,
      prompt: 'Apply review feedback on theme fallback',
      startedAt: isoAgo(3),
      endedAt: isoAgo(2),
      terminationReason: 'NO_TOOL_CALL',
      roundId: 'round-1',
      beforeState: t4Before.state,
      afterState: t4After.state,
      files: t4Diff.files,
    },
    { nowMs: now },
  );
}

async function seedPreviewState({ dataDir, canonicalRepoDir, headSha }) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'context.json'),
    `${JSON.stringify(
      {
        lastContextKey: '__default__',
        workspacesByConv: {
          __default__: {
            workspaceRoots: [canonicalRepoDir],
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const state = createStateStore(dataDir);

  await state.addComment(canonicalRepoDir, BRANCH_NAME, {
    filePath: '',
    side: 'additions',
    lineNumber: 0,
    body: 'Overall token alignment looks solid; spot-check dark surface contrast.',
  });

  await state.addComment(canonicalRepoDir, BRANCH_NAME, {
    filePath: 'src/theme.ts',
    side: 'additions',
    lineNumber: 3,
    body: 'Verify WCAG AA contrast on dark surface.',
  });

  const agentResolvedTarget = await state.addComment(canonicalRepoDir, BRANCH_NAME, {
    filePath: 'src/tokens.ts',
    side: 'additions',
    lineNumber: 2,
    body: 'Confirm 20-token alias coverage before merging.',
  });
  await state.resolveCommentByAgent(canonicalRepoDir, BRANCH_NAME, agentResolvedTarget.id, {
    resolutionNote: 'Verified all 20 host token aliases against @agy/sidecar-ui/src/tokens.css.',
  });

  const resolvedBase = await git.resolveBaseRef(canonicalRepoDir, {
    headSha,
    branch: BRANCH_NAME,
    includeAvailableRefs: false,
  });
  const diffSummary = await git.getBranchDiffSummary(
    canonicalRepoDir,
    resolvedBase.baseSha,
    'HEAD',
    {
      includeUncommitted: true,
      headSha,
      includeNumstat: false,
      skipContentHash: true,
    },
  );
  const diffFilesByPath = new Map(
    diffSummary.files.map((f) => [f.path, { status: f.status, oldPath: f.oldPath }]),
  );

  const diffExtracted = await extractAnchorsForFindings({
    repoRoot: canonicalRepoDir,
    branch: BRANCH_NAME,
    baseSha: resolvedBase.baseSha,
    diffFilesByPath,
    source: 'software-review',
    findings: [
      {
        filePath: 'src/theme.ts',
        lineNumber: 3,
        side: 'additions',
        severity: 'suggestion',
        category: 'Contrast',
        body: 'Fallback hex `#232326` is slightly darker than `--card`; double-check border contrast.',
      },
    ],
  });
  await state.importFindings(canonicalRepoDir, BRANCH_NAME, {
    source: 'software-review',
    findings: diffExtracted.map((item) => item.finding),
  });

  const outsideExtracted = await extractAnchorsForFindings({
    repoRoot: canonicalRepoDir,
    branch: BRANCH_NAME,
    baseSha: resolvedBase.baseSha,
    diffFilesByPath,
    source: 'blast-radius',
    findings: [
      {
        filePath: 'src/billing-worker.ts',
        lineNumber: 8,
        side: 'additions',
        severity: 'warning',
        category: 'Caller Risk',
        body: 'Hardcoded retry limit (`> 3`) bypasses shared backoff policy outside the diff.',
      },
    ],
  });
  await state.importFindings(canonicalRepoDir, BRANCH_NAME, {
    source: 'blast-radius',
    findings: outsideExtracted.map((item) => item.finding),
  });

  await state.setFileViewed(canonicalRepoDir, BRANCH_NAME, 'src/tokens.ts', {
    shaOrHash: headSha,
    viewed: true,
  });

  await state.createReviewRound(canonicalRepoDir, BRANCH_NAME, {
    conversationId: null,
    mode: 'copy',
    preReviewSha: headSha,
    unbornHead: false,
    generalNote: 'Initial UI contract pass',
    registerOpen: false,
    diffFilePaths: new Set(diffSummary.files.map((f) => f.path)),
  });

  return state;
}

/**
 * Start a seeded standalone preview server for agy-review-board on 127.0.0.1.
 *
 * @param {object} [options]
 * @param {number} [options.port=4173]
 * @param {string} [options.uiToken]
 * @param {string} [options.tempRoot]
 * @param {boolean} [options.keepTempDir=false]
 */
export async function startPreview({
  port = DEFAULT_PORT,
  uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || 'preview-token',
  tempRoot,
  keepTempDir = false,
} = {}) {
  assertBuiltBundle();

  const ownsTempRoot = !tempRoot;
  const root = tempRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-board-preview-'));
  const repoDir = path.join(root, 'sample-repo');
  const dataDir = path.join(root, 'data');

  let router = null;
  let server = null;

  const teardown = async () => {
    try {
      try {
        router?.close?.();
      } catch {
        // ignore router close errors during teardown
      }
      if (server) {
        await new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
      }
    } finally {
      if (ownsTempRoot && !keepTempDir) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  };

  try {
    const { headSha, canonicalRepoDir } = seedSampleRepo(repoDir);
    const state = await seedPreviewState({ dataDir, canonicalRepoDir, headSha });
    await seedPreviewTurns({ dataDir, canonicalRepoDir });

    let boundPort = port;
    router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: null }),
      state,
      agent: {
        listModels: async () => ({
          models: [
            { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
            { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
            { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
          ],
          tiers: DEFAULT_MODEL_TIERS.map((tier) => ({ ...tier })),
          source: 'cli',
          cachedAt: new Date().toISOString(),
          error: null,
        }),
        sendReviewMessage: async () => ({ ok: true, preview: true }),
        startReviewConversation: async () => ({
          ok: true,
          preview: true,
          conversationId: '11111111-2222-4333-8444-555555555555',
        }),
      },
      getPort: () => boundPort,
      uiToken,
      launcherDir: LAUNCHER_DIR,
      distDir: DIST_DIR,
      dataDir,
    });

    server = await createStandaloneServer({ router, uiToken, port });
    boundPort = server.address().port;

    const encodedToken = encodeURIComponent(uiToken);
    const encodedRepo = encodeURIComponent(canonicalRepoDir);
    const launcherLightUrl = `http://${BIND_HOST}:${boundPort}/?theme=light&workspace=${encodedRepo}&token=${encodedToken}`;
    const launcherDarkUrl = `http://${BIND_HOST}:${boundPort}/?theme=dark&workspace=${encodedRepo}&token=${encodedToken}`;
    const reviewUrl = `http://${BIND_HOST}:${boundPort}/review?repo=${encodedRepo}&token=${encodedToken}`;

    let closePromise = null;
    const close = () => {
      if (!closePromise) {
        closePromise = teardown();
      }
      return closePromise;
    };

    return {
      port: boundPort,
      uiToken,
      repoDir: canonicalRepoDir,
      dataDir,
      launcherLightUrl,
      launcherDarkUrl,
      reviewUrl,
      close,
    };
  } catch (err) {
    await teardown();
    throw err;
  }
}

if (isDirectExecution(import.meta.url)) {
  await runPreviewCli({
    label: 'agy-review-board:preview',
    defaultPort: DEFAULT_PORT,
    startPreview,
    printUrls: (preview, logger) => {
      logger.log(`[agy-review-board:preview] Launcher (Light): ${preview.launcherLightUrl}`);
      logger.log(`[agy-review-board:preview] Launcher (Dark):  ${preview.launcherDarkUrl}`);
      logger.log(`[agy-review-board:preview] Review SPA:       ${preview.reviewUrl}`);
    },
  });
}
