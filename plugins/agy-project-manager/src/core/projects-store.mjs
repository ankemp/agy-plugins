import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileUriToPath } from './paths.mjs';

export const EXCLUDED_PROJECT_FILES = new Set([
  'default-cli-project.json',
  'outside-of-project.json',
]);

const PROJECT_IO_CONCURRENCY = 64;

/**
 * Run an async worker across items with a bounded worker pool.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<void>} fn
 * @returns {Promise<void>}
 */
async function mapPool(items, limit, fn) {
  if (items.length === 0) {
    return;
  }
  const normalizedLimit = Number.isInteger(limit) && limit > 0 ? limit : 1;
  const workerCount = Math.min(normalizedLimit, items.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await fn(items[idx], idx);
      }
    }),
  );
}

/**
 * Read and parse a single project JSON file along with its mtimeMs.
 * @param {string} filePath
 * @returns {Promise<{ data: Record<string, unknown>, mtimeMs: number }>}
 */
export async function readProjectFile(filePath) {
  const [stat, raw] = await Promise.all([fs.stat(filePath), fs.readFile(filePath, 'utf8')]);
  return {
    data: JSON.parse(raw),
    mtimeMs: stat.mtimeMs,
  };
}

function parseProjectResources(data) {
  const items = Array.isArray(data?.projectResources?.resources)
    ? data.projectResources.resources
    : [];

  const parsed = [];
  for (const item of items) {
    if (typeof item?.gitFolder?.folderUri === 'string') {
      parsed.push({
        type: 'git',
        folderUri: item.gitFolder.folderUri,
        fsPath: fileUriToPath(item.gitFolder.folderUri),
        defaultBranch: item.gitFolder.defaultBranch ?? null,
      });
    } else if (typeof item?.folderUri === 'string') {
      parsed.push({
        type: 'folder',
        folderUri: item.folderUri,
        fsPath: fileUriToPath(item.folderUri),
        defaultBranch: null,
      });
    }
  }
  return parsed;
}

function parseEnvironments(data) {
  const envs = Array.isArray(data?.environments?.environments)
    ? data.environments.environments
    : [];

  return envs
    .filter((env) => env && typeof env === 'object')
    .map((env) => {
      const resources = Array.isArray(env?.resources?.resources) ? env.resources.resources : [];
      const folderUris = resources
        .map((r) => r?.folderUri ?? r?.gitFolder?.folderUri)
        .filter((uri) => typeof uri === 'string');

      return {
        id: String(env.id ?? ''),
        name: String(env.name ?? ''),
        folderUris,
      };
    });
}

