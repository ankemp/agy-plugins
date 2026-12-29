import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isDirectExecution, readRequestBody, runPreviewCli } from '@agy/sidecar-server';

import { formatSummaryText } from '../src/server/server.mjs';
import {
  HOST_THEME_VARS,
  createPreviewFixtureState,
  recomputeSummary,
} from './preview.fixtures.mjs';

export { HOST_THEME_VARS, createPreviewFixtureState };

const DEFAULT_PORT = 4820;
const BIND_HOST = '127.0.0.1';
const DAY_MS = 86_400_000;
const UNIT_MS = {
  days: DAY_MS,
  weeks: 7 * DAY_MS,
  months: 30 * DAY_MS,
};
const MAX_RPC_BODY_BYTES = 1_048_576;
const DEFAULT_PROTOCOL_VERSION = '2026-01-26';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '../..');
const DEFAULT_APP_HTML_PATH = path.join(REPO_ROOT, 'dist/plugins/agy-project-manager/ui/app.html');

function normalizeTheme(value) {
  return value === 'dark' ? 'dark' : 'light';
}

function makeToolResponse(id, text, structuredContent, isError = false) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text }],
      structuredContent,
      isError,
    },
  };
}

function unreferencedNeedsForce(wt) {
  return Boolean(
    !wt.parentRepoPath ||
      wt.state === 'dirty' ||
      wt.state === 'unpushed' ||
      wt.state === 'non-git' ||
      wt.state === 'error',
  );
}

/**
 * Create an in-memory JSON-RPC handler implementing the MCP Apps host subset used by agy-project-manager.
 *
 * @param {ReturnType<typeof createPreviewFixtureState>} [initialState]
 */
