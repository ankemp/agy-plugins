import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DEFAULT_MODEL_TIERS,
  isValidModelId,
  normalizeModelId,
} from '../shared/preferences-schema.mjs';

export { DEFAULT_MODEL_TIERS };

const execFilePromisified = promisify(execFile);
const METADATA_TIMEOUT_MS = 5_000;
const MODELS_TIMEOUT_MS = 5_000;
const DEFAULT_MODELS_CACHE_TTL_MS = 300_000;
const SEND_TIMEOUT_MS = 15_000;
const MAX_TITLE_LENGTH = 80;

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

function buildConversationTitle(roundId, branch) {
  const rawRound =
    typeof roundId === 'string' && roundId.trim().length > 0 ? roundId.trim() : 'round';
  const rawBranch =
    typeof branch === 'string' && branch.trim().length > 0 ? branch.trim() : 'branch';
  return `Review ${rawRound}: ${rawBranch}`
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
}

function parseJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractAgentApiError(err, prompt, fallbackMessage) {
  const parsed = parseJsonObject(err?.stdout);
  if (parsed?.error) {
    return new Error(String(parsed.error));
  }
  const rawMessage = err instanceof Error ? err.message : String(err);
  const sanitized = prompt.length > 0 ? rawMessage.replaceAll(prompt, '<prompt>') : rawMessage;
  return new Error(sanitized || fallbackMessage);
}

