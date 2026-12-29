import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDirectExecution, runPreviewCli } from '@agy/sidecar-server';

import { startServer } from '../sidecars/panel/main.mjs';
import { createStore } from '../sidecars/panel/store.mjs';
import { createFileStore } from '../sidecars/panel/files-store.mjs';

const DEFAULT_PORT = 4810;
const BIND_HOST = '127.0.0.1';
const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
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
pnpm --filter agy-todo preview --port 4810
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

export function assertBuiltBundle(publicDir = BUILT_PUBLIC_DIR) {
  const requiredAssets = [
    path.join(publicDir, 'vendor', 'cm6-bundle.js'),
    path.join(publicDir, 'vendor', 'sidecar-ui.js'),
    path.join(publicDir, 'vendor', 'board-schema.js'),
    path.join(publicDir, 'board.js'),
  ];
  for (const assetPath of requiredAssets) {
    if (!fs.existsSync(assetPath)) {
      throw new Error('agy-todo is not built. Run "pnpm --filter agy-todo build" first.');
    }
  }
}

async function seedPreviewData({ dataDir, workspaceDir }) {
  const store = createStore({ dataDir });
  await store.addLink(workspaceDir, 'Antigravity Docs', 'https://antigravity.google/docs');
  await store.addLink(workspaceDir, 'AGY Plugins Repo', 'https://github.com/ankemp/agy-plugins');

  const firstPad = await store.addTodo(workspaceDir, 'Verify light and dark theme token contrast', {
    description:
      'Compare `--background`, `--card`, and `--muted-foreground` contrast ratios across both host presets.',
  });
  const firstTodoId = firstPad.todos[0]?.id;
  if (firstTodoId) {
    await store.toggleTodo(workspaceDir, firstTodoId, true);
  }
  await store.addTodo(workspaceDir, 'Check 360px narrow pane layout', {
    description:
      '- Confirm `.pane-root` keeps `scrollWidth <= clientWidth`\n- Spot-check lane jump pills and horizontal scroll track',
  });
  await store.addTodo(workspaceDir, 'Review keyboard navigation across tabs', {
    description:
      'Verify `Tab`, arrow keys, and `Escape` close behavior across List, Kanban, and modals.',
  });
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

    const uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || randomBytes(16).toString('hex');
    const started = await startServer({
      dataDir: resolvedDataDir,
      port,
      sidecarSdk: null,
      uiToken,
    });

    const url = `http://${BIND_HOST}:${started.port}`;
    const encodedWorkspace = encodeURIComponent(resolvedWorkspaceDir);
    const encodedToken = encodeURIComponent(started.uiToken);
    const lightUrl = `${url}/?theme=light&workspace=${encodedWorkspace}&token=${encodedToken}`;
    const darkUrl = `${url}/?theme=dark&workspace=${encodedWorkspace}&token=${encodedToken}`;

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
      uiToken: started.uiToken,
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
  await runPreviewCli({
    label: 'agy-todo:preview',
    defaultPort: DEFAULT_PORT,
    startPreview,
    printUrls: (preview, logger) => {
      logger.log(`[agy-todo:preview] Light: ${preview.lightUrl}`);
      logger.log(`[agy-todo:preview] Dark:  ${preview.darkUrl}`);
    },
  });
}