export function createPreviewRpcHandler(initialState = createPreviewFixtureState()) {
  const state = structuredClone(initialState);
  recomputeSummary(state);

  function handleDeleteEnvironment(id, args = {}) {
    if (args.forceBranchOnly === true) {
      if (!args.repoPath || !args.branch) {
        return makeToolResponse(
          id,
          'forceBranchOnly requires non-empty repoPath and branch.',
          { ok: false, error: 'forceBranchOnly requires non-empty repoPath and branch.' },
          true,
        );
      }
      return makeToolResponse(id, `Force deleted branch "${args.branch}".`, {
        ok: true,
        deleted: true,
      });
    }

    const project = state.projects.find((p) => p.id === args.projectId);
    if (!project) {
      return makeToolResponse(id, `Project not found: ${args.projectId}`, {
        ok: false,
        envRemoved: false,
        worktreeRemoved: false,
        jsonUpdated: false,
        results: [],
        branchDeleteErrors: [],
        error: `Project not found: ${args.projectId}`,
      });
    }

    const envIndex = project.environments.findIndex((e) => e.id === args.envId);
    if (envIndex === -1) {
      return makeToolResponse(id, `Environment not found: ${args.envId}`, {
        ok: false,
        envRemoved: false,
        worktreeRemoved: false,
        jsonUpdated: false,
        results: [],
        branchDeleteErrors: [],
        error: `Environment not found: ${args.envId}`,
      });
    }

    const env = project.environments[envIndex];
    if (env.requiresForce && !args.force) {
      return makeToolResponse(
        id,
        `Environment ${env.id} requires force confirmation before deletion.`,
        {
          ok: false,
          requiresForce: true,
          envRemoved: false,
          worktreeRemoved: false,
          jsonUpdated: false,
          results: [],
          branchDeleteErrors: [],
          worktrees: structuredClone(env.worktrees),
        },
      );
    }

    project.environments.splice(envIndex, 1);
    project.mtimeMs += 1;
    recomputeSummary(state);

    return makeToolResponse(id, `Removed environment ${env.id}.`, {
      ok: true,
      envRemoved: true,
      worktreeRemoved: true,
      jsonUpdated: true,
      newMtimeMs: project.mtimeMs,
      results: env.worktrees.map((wt) => ({
        folderUri: wt.folderUri,
        path: wt.path,
        succeeded: true,
      })),
      branchDeleteErrors: [],
    });
  }

  function handlePruneOrphans(id, args = {}) {
    if (args.mode === 'missing-env') {
      const project = state.projects.find((p) => p.id === args.projectId);
      if (!project) {
        return makeToolResponse(id, `Project not found: ${args.projectId}`, {
          ok: false,
          removed: false,
          jsonUpdated: false,
          branchDeleteErrors: [],
          error: `Project not found: ${args.projectId}`,
        });
      }
      const envIndex = project.environments.findIndex((e) => e.id === args.envId);
      if (envIndex === -1) {
        return makeToolResponse(id, `Environment not found: ${args.envId}`, {
          ok: false,
          removed: false,
          jsonUpdated: false,
          branchDeleteErrors: [],
          error: `Environment not found: ${args.envId}`,
        });
      }
      const env = project.environments[envIndex];
      const remainingWorktrees = env.worktrees.filter((wt) => wt.state !== 'missing');
      if (remainingWorktrees.length === env.worktrees.length) {
        return makeToolResponse(id, 'Environment has no missing paths to prune', {
          ok: false,
          removed: false,
          jsonUpdated: false,
          branchDeleteErrors: [],
          error: 'Environment has no missing paths to prune',
        });
      }
      if (remainingWorktrees.length === 0) {
        project.environments.splice(envIndex, 1);
      } else {
        env.worktrees = remainingWorktrees;
      }
      project.mtimeMs += 1;
      recomputeSummary(state);

      return makeToolResponse(id, `Pruned missing environment references for ${env.id}.`, {
        ok: true,
        removed: true,
        jsonUpdated: true,
        newMtimeMs: project.mtimeMs,
        branchDeleteErrors: [],
      });
    }

    if (args.mode === 'unreferenced-worktree') {
      const idx = state.cruft.unreferencedWorktrees.findIndex(
        (wt) => wt.path === args.worktreePath,
      );
      if (idx === -1) {
        return makeToolResponse(id, 'Worktree path does not exist', {
          ok: false,
          removed: false,
          branchDeleteErrors: [],
          error: 'Worktree path does not exist',
        });
      }
      const wt = state.cruft.unreferencedWorktrees[idx];
      if (unreferencedNeedsForce(wt) && !args.force) {
        return makeToolResponse(
          id,
          `Worktree ${wt.path} requires force confirmation before removal.`,
          {
            ok: false,
            requiresForce: true,
            removed: false,
            branchDeleteErrors: [],
            status: structuredClone(wt),
          },
        );
      }
      state.cruft.unreferencedWorktrees.splice(idx, 1);
      recomputeSummary(state);

      return makeToolResponse(id, `Removed unreferenced worktree ${wt.path}.`, {
        ok: true,
        removed: true,
        branchDeleteErrors: [],
        status: structuredClone(wt),
      });
    }

    return makeToolResponse(
      id,
      `Unsupported pruneOrphans mode: ${String(args.mode)}`,
      {
        ok: false,
        removed: false,
        branchDeleteErrors: [],
        error: `Unsupported pruneOrphans mode: ${String(args.mode)}`,
      },
      true,
    );
  }

  function handleCleanupCruft(id, args = {}) {
    const backupSet = new Set(Array.isArray(args.backupPaths) ? args.backupPaths : []);
    const emptyDirSet = new Set(Array.isArray(args.emptyDirPaths) ? args.emptyDirPaths : []);
    const deleted = [];

    state.cruft.backupFiles = state.cruft.backupFiles.filter((item) => {
      if (backupSet.has(item.path)) {
        deleted.push(item.path);
        return false;
      }
      return true;
    });

    state.cruft.emptyDirs = state.cruft.emptyDirs.filter((item) => {
      if (emptyDirSet.has(item.path)) {
        deleted.push(item.path);
        return false;
      }
      return true;
    });

    recomputeSummary(state);
    return makeToolResponse(id, `Cleaned ${deleted.length} cruft item(s) with 0 error(s).`, {
      deleted,
      errors: [],
    });
  }

  function handlePurgeArchivedChats(id, args = {}) {
    const project = state.projects.find((p) => p.id === args.projectId);
    const amount = Number(args.amount);
    const unit = args.unit;
    const dryRun = Boolean(args.dryRun);

    if (
      !project ||
      !Number.isInteger(amount) ||
      amount < 1 ||
      amount > 3650 ||
      !Object.hasOwn(UNIT_MS, unit)
    ) {
      return makeToolResponse(
        id,
        'Invalid purge parameters.',
        {
          ok: false,
          dryRun,
          projectId: String(args.projectId ?? ''),
          cutoffMs: 0,
          matchedCount: 0,
          matchedBytes: 0,
          skippedRunningCount: 0,
          deletedCount: 0,
          freedBytes: 0,
          method: 'none',
          errors: [{ conversationId: '', message: 'Invalid projectId, amount, or unit.' }],
        },
        true,
      );
    }

    const cutoffMs = Date.now() - amount * UNIT_MS[unit];
    const archived = project.conversations.archivedConversations;
    let skippedRunningCount = 0;
    const matched = [];
    const remaining = [];

    for (const conv of archived) {
      if (conv.archivedAtMs !== null && conv.archivedAtMs <= cutoffMs) {
        if (conv.isRunning) {
          skippedRunningCount += 1;
          remaining.push(conv);
        } else {
          matched.push(conv);
        }
      } else {
        remaining.push(conv);
      }
    }

    const matchedCount = matched.length;
    const matchedBytes = matched.reduce((sum, conv) => sum + (conv.diskBytes || 0), 0);

    if (dryRun || matchedCount === 0) {
      return makeToolResponse(
        id,
        `Preview: ${matchedCount} archived conversation(s) matched (${matchedBytes} bytes).`,
        {
          ok: true,
          dryRun,
          projectId: project.id,
          cutoffMs,
          matchedCount,
          matchedBytes,
          skippedRunningCount,
          deletedCount: 0,
          freedBytes: 0,
          method: 'none',
          errors: [],
        },
      );
    }

    project.conversations.archivedConversations = remaining;
    project.conversations.totalCount = Math.max(
      project.conversations.activeCount,
      project.conversations.totalCount - matchedCount,
    );
    recomputeSummary(state);

    return makeToolResponse(
      id,
      `Purged ${matchedCount} archived conversation(s) (${matchedBytes} bytes via disk).`,
      {
        ok: true,
        dryRun: false,
        projectId: project.id,
        cutoffMs,
        matchedCount,
        matchedBytes,
        skippedRunningCount,
        deletedCount: matchedCount,
        freedBytes: matchedBytes,
        method: 'disk',
        errors: [],
      },
    );
  }

  return function handleRpc(msg, { theme = 'light' } = {}) {
    if (!msg || typeof msg !== 'object') {
      return null;
    }
    // JSON-RPC notifications have no `id` and expect no reply.
    if (msg.id === undefined) {
      return null;
    }

    const activeTheme = normalizeTheme(theme);

    if (msg.method === 'ui/initialize') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
          hostInfo: {
            name: 'agy-preview-host',
            version: '0.1.0',
          },
          hostCapabilities: {
            serverTools: {},
            openLinks: {},
          },
          hostContext: {
            theme: activeTheme,
            displayMode: 'inline',
            styles: {
              variables: { ...HOST_THEME_VARS[activeTheme] },
            },
          },
        },
      };
    }

    if (msg.method === 'ui/open-link' || msg.method === 'ping') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {},
      };
    }

    if (msg.method === 'tools/call') {
      const toolName = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      switch (toolName) {
        case 'app_get_state': {
          const snapshot = structuredClone(state);
          const counts = {
            unreferencedWorktrees: state.cruft.unreferencedWorktrees.length,
            backupFiles: state.cruft.backupFiles.length,
            emptyDirs: state.cruft.emptyDirs.length,
            total:
              state.cruft.unreferencedWorktrees.length +
              state.cruft.backupFiles.length +
              state.cruft.emptyDirs.length,
          };
          snapshot.cruft = {
            unreferencedWorktrees: [],
            backupFiles: [],
            emptyDirs: [],
            counts,
            detailsLoaded: false,
          };
          return makeToolResponse(msg.id, formatSummaryText(snapshot.summary), snapshot);
        }
        case 'app_get_cruft_details': {
          const counts = {
            unreferencedWorktrees: state.cruft.unreferencedWorktrees.length,
            backupFiles: state.cruft.backupFiles.length,
            emptyDirs: state.cruft.emptyDirs.length,
            total:
              state.cruft.unreferencedWorktrees.length +
              state.cruft.backupFiles.length +
              state.cruft.emptyDirs.length,
          };
          const cruft = {
            unreferencedWorktrees: structuredClone(state.cruft.unreferencedWorktrees),
            backupFiles: structuredClone(state.cruft.backupFiles),
            emptyDirs: structuredClone(state.cruft.emptyDirs),
            counts,
            detailsLoaded: true,
          };
          const text =
            `Cruft details: ${counts.total} item(s) ` +
            `(${counts.unreferencedWorktrees} unreferenced worktrees, ${counts.backupFiles} backups, ${counts.emptyDirs} empty dirs).`;
          return makeToolResponse(msg.id, text, cruft);
        }
        case 'app_delete_environment':
          return handleDeleteEnvironment(msg.id, args);
        case 'app_prune_orphans':
          return handlePruneOrphans(msg.id, args);
        case 'app_cleanup_cruft':
          return handleCleanupCruft(msg.id, args);
        case 'app_purge_archived_chats':
          return handlePurgeArchivedChats(msg.id, args);
        default:
          return makeToolResponse(
            msg.id,
            `Unknown tool: ${String(toolName)}`,
            { ok: false, error: `Unknown tool: ${String(toolName)}` },
            true,
          );
      }
    }

    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: {
        code: -32601,
        message: `Method not found: ${String(msg.method)}`,
      },
    };
  };
}

