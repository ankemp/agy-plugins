import { randomUUID } from 'node:crypto';
import {
  captureRepoState,
  createTurnStore,
  discoverHookGitRoots,
  readLatestUserInputStepKey,
  shouldPreservePendingTurn,
} from '../sidecars/review/lib/turns.mjs';
import { readStdinUtf8, resolveDataDir } from './lib/hook-env.mjs';

async function main() {
  try {
    const raw = await readStdinUtf8();
    if (!raw || raw.trim().length === 0) return;

    const input = JSON.parse(raw);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    if (input.invocationNum !== 0) return;
    if (typeof input.conversationId !== 'string' || input.conversationId.length === 0) return;

    const dataDir = resolveDataDir(input.artifactDirectoryPath, {
      callerDir: import.meta.dirname,
    });
    if (!dataDir) return;

    const prompt = typeof input.lastUserInput === 'string' ? input.lastUserInput : '';
    const lastUserStepKey = readLatestUserInputStepKey(input.transcriptPath);
    const store = createTurnStore(dataDir);
    const existing = store.readPendingTurn(input.conversationId);
    if (shouldPreservePendingTurn(existing, { prompt, lastUserStepKey })) {
      return;
    }

    const roots = await discoverHookGitRoots(
      Array.isArray(input.workspacePaths) ? input.workspacePaths : [],
      typeof input.cwd === 'string' ? input.cwd : null,
    );
    if (roots.length === 0) return;

    const repos = [];
    for (const root of roots) {
      try {
        const captured = await captureRepoState(root.repoRoot, dataDir);
        repos.push({
          repoRoot: captured.repoRoot,
          branch: captured.branch,
          beforeState: captured.state,
        });
      } catch {
        // Skip a single failing repo without blocking turn capture or the agent loop.
      }
    }
    if (repos.length === 0) return;

    store.writePendingTurn({
      version: 1,
      pendingId: randomUUID(),
      conversationId: input.conversationId,
      prompt,
      lastUserStepKey,
      startedAt: new Date().toISOString(),
      repos,
    });
  } catch {
    // Fail open on any error so agent execution is never blocked.
  } finally {
    process.stdout.write('{}\n');
  }
}

await main();
