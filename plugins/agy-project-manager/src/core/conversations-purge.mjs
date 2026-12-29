import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeContainedPathAsync, tryRealpath } from './paths.mjs';
import { mapPool } from './async-utils.mjs';
import {
  buildConversationArtifactPaths,
  safeLstat,
  measureArtifactBytes,
  loadProjectConversations,
  computeConversationDiskBytes,
  measureConversationSetDiskBytes,
  isSafeConversationId,
} from './conversations-store.mjs';

const DAY_MS = 86_400_000;
const UNIT_MS = {
  days: DAY_MS,
  weeks: 7 * DAY_MS,
  months: 30 * DAY_MS,
};
const DEFAULT_PURGE_CONCURRENCY = 8;

function hasUsableServiceCredentials(lsAddress, csrfToken, fetchImpl) {
  if (!lsAddress || !csrfToken || typeof fetchImpl !== 'function') {
    return false;
  }
  const trimmedAddress = String(lsAddress).trim().replace(/\/+$/, '');
  return Boolean(trimmedAddress.replace(/^https?:\/\//i, ''));
}

/**
 * Compute epoch millisecond cutoff for age-based conversation purging.
 * @param {number} amount
 * @param {'days' | 'weeks' | 'months'} unit
 * @param {number} [nowMs]
 * @returns {number}
 */
export function computeCutoffMs(amount, unit, nowMs = Date.now()) {
  if (!Number.isInteger(amount) || amount < 1 || amount > 3650) {
    throw new RangeError(`Invalid amount: ${String(amount)} (expected integer 1..3650)`);
  }
  if (typeof unit !== 'string' || !Object.hasOwn(UNIT_MS, unit)) {
    throw new RangeError(`Invalid unit: ${String(unit)} (expected days, weeks, or months)`);
  }
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`Invalid nowMs: ${String(nowMs)}`);
  }
  return nowMs - amount * UNIT_MS[unit];
}

/**
 * Attempt to delete a conversation via the running Antigravity Language Server Connect endpoint.
 * @param {string} conversationId
 * @param {{ lsAddress?: string, csrfToken?: string, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<{ ok: boolean, fallbackAllowed: boolean, transportError?: boolean, error?: string }>}
 */
export async function deleteConversationViaService(conversationId, opts = {}) {
  if (!isSafeConversationId(conversationId)) {
    return {
      ok: false,
      fallbackAllowed: false,
      error: `INVALID_CONVERSATION_ID: ${String(conversationId)}`,
    };
  }

  const { lsAddress, csrfToken, fetchImpl = fetch } = opts || {};
  if (!lsAddress || !csrfToken) {
    return { ok: false, fallbackAllowed: true, error: 'LS_UNAVAILABLE' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, fallbackAllowed: true, error: 'FETCH_UNAVAILABLE' };
  }

  const trimmedAddress = String(lsAddress).trim().replace(/\/+$/, '');
  const hasScheme = /^https?:\/\//i.test(trimmedAddress);
  const baseUrl = hasScheme ? trimmedAddress : `http://${trimmedAddress}`;
  if (!trimmedAddress.replace(/^https?:\/\//i, '')) {
    return { ok: false, fallbackAllowed: true, error: 'LS_UNAVAILABLE' };
  }

  const url = `${baseUrl}/product.v1.ConversationService/DeleteConversation`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': String(csrfToken),
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(10_000),
    });

    if (res?.ok) {
      return { ok: true, fallbackAllowed: false };
    }
    return {
      ok: false,
      fallbackAllowed: true,
      error: `HTTP_${res?.status ?? 'ERROR'}`,
    };
  } catch (err) {
    return {
      ok: false,
      fallbackAllowed: true,
      transportError: true,
      error: err?.message || String(err),
    };
  }
}

/**
 * Safely delete all on-disk artifacts for the given conversation IDs inside antigravityDir.
 * Skips symlinks without dereferencing their targets, and preserves annotations/<id>.pbtxt
 * if any prior artifact deletion for that conversation fails.
 * @param {string} antigravityDir
 * @param {string[]} conversationIds
 * @param {{ rmImpl?: typeof fs.rm, preMeasuredBytes?: number, rootRealpath?: string | null }} [opts]
 * @returns {Promise<{ deletedPaths: string[], freedBytes: number, errors: Array<{ path: string, message: string }> }>}
 */