function buildMockHostHtml(initialTheme) {
  const theme = normalizeTheme(initialTheme);
  const bg = HOST_THEME_VARS[theme]['--color-background-primary'];
  const serializedVars = JSON.stringify(HOST_THEME_VARS);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AGY Project Manager — Preview Host</title>
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: 100vw;
        height: 100vh;
        overflow: hidden;
        background: ${bg};
      }
      #app-frame {
        display: block;
        width: 100vw;
        height: 100vh;
        border: 0;
      }
    </style>
  </head>
  <body>
    <iframe id="app-frame" src="/app.html" title="AGY Project Manager"></iframe>
    <script>
      (() => {
        const HOST_THEME_VARS = ${serializedVars};
        const frame = document.getElementById('app-frame');
        let currentTheme = ${JSON.stringify(theme)};

        window.addEventListener('message', async (event) => {
          const msg = event.data;
          if (!msg || typeof msg !== 'object') return;

          if (msg.type === 'theme-change' && (msg.theme === 'light' || msg.theme === 'dark')) {
            currentTheme = msg.theme;
            document.body.style.background = HOST_THEME_VARS[currentTheme]['--color-background-primary'];
            frame.contentWindow?.postMessage({
              jsonrpc: '2.0',
              method: 'ui/notifications/host-context-changed',
              params: {
                theme: currentTheme,
                styles: { variables: HOST_THEME_VARS[currentTheme] },
              },
            }, '*');
            return;
          }

          if (msg.type === 'tool-cancelled') {
            const params = {};
            if (typeof msg.reason === 'string' && msg.reason.length > 0) {
              params.reason = msg.reason;
            }
            frame.contentWindow?.postMessage({
              jsonrpc: '2.0',
              method: 'ui/notifications/tool-cancelled',
              params,
            }, '*');
            return;
          }

          if (event.source !== frame.contentWindow || msg.jsonrpc !== '2.0') return;

          try {
            const res = await fetch('/__preview/rpc?theme=' + encodeURIComponent(currentTheme), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(msg),
            });
            if (res.status === 204 || msg.id === undefined) return;
            const reply = await res.json();
            frame.contentWindow?.postMessage(reply, '*');
          } catch (err) {
            if (msg.id !== undefined) {
              frame.contentWindow?.postMessage({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: err?.message || String(err) },
              }, '*');
            }
          }
        });
      })();
    </script>
  </body>
