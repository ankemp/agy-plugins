import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFilePromisified = promisify(execFile);
const METADATA_TIMEOUT_MS = 5_000;
const SEND_TIMEOUT_MS = 15_000;

/**
 * Builds the executable and argument vector for invoking Antigravity's `agentapi`.
 *
 * @param {string[]} subArgs
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ file: string, args: string[] }}
 */
export function buildAgentApiInvocation(subArgs, env = process.env) {
  const exe =
    typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
  if (exe.length > 0) {
    return {
      file: exe,
      args: ['agentapi', ...subArgs],
    };
  }
  return {
    file: 'agentapi',
    args: [...subArgs],
  };
}

function buildReviewPrompt({ mode, roundId, roundMdPath, commentCount, repoRoot, branch }) {
  const count = Number.isFinite(commentCount) ? commentCount : 0;
  const itemLabel = count === 1 ? 'review item' : 'review items';
  const roundLabel = roundId ? ` (${roundId})` : '';
  const location =
    repoRoot && branch ? ` in ${repoRoot} (${branch})` : repoRoot ? ` in ${repoRoot}` : '';

  if (mode === 'plan') {
    return [
      `Run /plan against the review feedback${roundLabel} in ${roundMdPath} (${count} ${itemLabel}${location}) before making changes.`,
      'Read the feedback file first, inspect the affected code, and propose a concrete plan for approval.',
    ].join(' ');
  }

  return [
    `Read the review feedback${roundLabel} at ${roundMdPath}.`,
    `Apply minimal, targeted fixes for the ${count} ${itemLabel}${location}, run relevant verification, and commit cleanly.`,
    'After applying and verifying each fix, call Review Board MCP reply_to_comment with a brief fix note and resolve_comment for each addressed [id: ...] from the feedback file.',
  ].join(' ');
}

function normalizeProjectId(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

/**
 * Creates an async `agentapi` client with per-conversation `projectId` caching.
 *
 * @param {{
 *   fallbackProjectId?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   execFileImpl?: (file: string, args: string[], options?: object) => Promise<{ stdout: string, stderr: string }>,
 * }} [options]
 */
export function createAgentClient({
  fallbackProjectId = '',
  env = process.env,
  execFileImpl = execFilePromisified,
} = {}) {
  const baseEnv = env ?? process.env;
  const normalizedFallback = normalizeProjectId(fallbackProjectId) || null;
  const projectIdCache = new Map();

  async function getProjectId(conversationId) {
    if (typeof conversationId !== 'string' || conversationId.trim().length === 0) {
      return normalizedFallback;
    }
    if (projectIdCache.has(conversationId)) {
      return projectIdCache.get(conversationId);
    }

    const { file, args } = buildAgentApiInvocation(
      ['get-conversation-metadata', conversationId],
      baseEnv,
    );

    let result;
    try {
      result = await execFileImpl(file, args, {
        env: { ...baseEnv },
        timeout: METADATA_TIMEOUT_MS,
        encoding: 'utf8',
      });
    } catch {
      return normalizedFallback;
    }

    let parsed;
    try {
      parsed = JSON.parse(typeof result?.stdout === 'string' ? result.stdout : '');
    } catch {
      return normalizedFallback;
    }

    if (!parsed || typeof parsed !== 'object' || parsed.error) {
      return normalizedFallback;
    }

    const meta = (parsed?.response?.conversationMetadata || parsed?.response?.conversation_metadata)
      ?.metadata;
    const resolved =
      normalizeProjectId(meta?.projectId || meta?.project_id || '') || normalizedFallback;
    projectIdCache.set(conversationId, resolved);
    return resolved;
  }

  async function sendReviewMessage(
    conversationId,
    { mode, roundId, roundMdPath, commentCount, repoRoot, branch },
  ) {
    if (typeof conversationId !== 'string' || conversationId.trim().length === 0) {
      throw new Error('conversationId is required to send review message');
    }
    if (mode !== 'quick-fix' && mode !== 'plan') {
      throw new Error(`Unsupported review message mode: ${String(mode)}`);
    }

    const projectId = await getProjectId(conversationId);
    const prompt = buildReviewPrompt({
      mode,
      roundId,
      roundMdPath,
      commentCount,
      repoRoot,
      branch,
    });
    const { file, args } = buildAgentApiInvocation(
      ['send-message', conversationId, prompt],
      baseEnv,
    );
    const childEnv = {
      ...baseEnv,
      ...(projectId ? { ANTIGRAVITY_PROJECT_ID: projectId } : {}),
    };

    let result;
    try {
      result = await execFileImpl(file, args, {
        env: childEnv,
        timeout: SEND_TIMEOUT_MS,
        encoding: 'utf8',
      });
    } catch (err) {
      const rawErrOut = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
      if (rawErrOut.length > 0) {
        try {
          const parsed = JSON.parse(rawErrOut);
          if (parsed && typeof parsed === 'object' && parsed.error) {
            throw new Error(String(parsed.error));
          }
        } catch (parseErr) {
          if (parseErr instanceof SyntaxError) {
            // Non-JSON stdout; fall through to sanitized error below.
          } else {
            throw parseErr;
          }
        }
      }
      const rawMessage = err instanceof Error ? err.message : String(err);
      const sanitized = prompt.length > 0 ? rawMessage.replaceAll(prompt, '<prompt>') : rawMessage;
      throw new Error(sanitized || 'send-message failed');
    }

    const rawOut = typeof result?.stdout === 'string' ? result.stdout.trim() : '';
    if (rawOut.length > 0) {
      let parsed;
      try {
        parsed = JSON.parse(rawOut);
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object' && parsed.error) {
        throw new Error(String(parsed.error));
      }
    }

    return { ok: true, projectId };
  }

  return {
    getProjectId,
    sendReviewMessage,
  };
}