export async function deleteConversationFiles(antigravityDir, conversationIds, opts = {}) {
  const { rmImpl = fs.rm, preMeasuredBytes } = opts || {};
  const hasPreMeasuredBytes =
    typeof preMeasuredBytes === 'number' && Number.isFinite(preMeasuredBytes);
  const deletedPaths = [];
  let deletedMeasuredBytes = 0;
  let deletedDirCount = 0;
  const undeletedCandidates = [];
  const errors = [];

  if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
    return { deletedPaths, freedBytes: 0, errors };
  }
  if (typeof antigravityDir !== 'string' || !antigravityDir) {
    return {
      deletedPaths,
      freedBytes: 0,
      errors: [{ path: String(antigravityDir ?? ''), message: 'antigravityDir is required' }],
    };
  }

  const uniqueIds = [];
  const seen = new Set();
  for (const id of conversationIds) {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  const validIds = [];
  for (const id of uniqueIds) {
    if (!isSafeConversationId(id)) {
      errors.push({ path: String(id), message: `Invalid conversation ID: ${String(id)}` });
      continue;
    }
    validIds.push(id);
  }

  const antigravityRootRealpath =
    validIds.length > 0
      ? opts && Object.hasOwn(opts, 'rootRealpath') && opts.rootRealpath !== undefined
        ? opts.rootRealpath
        : await tryRealpath(antigravityDir)
      : null;
  const containmentOpts = { rootRealpath: antigravityRootRealpath };

  const deleteSingleArtifact = async (candidate) => {
    const lexicalStat = await safeLstat(candidate);
    if (!lexicalStat || lexicalStat.isSymbolicLink()) {
      return;
    }
    const safePath = await assertSafeContainedPathAsync(candidate, antigravityDir, containmentOpts);
    const isDir = lexicalStat.isDirectory();
    let bytes = 0;
    if (lexicalStat.isFile()) {
      bytes = lexicalStat.size;
    } else if (isDir && !hasPreMeasuredBytes) {
      bytes = await measureArtifactBytes(candidate, antigravityDir, containmentOpts);
    }
    await rmImpl(safePath, { recursive: true, force: true });
    deletedPaths.push(safePath);
    if (isDir) {
      deletedDirCount += 1;
    }
    deletedMeasuredBytes += bytes;
  };

  await mapPool(validIds, DEFAULT_PURGE_CONCURRENCY, async (id) => {
    const candidates = buildConversationArtifactPaths(antigravityDir, id);
    const dataCandidates = candidates.slice(0, -1);
    const annotationCandidate = candidates[candidates.length - 1];
    let hadErrorForId = false;

    await Promise.all(
      dataCandidates.map(async (candidate) => {
        try {
          await deleteSingleArtifact(candidate);
        } catch (err) {
          hadErrorForId = true;
          undeletedCandidates.push(candidate);
          errors.push({ path: candidate, message: err?.message || String(err) });
        }
      }),
    );

    if (hadErrorForId) {
      undeletedCandidates.push(annotationCandidate);
      return;
    }

    try {
      await deleteSingleArtifact(annotationCandidate);
    } catch (err) {
      undeletedCandidates.push(annotationCandidate);
      errors.push({ path: annotationCandidate, message: err?.message || String(err) });
    }
  });

  let freedBytes;
  if (hasPreMeasuredBytes) {
    if (errors.length === 0) {
      freedBytes = deletedPaths.length > 0 ? preMeasuredBytes : 0;
    } else if (deletedDirCount === 0) {
      freedBytes = deletedMeasuredBytes;
    } else {
      let remainingBytes = 0;
      for (const candidate of undeletedCandidates) {
        remainingBytes += await measureArtifactBytes(candidate, antigravityDir, containmentOpts);
      }
      freedBytes = Math.max(
        deletedMeasuredBytes,
        Math.min(preMeasuredBytes, preMeasuredBytes - remainingBytes),
      );
    }
  } else {
    freedBytes = deletedMeasuredBytes;
  }

  return { deletedPaths, freedBytes, errors };
}

function resolvePurgeMethod(serviceCount, diskCount) {
  if (serviceCount > 0 && diskCount > 0) return 'mixed';
  if (serviceCount > 0) return 'service';
  if (diskCount > 0) return 'disk';
  return 'none';
}

/**
 * Purge archived conversations for a project older than the specified age cutoff.
 * Prefers Language Server DeleteConversation and falls back to contained disk deletion when unavailable.
 *
 * @param {{ antigravityDir?: string, worktreesDir?: string }} config
 * @param {{
 *   projectId: string,
 *   amount: number,
 *   unit: 'days' | 'weeks' | 'months',
 *   dryRun?: boolean,
 *   nowMs?: number,
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   rmImpl?: typeof fs.rm,
 *   concurrency?: number
 * }} params
 */