</html>
`;
}

/**
 * Start a mock MCP Apps host server for agy-project-manager strictly on 127.0.0.1.
 *
 * @param {object} [options]
 * @param {number} [options.port=4820]
 * @param {string} [options.appHtmlPath]
 * @returns {Promise<{ port: number, lightUrl: string, darkUrl: string, close: () => Promise<void> }>}
 */
export async function startPreview({
  port = DEFAULT_PORT,
  appHtmlPath = DEFAULT_APP_HTML_PATH,
} = {}) {
  if (!fs.existsSync(appHtmlPath)) {
    throw new Error(
      'agy-project-manager is not built. Run "pnpm --filter agy-project-manager build" first.',
    );
  }

  const rpc = createPreviewRpcHandler(createPreviewFixtureState());

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${BIND_HOST}`);
    const { pathname, searchParams } = reqUrl;

    if (req.method === 'GET' && pathname === '/') {
      const theme = normalizeTheme(searchParams.get('theme'));
      const html = buildMockHostHtml(theme);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/app.html') {
      try {
        const html = fs.readFileSync(appHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to read built app HTML: ${err?.message || String(err)}`);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/__preview/rpc') {
      let msg;
      try {
        const raw = await readRequestBody(req, { maxBytes: MAX_RPC_BODY_BYTES });
        try {
          msg = JSON.parse(raw);
        } catch {
          throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
        }
      } catch (err) {
        const status = err?.statusCode || 400;
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: err.message } }));
        return;
      }

      const theme = normalizeTheme(searchParams.get('theme'));
      const reply = rpc(msg, { theme });
      if (reply === null) {
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(reply));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, BIND_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const lightUrl = `http://${BIND_HOST}:${actualPort}/?theme=light`;
  const darkUrl = `http://${BIND_HOST}:${actualPort}/?theme=dark`;

  let closePromise = null;
  const close = () => {
    if (!closePromise) {
      closePromise = new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    return closePromise;
  };

  return { port: actualPort, lightUrl, darkUrl, close };
}

function printUrls(preview, logger) {
  logger.log(`[agy-project-manager:preview] Light: ${preview.lightUrl}`);
  logger.log(`[agy-project-manager:preview] Dark:  ${preview.darkUrl}`);
}

if (isDirectExecution(import.meta.url)) {
  await runPreviewCli({
    label: 'agy-project-manager:preview',
    defaultPort: DEFAULT_PORT,
    startPreview,
    printUrls,
  });
}