async function readProjectEntries(projectsDir, { excludeInternal = false } = {}) {
  let entries;
  try {
    entries = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const candidateEntries = entries.filter((entry) => {
    if (!(entry.isFile() || entry.isSymbolicLink()) || !entry.name.endsWith('.json')) {
      return false;
    }
    if (excludeInternal && EXCLUDED_PROJECT_FILES.has(entry.name)) {
      return false;
    }
    return true;
  });

  const parsedEntries = new Array(candidateEntries.length);
  await mapPool(candidateEntries, PROJECT_IO_CONCURRENCY, async (entry, idx) => {
    const filePath = path.join(projectsDir, entry.name);
    let parsed;
    try {
      parsed = await readProjectFile(filePath);
    } catch {
      return;
    }

    const { data, mtimeMs } = parsed;
    if (!data || typeof data !== 'object') {
      return;
    }
    if (excludeInternal && Boolean(data.sidecar)) {
      return;
    }

    parsedEntries[idx] = { name: entry.name, filePath, data, mtimeMs };
  });

  return parsedEntries.filter(Boolean);
}

function buildUserProject({ name: entryName, filePath, data, mtimeMs }, environments) {
  const fallbackId = path.basename(entryName, '.json');
  const id = String(data.id ?? fallbackId);
  const name = String(data.name ?? id);

  return {
    id,
    name,
    filePath,
    mtimeMs,
    projectResources: parseProjectResources(data),
    environments,
    raw: data,
  };
}

async function addEnvironmentReferencedPaths(environments, referenced, seenFsPaths) {
  const pendingRealpaths = [];
  for (const env of environments) {
    for (const uri of env.folderUris) {
      const fsPath = fileUriToPath(uri);
      if (!fsPath) continue;
      const resolved = path.resolve(fsPath);
      referenced.add(resolved);
      if (seenFsPaths.has(resolved)) continue;
      seenFsPaths.add(resolved);
      pendingRealpaths.push(fsPath);
    }
  }

  await mapPool(pendingRealpaths, PROJECT_IO_CONCURRENCY, async (fsPath) => {
    try {
      referenced.add(await fs.realpath(fsPath));
    } catch {
      // Path may not exist on disk yet/anymore; resolved path is already recorded.
    }
  });
}

/**
 * Single-pass loader that reads every *.json file in projectsDir once and returns both
 * sorted user projects (excluding internal/sidecar files) and the full set of referenced
 * worktree paths across ALL project files (including internal and sidecar projects).
 *
 * @param {string} projectsDir
 * @returns {Promise<{
 *   projects: Array<Record<string, unknown>>,
 *   referencedWorktreePaths: Set<string>,
 * }>}
 */
export async function loadProjectsAndReferencedPaths(projectsDir) {
  const entries = await readProjectEntries(projectsDir, { excludeInternal: false });
  const projects = [];
  const referencedWorktreePaths = new Set();
  const seenFsPaths = new Set();
  const allEnvironments = [];

  for (const entry of entries) {
    const environments = parseEnvironments(entry.data);
    allEnvironments.push(...environments);

    const isInternal = EXCLUDED_PROJECT_FILES.has(entry.name) || Boolean(entry.data.sidecar);
    if (!isInternal) {
      projects.push(buildUserProject(entry, environments));
    }
  }

  await addEnvironmentReferencedPaths(allEnvironments, referencedWorktreePaths, seenFsPaths);

  projects.sort((a, b) => a.name.localeCompare(b.name));
  return { projects, referencedWorktreePaths };
}

/**
 * List user projects from projectsDir, excluding internal/sidecar/backup files.
 * Skips unreadable/corrupt JSON files and dangling symlinks.
 * @param {string} projectsDir
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function listUserProjects(projectsDir) {
  const entries = await readProjectEntries(projectsDir, { excludeInternal: true });
  const projects = entries.map((entry) => buildUserProject(entry, parseEnvironments(entry.data)));

  projects.sort((a, b) => a.name.localeCompare(b.name));
  return projects;
}

/**
 * Collect all worktree filesystem paths referenced by ANY *.json project file
 * (including internal sidecar, default-cli-project.json, and outside-of-project.json).
 * @param {string} projectsDir
 * @returns {Promise<Set<string>>}
 */
export async function listAllReferencedWorktreePaths(projectsDir) {
  const entries = await readProjectEntries(projectsDir, { excludeInternal: false });
  const referenced = new Set();
  const seenFsPaths = new Set();
  const allEnvironments = [];

  for (const { data } of entries) {
    allEnvironments.push(...parseEnvironments(data));
  }

  await addEnvironmentReferencedPaths(allEnvironments, referenced, seenFsPaths);
  return referenced;
}

/**
 * Atomically update environments.environments in a project JSON file after verifying mtimeMs.
 * Preserves all unmanaged top-level keys and updates updatedAt.
 * @param {string} filePath
 * @param {number} expectedMtimeMs
 * @param {(envs: Array<Record<string, unknown>>) => Array<Record<string, unknown>>} mutateEnvs
 * @returns {Promise<{ updated: boolean, newMtimeMs: number, data: Record<string, unknown> }>}
 */
export async function atomicUpdateProjectEnvironments(filePath, expectedMtimeMs, mutateEnvs) {
  const stat = await fs.stat(filePath);
  if (!Number.isFinite(expectedMtimeMs) || Math.abs(stat.mtimeMs - expectedMtimeMs) > 1) {
    const err = new Error(`Project file modified externally: ${filePath}`);
    err.code = 'MTIME_CONFLICT';
    throw err;
  }

  const rawText = await fs.readFile(filePath, 'utf8');
  const data = JSON.parse(rawText);
  const currentEnvs = Array.isArray(data?.environments?.environments)
    ? data.environments.environments
    : [];

  const nextEnvs = mutateEnvs(structuredClone(currentEnvs));
  const next = {
    ...data,
    environments: {
      ...(data.environments && typeof data.environments === 'object' ? data.environments : {}),
      environments: nextEnvs,
    },
    updatedAt: new Date().toISOString(),
  };

  const tmpPath = `${filePath}.tmp.${randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8');
    await fs.rename(tmpPath, filePath);
    const newStat = await fs.stat(filePath);
    return {
      updated: true,
      newMtimeMs: newStat.mtimeMs,
      data: next,
    };
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}