export async function purgeArchivedConversations(config = {}, params = {}) {
  const dryRun = Boolean(params?.dryRun);
  const projectId = typeof params?.projectId === 'string' ? params.projectId : '';
  const nowMs = params?.nowMs ?? Date.now();
  const env = params?.env ?? process.env;
  const fetchImpl = params?.fetchImpl ?? fetch;
  const rmImpl = params?.rmImpl ?? fs.rm;
  const concurrency =
    Number.isInteger(params?.concurrency) && params.concurrency > 0
      ? params.concurrency
      : DEFAULT_PURGE_CONCURRENCY;

  const cutoffMs = computeCutoffMs(params?.amount, params?.unit, nowMs);
  const antigravityDir =
    config?.antigravityDir || (config?.worktreesDir ? path.dirname(config.worktreesDir) : null);

  const buildPurgeResult = (fields) => ({
    ok: true,
    dryRun,
    projectId,
    cutoffMs,
    matchedCount: 0,
    matchedBytes: 0,
    skippedRunningCount: 0,
    deletedCount: 0,
    freedBytes: 0,
    method: 'none',
    errors: [],
    ...fields,
  });

  if (!antigravityDir) {
    return buildPurgeResult({
      ok: false,
      errors: [{ conversationId: '', message: 'antigravityDir is required' }],
    });
  }

  if (!projectId) {
    return buildPurgeResult({
      ok: false,
      errors: [{ conversationId: '', message: 'projectId is required' }],
    });
  }

  const conversationMap = await loadProjectConversations(antigravityDir, {
    projectId,
    includeBrainBytes: false,
    measureDiskBytes: false,
  });
  const projectSummary = conversationMap.get(projectId);
  if (!projectSummary) {
    return buildPurgeResult({});
  }

  let skippedRunningCount = 0;
  const toPurge = [];
  for (const conv of projectSummary.archivedConversations) {
    if (conv.archivedAtMs === null || conv.archivedAtMs > cutoffMs) {
      continue;
    }
    if (conv.isRunning) {
      skippedRunningCount += 1;
      continue;
    }
    toPurge.push(conv);
  }

  const matchedCount = toPurge.length;
  const matchedBytes =
    matchedCount > 0
      ? await measureConversationSetDiskBytes(antigravityDir, toPurge, { includeBrainBytes: true })
      : 0;

  if (dryRun || matchedCount === 0) {
    return buildPurgeResult({
      matchedCount,
      matchedBytes,
      skippedRunningCount,
    });
  }

  const lsAddress = env?.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env?.ANTIGRAVITY_CSRF_TOKEN;
  const hasServiceCreds = hasUsableServiceCredentials(lsAddress, csrfToken, fetchImpl);
  let lsCircuitOpen = !hasServiceCreds;

  let serviceCount = 0;
  let diskCount = 0;
  let deletedCount = 0;
  let freedBytes = 0;
  const errors = [];

  const antigravityRootRealpath = await tryRealpath(antigravityDir);

  const purgeSingleConversation = async (conv) => {
    const idsToDelete = [conv.id, ...(Array.isArray(conv.descendantIds) ? conv.descendantIds : [])];
    const safeIds = idsToDelete.filter((id) => isSafeConversationId(id));
    const hasNumericDiskBytes =
      typeof conv.diskBytes === 'number' && Number.isFinite(conv.diskBytes);

    if (!lsCircuitOpen) {
      const preMeasuredBytes = hasNumericDiskBytes
        ? conv.diskBytes
        : await computeConversationDiskBytes(antigravityDir, safeIds, {
            rootRealpath: antigravityRootRealpath,
          });

      const svcRes = await deleteConversationViaService(conv.id, {
        lsAddress,
        csrfToken,
        fetchImpl,
      });

      if (svcRes.ok) {
        deletedCount += 1;
        freedBytes += preMeasuredBytes;
        serviceCount += 1;
        return;
      }

      if (svcRes.transportError) {
        lsCircuitOpen = true;
      }

      if (!svcRes.fallbackAllowed) {
        errors.push({
          conversationId: conv.id,
          message: svcRes.error || 'Service deletion rejected without fallback',
        });
        return;
      }
    }

    const diskRes = await deleteConversationFiles(antigravityDir, idsToDelete, {
      rmImpl,
      preMeasuredBytes: hasNumericDiskBytes ? conv.diskBytes : undefined,
      rootRealpath: antigravityRootRealpath,
    });
    freedBytes += diskRes.freedBytes;
    if (diskRes.errors.length === 0) {
      deletedCount += 1;
      diskCount += 1;
    } else {
      if (diskRes.deletedPaths.length > 0) {
        diskCount += 1;
      }
      for (const err of diskRes.errors) {
        errors.push({
          conversationId: conv.id,
          message: `${err.path}: ${err.message}`,
        });
      }
    }
  };

  if (hasServiceCreds) {
    await purgeSingleConversation(toPurge[0]);
    if (toPurge.length > 1) {
      await mapPool(toPurge.slice(1), concurrency, purgeSingleConversation);
    }
  } else {
    await mapPool(toPurge, concurrency, purgeSingleConversation);
  }

  return buildPurgeResult({
    ok: errors.length === 0,
    matchedCount,
    matchedBytes,
    skippedRunningCount,
    deletedCount,
    freedBytes,
    method: resolvePurgeMethod(serviceCount, diskCount),
    errors,
  });
}