function extractConversationId(parsed) {
  const candidates = [
    parsed?.response?.conversationId,
    parsed?.response?.conversation_id,
    parsed?.conversationId,
    parsed?.conversation_id,
    parsed?.conversation?.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

/**
 * Parses stdout from `agy models` into deduplicated `{ id, label }` options.
 * Accepts tab-delimited or multi-space padded rows, ignores blank/status lines,
 * and drops IDs rejected by `isValidModelId`.
 *
 * @param {string} stdout
 * @returns {Array<{ id: string, label: string }>}
 */
export function parseAgyModelsOutput(stdout) {
  if (typeof stdout !== 'string' || stdout.length === 0) return [];
  const seen = new Set();
  const models = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = /^(\S+)(?:\t+|\s{2,})(.+)$/.exec(line);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!isValidModelId(id) || label.length === 0 || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

/**
 * Creates an async `agentapi` client with per-conversation `projectId` caching
 * and cached `agy models` discovery.
 *
 * @param {{
 *   fallbackProjectId?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   execFileImpl?: (file: string, args: string[], options?: object) => Promise<{ stdout: string, stderr: string }>,
 *   modelsCacheTtlMs?: number,
 * }} [options]
 */
export function createAgentClient({
  fallbackProjectId = '',
  env = process.env,
  execFileImpl = execFilePromisified,
  modelsCacheTtlMs = DEFAULT_MODELS_CACHE_TTL_MS,
} = {}) {
  const baseEnv = env ?? process.env;
  const normalizedFallback = normalizeProjectId(fallbackProjectId) || null;
  const cacheTtlMs =
    Number.isFinite(modelsCacheTtlMs) && modelsCacheTtlMs >= 0
      ? modelsCacheTtlMs
      : DEFAULT_MODELS_CACHE_TTL_MS;
  const projectIdCache = new Map();
  let modelsCache = null;
  let modelsInFlight = null;
  let modelsRefreshInFlight = null;
  let modelsGeneration = 0;

  async function listModels({ refresh = false } = {}) {
    if (!refresh && modelsCache && Date.now() < modelsCache.expiresAt) {
      return modelsCache.value;
    }
    if (refresh) {
      if (modelsRefreshInFlight) {
        return modelsRefreshInFlight;
      }
    } else if (modelsInFlight) {
      return modelsInFlight;
    }

    const flightGen = ++modelsGeneration;
    const agyExe =
      typeof baseEnv?.ANTIGRAVITY_AGY_EXE === 'string' &&
      baseEnv.ANTIGRAVITY_AGY_EXE.trim().length > 0
        ? baseEnv.ANTIGRAVITY_AGY_EXE.trim()
        : 'agy';

    const flight = (async () => {
      try {
        const result = await execFileImpl(agyExe, ['models'], {
          env: { ...baseEnv },
          timeout: MODELS_TIMEOUT_MS,
          encoding: 'utf8',
        });
        const models = parseAgyModelsOutput(
          typeof result?.stdout === 'string' ? result.stdout : '',
        );
        if (models.length === 0) {
          return {
            models: [],
            tiers: DEFAULT_MODEL_TIERS.map((tier) => ({ ...tier })),
            source: 'fallback',
            cachedAt: null,
            error: 'agy models returned no models',
          };
        }
        const payload = {
          models,
          tiers: DEFAULT_MODEL_TIERS.map((tier) => ({ ...tier })),
          source: 'cli',
          cachedAt: new Date().toISOString(),
          error: null,
        };
        if (flightGen === modelsGeneration) {
          modelsCache = { value: payload, expiresAt: Date.now() + cacheTtlMs };
        }
        return payload;
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : String(err);
        return {
          models: [],
          tiers: DEFAULT_MODEL_TIERS.map((tier) => ({ ...tier })),
          source: 'fallback',
          cachedAt: null,
          error: rawMessage || 'agy models failed',
        };
      }
    })();

    modelsInFlight = flight;
    if (refresh) {
      modelsRefreshInFlight = flight;
    }
    flight.finally(() => {
      if (modelsInFlight === flight) {
        modelsInFlight = null;
      }
      if (modelsRefreshInFlight === flight) {
        modelsRefreshInFlight = null;
      }
    });

    return flight;
  }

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

  async function dispatchReviewCommand({
    mode,
    roundId,
    roundMdPath,
    commentCount,
    repoRoot,
    branch,
    model = null,
    projectConversationId = null,
    buildSubArgs,
    fallbackError,
  }) {
    if (mode !== 'quick-fix' && mode !== 'plan') {
      throw new Error(`Unsupported review message mode: ${String(mode)}`);
    }

    const normalizedModel = normalizeModelId(model);
    const projectId = projectConversationId
      ? await getProjectId(projectConversationId)
      : normalizedFallback;
    const prompt = buildReviewPrompt({
      mode,
      roundId,
      roundMdPath,
      commentCount,
      repoRoot,
      branch,
    });
    const subArgs = buildSubArgs({ normalizedModel, prompt });
    const { file, args } = buildAgentApiInvocation(subArgs, baseEnv);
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
      throw extractAgentApiError(err, prompt, fallbackError);
    }

    const parsed = parseJsonObject(result?.stdout);
    if (parsed?.error) {
      throw new Error(String(parsed.error));
    }

    return { projectId, parsed };
  }

  async function sendReviewMessage(
    conversationId,
    { mode, roundId, roundMdPath, commentCount, repoRoot, branch, model = null },
  ) {
    if (typeof conversationId !== 'string' || conversationId.trim().length === 0) {
      throw new Error('conversationId is required to send review message');
    }

    const { projectId } = await dispatchReviewCommand({
      mode,
      roundId,
      roundMdPath,
      commentCount,
      repoRoot,
      branch,
      model,
      projectConversationId: conversationId,
      buildSubArgs: ({ normalizedModel, prompt }) =>
        normalizedModel
          ? ['send-message', '--as-user', `--model=${normalizedModel}`, conversationId, prompt]
          : ['send-message', conversationId, prompt],
      fallbackError: 'send-message failed',
    });

    return { ok: true, projectId };
  }

  async function startReviewConversation({
    mode,
    roundId,
    roundMdPath,
    commentCount,
    repoRoot,
    branch,
    model = null,
    sourceConversationId = null,
  }) {
    const { projectId, parsed } = await dispatchReviewCommand({
      mode,
      roundId,
      roundMdPath,
      commentCount,
      repoRoot,
      branch,
      model,
      projectConversationId: sourceConversationId,
      buildSubArgs: ({ normalizedModel, prompt }) => {
        const title = buildConversationTitle(roundId, branch);
        const subArgs = ['new-conversation'];
        if (normalizedModel) {
          subArgs.push(`--model=${normalizedModel}`);
        }
        subArgs.push(`--title=${title}`, prompt);
        return subArgs;
      },
      fallbackError: 'new-conversation failed',
    });

    return {
      ok: true,
      projectId,
      conversationId: extractConversationId(parsed),
    };
  }

  return {
    getProjectId,
    listModels,
    sendReviewMessage,
    startReviewConversation,
  };
}
