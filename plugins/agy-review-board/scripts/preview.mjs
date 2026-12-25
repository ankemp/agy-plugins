import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectExecution } from '@agy/sidecar-server';

import { createStandaloneServer } from '../sidecars/review/main.mjs';
import { createReviewRouter } from '../sidecars/review/lib/router.mjs';
import { createStateStore } from '../sidecars/review/lib/state.mjs';
import { createSwarmWatcher } from '../sidecars/review/lib/swarm.mjs';
import * as env from '../sidecars/review/lib/env.mjs';
import * as git from '../sidecars/review/lib/git.mjs';

const DEFAULT_PORT = 4173;
const BIND_HOST = '127.0.0.1';
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '../..');
const DIST_ROOT = path.join(REPO_ROOT, 'dist/plugins/agy-review-board/sidecars/review');
const DIST_DIR = path.join(DIST_ROOT, 'dist');
const LAUNCHER_DIR = path.join(DIST_ROOT, 'launcher');
const BRANCH_NAME = 'feat/preview-review';

const GIT_IDENTITY_ARGS = [
  '-c', 'user.name=Preview',
  '-c', 'user.email=preview@example.com',
  '-c', 'commit.gpgsign=false',
];

function assertBuiltBundle() {
  if (
    !fs.existsSync(path.join(DIST_DIR, 'index.html')) ||
    !fs.existsSync(path.join(LAUNCHER_DIR, 'index.html'))
  ) {
    throw new Error(
      'agy-review-board is not built. Run "pnpm nx run agy-review-board:build" first.',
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

  const headSha = runGit(repoDir, ['rev-parse', 'HEAD']);
  const canonicalRepoDir = fs.realpathSync(repoDir);
  return { headSha, canonicalRepoDir };
}

function seedPreviewState({ dataDir, canonicalRepoDir, headSha }) {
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

  state.addComment(canonicalRepoDir, BRANCH_NAME, {
    filePath: '',
    side: 'additions',
    lineNumber: 0,
    body: 'Overall token alignment looks solid; spot-check dark surface contrast.',
  });

  state.addComment(canonicalRepoDir, BRANCH_NAME, {
    filePath: 'src/theme.ts',
    side: 'additions',
    lineNumber: 3,
    body: 'Verify WCAG AA contrast on dark surface.',
  });

  state.addComment(canonicalRepoDir, BRANCH_NAME, {
    filePath: 'src/tokens.ts',
    side: 'additions',
    lineNumber: 2,
    resolved: true,
    body: 'Confirmed 20-token alias coverage.',
  });

  state.setFileViewed(canonicalRepoDir, BRANCH_NAME, 'src/tokens.ts', {
    shaOrHash: headSha,
    viewed: true,
  });

  state.createReviewRound(canonicalRepoDir, BRANCH_NAME, {
    conversationId: null,
    mode: 'copy',
    preReviewSha: headSha,
    unbornHead: false,
    generalNote: 'Initial UI contract pass',
    registerOpen: false,
  });

  return state;
}

function parsePort(argv, processEnv = process.env) {
  let rawPort;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') {
      rawPort = argv[i + 1];
      if (rawPort === undefined || rawPort === '') {
        throw new Error('Missing value for --port');
      }
      i += 1;
    } else if (arg.startsWith('--port=')) {
      rawPort = arg.slice('--port='.length);
      if (rawPort === '') {
        throw new Error('Missing value for --port');
      }
    }
  }

  if (rawPort === undefined && processEnv.PORT !== undefined && processEnv.PORT !== '') {
    rawPort = processEnv.PORT;
  }

  if (rawPort === undefined) {
    return DEFAULT_PORT;
  }

  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`Invalid port: "${rawPort}". Expected an integer between 0 and 65535.`);
  }

  const parsed = Number(rawPort);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port: "${rawPort}". Expected an integer between 0 and 65535.`);
  }
  return parsed;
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

  const root = tempRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-board-preview-'));
  const repoDir = path.join(root, 'sample-repo');
  const dataDir = path.join(root, 'data');

  let router = null;
  let server = null;

  try {
    const { headSha, canonicalRepoDir } = seedSampleRepo(repoDir);
    const state = seedPreviewState({ dataDir, canonicalRepoDir, headSha });

    let boundPort = port;
    router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: null }),
      state,
      agent: {
        sendReviewMessage: async () => ({ ok: true, preview: true }),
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
    const launcherLightUrl = `http://${BIND_HOST}:${boundPort}/?theme=light&token=${encodedToken}`;
    const launcherDarkUrl = `http://${BIND_HOST}:${boundPort}/?theme=dark&token=${encodedToken}`;
    const reviewUrl = `http://${BIND_HOST}:${boundPort}/review?repo=${encodedRepo}&token=${encodedToken}`;

    let closePromise = null;
    const close = () => {
      if (!closePromise) {
        closePromise = (async () => {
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
            if (!keepTempDir) {
              fs.rmSync(root, { recursive: true, force: true });
            }
          }
        })();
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
    try {
      router?.close?.();
    } catch {
      // ignore
    }
    if (server) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    if (!keepTempDir && !tempRoot) {
      fs.rmSync(root, { recursive: true, force: true });
    }
    throw err;
  }
}

if (isDirectExecution(import.meta.url)) {
  let port;
  try {
    port = parsePort(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[agy-review-board:preview] ${err.message}`);
    process.exit(1);
  }

  try {
    const preview = await startPreview({ port });
    console.log(`[agy-review-board:preview] Launcher (Light): ${preview.launcherLightUrl}`);
    console.log(`[agy-review-board:preview] Launcher (Dark):  ${preview.launcherDarkUrl}`);
    console.log(`[agy-review-board:preview] Review SPA:       ${preview.reviewUrl}`);

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      preview.close().finally(() => process.exit(0));
    };

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (err) {
    console.error('[agy-review-board:preview] Failed to start preview:', err);
    process.exit(1);
  }
}
