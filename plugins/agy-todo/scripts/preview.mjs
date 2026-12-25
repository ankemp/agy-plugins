import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectExecution } from '@agy/sidecar-server';

import { startServer } from '../sidecars/panel/main.mjs';
import { createStore } from '../sidecars/panel/store.mjs';
import { createFileStore } from '../sidecars/panel/files-store.mjs';

const DEFAULT_PORT = 4810;
const BIND_HOST = '127.0.0.1';
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '../..');
const BUILT_PUBLIC_DIR = path.join(REPO_ROOT, 'dist/plugins/agy-todo/sidecars/panel/public');

const SEED_NOTES = `# Preview Scratchpad

Seeded sample notes for browser preview of \`agy-todo\`.

- Quick links connect to docs and repo references
- Todos support toggling completion and clearing done items
- Files are split between project and global scopes

## Verification Checklist

- [x] Build \`dist/plugins/agy-todo\` bundle
- [ ] Check light and dark theme token contrast
- [ ] Inspect \`360px\` narrow pane layout

\`\`\`bash
pnpm nx run agy-todo:preview -- --port 4810
\`\`\`
`;

const SEED_PROJECT_FILE = `# Architecture Notes

Sample project-scoped Markdown file seeded by \`plugins/agy-todo/scripts/preview.mjs\`.

## Components

- **Panel Server**: Serves static assets from \`dist/\` and JSON API routes over loopback HTTP.
- **Scratchpad Store**: Persists links, todos, and notes per Git repository root.
- **File Store**: Persists project-scoped and global-scoped attachments.
`;

const SEED_GLOBAL_FILE = `# Global Checklist

Sample global-scoped file available across all workspaces.

- [ ] Review open sidecar PRs
- [ ] Verify plugin bundle excludes preview scripts
- [ ] Check dark/light mode parity after token updates
`;

function assertBuiltBundle() {
  const cm6BundlePath = path.join(BUILT_PUBLIC_DIR, 'vendor', 'cm6-bundle.js');
  if (!fs.existsSync(cm6BundlePath)) {
    throw new Error('agy-todo is not built. Run "pnpm nx run agy-todo:build" first.');
  }
}

async function seedPreviewData({ dataDir, workspaceDir }) {
  const store = createStore({ dataDir });
  await store.addLink(workspaceDir, 'Antigravity Docs', 'https://antigravity.google/docs');
  await store.addLink(workspaceDir, 'AGY Plugins Repo', 'https://github.com/ankemp/agy-plugins');

  const firstPad = await store.addTodo(workspaceDir, 'Verify light and dark theme token contrast');
  const firstTodoId = firstPad.todos[0]?.id;
  if (firstTodoId) {
    await store.toggleTodo(workspaceDir, firstTodoId, true);
  }
  await store.addTodo(workspaceDir, 'Check 360px narrow pane layout');
  await store.addTodo(workspaceDir, 'Review keyboard navigation across tabs');
  await store.addTodo(workspaceDir, 'Confirm project and global files load');

  await store.saveNotes(workspaceDir, SEED_NOTES);

  const fileStore = createFileStore({ dataDir });
  await fileStore.saveFile({
    scope: 'project',
    workspaceUri: workspaceDir,
    filename: 'architecture-notes.md',
    content: SEED_PROJECT_FILE,
  });
  await fileStore.saveFile({
    scope: 'global',
    filename: 'global-checklist.md',
    content: SEED_GLOBAL_FILE,
  });
}

function parsePort(argv, env = process.env) {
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

  if (rawPort === undefined && env.PORT !== undefined && env.PORT !== '') {
    rawPort = env.PORT;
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
 * Start a seeded standalone preview server for agy-todo on 127.0.0.1.
 *
 * @param {object} [options]
 * @param {number} [options.port=4810]
 * @param {string} [options.dataDir]
 * @param {string} [options.workspaceDir]
 * @param {boolean} [options.keepTempDir=false]
 */
export async function startPreview({
  port = DEFAULT_PORT,
  dataDir,
  workspaceDir,
  keepTempDir = false,
} = {}) {
  assertBuiltBundle();

  let tempRoot = null;
  if (!dataDir || !workspaceDir) {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-todo-preview-'));
  }

  const resolvedDataDir = dataDir || path.join(tempRoot, 'data');
  const resolvedWorkspaceDir = workspaceDir || path.join(tempRoot, 'sample-workspace');

  try {
    fs.mkdirSync(resolvedDataDir, { recursive: true });
    fs.mkdirSync(resolvedWorkspaceDir, { recursive: true });

    await seedPreviewData({ dataDir: resolvedDataDir, workspaceDir: resolvedWorkspaceDir });

    const started = await startServer({
      dataDir: resolvedDataDir,
      port,
      sidecarSdk: null,
    });

    const url = `http://${BIND_HOST}:${started.port}`;
    const encodedWorkspace = encodeURIComponent(resolvedWorkspaceDir);
    const lightUrl = `${url}/?theme=light&workspace=${encodedWorkspace}`;
    const darkUrl = `${url}/?theme=dark&workspace=${encodedWorkspace}`;

    let closePromise = null;
    const close = () => {
      if (!closePromise) {
        closePromise = (async () => {
          try {
            await started.close();
          } finally {
            if (tempRoot && !keepTempDir) {
              fs.rmSync(tempRoot, { recursive: true, force: true });
            }
          }
        })();
      }
      return closePromise;
    };

    return {
      port: started.port,
      url,
      lightUrl,
      darkUrl,
      workspaceDir: resolvedWorkspaceDir,
      dataDir: resolvedDataDir,
      close,
    };
  } catch (err) {
    if (tempRoot && !keepTempDir) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    throw err;
  }
}

if (isDirectExecution(import.meta.url)) {
  let port;
  try {
    port = parsePort(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[agy-todo:preview] ${err.message}`);
    process.exit(1);
  }

  try {
    const preview = await startPreview({ port });
    console.log(`[agy-todo:preview] Light: ${preview.lightUrl}`);
    console.log(`[agy-todo:preview] Dark:  ${preview.darkUrl}`);

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      preview.close().finally(() => process.exit(0));
    };

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (err) {
    console.error('[agy-todo:preview] Failed to start preview:', err);
    process.exit(1);
  }
}
