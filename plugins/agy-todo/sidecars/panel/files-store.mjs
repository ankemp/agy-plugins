import { createReadStream, promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Prefix, writeBufferAtomicAsync, writeJsonAtomicAsync } from '@agy/plugin-utils';

import { createKeyedQueue, quarantineCorruptFile, resolveDataDir } from './store-utils.mjs';
import { NotFoundError, ValidationError, resolveProjectAsync, withFileLock } from './store.mjs';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_READ_LINES = 800;
export const DEFAULT_MAX_READ_BYTES = 46080;
export const VALID_EDITORS = ['system', 'subl', 'code', 'cursor', 'agy', 'custom'];

const WINDOWS_UNSAFE_FILENAME_RE = /[&|^%!<>:"?*]/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*\.|$)/i;

/**
 * Validate and normalize a single-segment managed filename.
 * Rejects empty names, dot segments, path separators, control characters,
 * Windows-unsafe filesystem/shell characters, and Windows reserved device names.
 */
export function sanitizeFileName(rawName) {
  if (typeof rawName !== 'string') {
    throw new ValidationError('Filename must be a string');
  }
  const trimmed = rawName.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    throw new ValidationError('Filename is invalid or empty');
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects ASCII control characters in filenames
  if (/[/\\]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ValidationError('Filename contains forbidden path separators or control characters');
  }
  if (WINDOWS_UNSAFE_FILENAME_RE.test(trimmed)) {
    throw new ValidationError('Filename contains forbidden characters');
  }
  if (WINDOWS_RESERVED_NAME_RE.test(trimmed)) {
    throw new ValidationError('Filename uses a reserved Windows device name');
  }
  if (basename(trimmed) !== trimmed) {
    throw new ValidationError('Filename must be a single path segment');
  }
  return trimmed;
}

async function pathExistsAsync(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a non-colliding filename inside `dirPath` by appending `-2`, `-3`, etc. before the extension.
 */
export async function resolveUniqueFileNameAsync(dirPath, desiredName) {
  const clean = sanitizeFileName(desiredName);
  if (!(await pathExistsAsync(join(dirPath, clean)))) {
    return clean;
  }

  const ext = extname(clean);
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  let counter = 2;
  while (true) {
    const candidate = `${stem}-${counter}${ext}`;
    if (!(await pathExistsAsync(join(dirPath, candidate)))) {
      return candidate;
    }
    counter += 1;
  }
}

function resolveImportSourcePath(sourcePath) {
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
    throw new ValidationError('Source file path is required');
  }
  const raw = sourcePath.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects ASCII control characters in import paths
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ValidationError('Source file path contains invalid control characters');
  }

  if (/^file:/i.test(raw)) {
    try {
      return fileURLToPath(raw);
    } catch {
      throw new ValidationError('Invalid file:// source URI');
    }
  }
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) {
    throw new ValidationError('Unsupported source path URI scheme');
  }
  if (raw === '~') {
    return homedir();
  }
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return join(homedir(), raw.slice(2));
  }
  return resolve(raw);
}

async function assertContainedPathAsync(scopeDir, targetPath, precomputedRealDir = null) {
  let lst;
  try {
    lst = await fsp.lstat(targetPath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      throw new NotFoundError(`File not found: ${basename(targetPath)}`);
    }
    throw error;
  }

  let realDir = precomputedRealDir;
  if (!realDir) {
    try {
      realDir = await fsp.realpath(scopeDir);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        throw new NotFoundError(`File not found: ${basename(targetPath)}`);
      }
      throw new ValidationError('Managed file path cannot be resolved inside storage');
    }
  }

  const prefix = realDir.endsWith(sep) ? realDir : `${realDir}${sep}`;
  const name = basename(targetPath);
  if (!lst.isSymbolicLink() && dirname(targetPath) === scopeDir && name !== '.' && name !== '..') {
    if (!lst.isFile()) {
      throw new ValidationError('Managed path is not a regular file');
    }
    return { realPath: `${prefix}${name}`, stat: lst };
  }

  let realTarget;
  try {
    realTarget = await fsp.realpath(targetPath);
  } catch {
    throw new ValidationError('Managed file path cannot be resolved inside storage');
  }

  if (!realTarget.startsWith(prefix)) {
    throw new ValidationError('Managed file path escapes storage directory');
  }

  const st = await fsp.stat(realTarget);
  if (!st.isFile()) {
    throw new ValidationError('Managed path is not a regular file');
  }

  return { realPath: realTarget, stat: st };
}

async function resolveExistingContainedPathAsync(scopeDir, targetPath) {
  try {
    await fsp.lstat(targetPath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return null;
    }
    throw error;
  }
  const { realPath } = await assertContainedPathAsync(scopeDir, targetPath);
  return realPath;
}

function validateReadSliceOptions({ encoding, startLine, endLine, byteOffset }) {
  if (encoding === 'base64') {
    if (startLine !== undefined || endLine !== undefined || byteOffset !== undefined) {
      throw new ValidationError(
        'startLine, endLine, and byteOffset are only supported for utf8 encoding',
      );
    }
    return;
  }
  if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) {
    throw new ValidationError('startLine must be an integer >= 1');
  }
  if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1)) {
    throw new ValidationError('endLine must be an integer >= 1');
  }
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    throw new ValidationError('endLine must be >= startLine');
  }
  if (byteOffset !== undefined && (!Number.isInteger(byteOffset) || byteOffset < 0)) {
    throw new ValidationError('byteOffset must be an integer >= 0');
  }
}

function sliceUtf8Buffer(buf, startByte, maxBytes) {
  let cutEnd = Math.min(buf.length, startByte + maxBytes);
  while (cutEnd > startByte && cutEnd < buf.length && (buf[cutEnd] & 0xc0) === 0x80) {
    cutEnd -= 1;
  }
  // If maxBytes < 4 falls inside the very first multi-byte char, include the whole char so paging advances.
  if (cutEnd === startByte && startByte < buf.length) {
    cutEnd = startByte + 1;
    while (cutEnd < buf.length && (buf[cutEnd] & 0xc0) === 0x80) {
      cutEnd += 1;
    }
  }
  return {
    text: buf.subarray(startByte, cutEnd).toString('utf8'),
    nextByteOffset: cutEnd < buf.length ? cutEnd : undefined,
  };
}

const READ_STREAM_HIGH_WATER_MARK = 64 * 1024;
const LIST_CONCURRENCY = 16;

async function readUtf8LineSliceStream(filePath, { effectiveStart, maxPossibleEnd }) {
  const stream = createReadStream(filePath, { highWaterMark: READ_STREAM_HIGH_WATER_MARK });
  const selectedChunks = [];
  let totalBytes = 0;
  let lastByte = -1;
  let newlineCount = 0;
  let currentLine = 1;

  for await (const chunk of stream) {
    if (chunk.length === 0) {
      continue;
    }
    totalBytes += chunk.length;
    lastByte = chunk[chunk.length - 1];

    if (currentLine > maxPossibleEnd) {
      let nl = chunk.indexOf(0x0a, 0);
      while (nl !== -1) {
        newlineCount += 1;
        nl = chunk.indexOf(0x0a, nl + 1);
      }
      continue;
    }

    let sliceStart = currentLine >= effectiveStart ? 0 : -1;
    let sliceEnd = -1;
    let pos = 0;

    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos);
      if (nl === -1) {
        if (currentLine >= effectiveStart && currentLine <= maxPossibleEnd) {
          if (sliceStart === -1) {
            sliceStart = pos;
          }
          sliceEnd = chunk.length;
        }
        break;
      }

      newlineCount += 1;
      if (currentLine >= effectiveStart && currentLine <= maxPossibleEnd) {
        if (sliceStart === -1) {
          sliceStart = pos;
        }
        sliceEnd = nl + 1;
      }
      currentLine += 1;
      pos = nl + 1;

      if (currentLine === effectiveStart && pos < chunk.length) {
        sliceStart = pos;
      }
      if (currentLine > maxPossibleEnd) {
        let remNl = chunk.indexOf(0x0a, pos);
        while (remNl !== -1) {
          newlineCount += 1;
          remNl = chunk.indexOf(0x0a, remNl + 1);
        }
        break;
      }
    }

    if (sliceStart !== -1 && sliceEnd > sliceStart) {
      selectedChunks.push(chunk.subarray(sliceStart, sliceEnd));
    }
  }

  const totalLines = totalBytes === 0 ? 0 : lastByte === 0x0a ? newlineCount : newlineCount + 1;
  const selectedBuf = selectedChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(selectedChunks);
  return { totalLines, selectedBuf };
}

function buildFileEntry(name, filePath, stat, scope) {
  return {
    name,
    path: filePath,
    size: stat.size,
    updatedAt: stat.mtime.toISOString(),
    scope,
  };
}

function normalizeSettings(raw) {
  const defaultEditor =
    raw && typeof raw.defaultEditor === 'string' && VALID_EDITORS.includes(raw.defaultEditor)
      ? raw.defaultEditor
      : 'system';
  const customEditorCommand =
    raw && typeof raw.customEditorCommand === 'string' ? raw.customEditorCommand.trim() : '';

  if (defaultEditor === 'custom' && !customEditorCommand) {
    return { defaultEditor: 'system', customEditorCommand: '' };
  }
  return { defaultEditor, customEditorCommand };
}

/**
 * Create a serialized per-project and global file store with editor settings persistence.
 */
export function createFileStore(options = {}) {
  const dataDir = resolveDataDir(options);

  const maxFileBytes =
    typeof options.maxFileBytes === 'number' && options.maxFileBytes > 0
      ? options.maxFileBytes
      : MAX_FILE_BYTES;

  const maxReadLines =
    Number.isInteger(options.maxReadLines) && options.maxReadLines > 0
      ? options.maxReadLines
      : DEFAULT_MAX_READ_LINES;

  const maxReadBytes =
    Number.isInteger(options.maxReadBytes) && options.maxReadBytes > 0
      ? options.maxReadBytes
      : DEFAULT_MAX_READ_BYTES;

  const filesRoot = join(dataDir, 'files');
  const locksRoot = join(dataDir, 'locks', 'files');
  const settingsFile = join(dataDir, 'settings.json');
  const enqueueScope = createKeyedQueue();
  let settingsQueue = Promise.resolve();

  function scopeLockPath(scopeInfo) {
    return join(
      locksRoot,
      scopeInfo.scope === 'global' ? 'global.lock' : `project-${scopeInfo.projectKey}.lock`,
    );
  }

  function runScopeMutation(scopeInfo, task) {
    return enqueueScope(scopeInfo.scopeKey, () => withFileLock(scopeLockPath(scopeInfo), task));
  }

  function enqueueSettings(task) {
    const run = settingsQueue.then(task);
    settingsQueue = run.catch(() => {});
    return run;
  }

  async function resolveScope(scope, workspaceUri) {
    if (scope !== 'project' && scope !== 'global') {
      throw new ValidationError('scope must be "project" or "global"');
    }
    if (scope === 'global') {
      return {
        scope: 'global',
        projectKey: null,
        scopeKey: 'global',
        directory: join(filesRoot, 'global'),
      };
    }
    const project = await resolveProjectAsync(workspaceUri);
    return {
      scope: 'project',
      projectKey: project.projectKey,
      scopeKey: `project:${project.projectKey}`,
      directory: join(filesRoot, 'projects', project.projectKey),
    };
  }

  async function computeFilesVersion(scopeInfo) {
    let dirStat;
    let entries;
    try {
      [dirStat, entries] = await Promise.all([
        fsp.stat(scopeInfo.directory),
        fsp.readdir(scopeInfo.directory, { withFileTypes: true }),
      ]);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        return `f:${scopeInfo.scopeKey}:absent`;
      }
      throw error;
    }

    const candidates = entries.filter((entry) => !entry.name.includes('.tmp.'));
    const statParts = [];
    let nextIdx = 0;

    async function worker() {
      while (nextIdx < candidates.length) {
        const entry = candidates[nextIdx];
        nextIdx += 1;
        const candidate = join(scopeInfo.directory, entry.name);
        try {
          let st = await fsp.lstat(candidate);
          let sym = 0;
          if (st.isSymbolicLink()) {
            sym = 1;
            st = await fsp.stat(candidate);
          }
          if (st.isFile()) {
            statParts.push(`${entry.name}\0${st.mtimeMs}\0${st.size}\0${st.ino ?? 0}\0${sym}`);
          }
        } catch {
          // Ignore non-regular, disappeared, or broken symlink entries.
        }
      }
    }

    const workerCount = Math.min(LIST_CONCURRENCY, candidates.length);
    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    statParts.sort();
    const digest = sha256Prefix(
      `${dirStat.mtimeMs}\n${statParts.length}\n${statParts.join('\n')}`,
      16,
    );
    return `f:${scopeInfo.scopeKey}:${digest}`;
  }

  async function readFilesList(scopeInfo) {
    let entries;
    let realDir;
    try {
      [entries, realDir] = await Promise.all([
        fsp.readdir(scopeInfo.directory, { withFileTypes: true }),
        fsp.realpath(scopeInfo.directory),
      ]);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        return [];
      }
      throw error;
    }

    const candidates = entries.filter((entry) => !entry.name.includes('.tmp.'));
    const files = [];
    let nextIdx = 0;

    async function worker() {
      while (nextIdx < candidates.length) {
        const entry = candidates[nextIdx];
        nextIdx += 1;
        const candidate = join(scopeInfo.directory, entry.name);
        try {
          const { stat } = await assertContainedPathAsync(scopeInfo.directory, candidate, realDir);
          files.push(buildFileEntry(entry.name, candidate, stat, scopeInfo.scope));
        } catch {
          // Ignore non-regular or escaped entries when listing.
        }
      }
    }

    const workerCount = Math.min(LIST_CONCURRENCY, candidates.length);
    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name));
    return files;
  }

  async function loadSettingsAsync() {
    let rawText;
    try {
      rawText = await fsp.readFile(settingsFile, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { defaultEditor: 'system', customEditorCommand: '' };
      }
      await quarantineCorruptFile(settingsFile, 'settings');
      return { defaultEditor: 'system', customEditorCommand: '' };
    }

    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SyntaxError('Settings JSON root must be an object');
      }
      return normalizeSettings(parsed);
    } catch {
      await quarantineCorruptFile(settingsFile, 'settings');
      return { defaultEditor: 'system', customEditorCommand: '' };
    }
  }

  return {
    dataDir,

    async getFilesVersion(scope, workspaceUri) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      return enqueueScope(scopeInfo.scopeKey, () => computeFilesVersion(scopeInfo));
    },

    async listFilesConditional(scope, workspaceUri, knownVersion = null) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      return enqueueScope(scopeInfo.scopeKey, async () => {
        const version = await computeFilesVersion(scopeInfo);
        const isMatch =
          version &&
          (typeof knownVersion === 'function'
            ? knownVersion(version)
            : Boolean(knownVersion && version === knownVersion));
        if (isMatch) {
          return { unchanged: true, version };
        }
        return {
          unchanged: false,
          version,
          data: {
            scope: scopeInfo.scope,
            projectKey: scopeInfo.projectKey,
            directory: scopeInfo.directory,
            files: await readFilesList(scopeInfo),
          },
        };
      });
    },

    async listFiles(scope, workspaceUri) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      return enqueueScope(scopeInfo.scopeKey, async () => ({
        scope: scopeInfo.scope,
        projectKey: scopeInfo.projectKey,
        directory: scopeInfo.directory,
        files: await readFilesList(scopeInfo),
      }));
    },

    async saveFile({
      scope,
      workspaceUri,
      filename,
      content,
      encoding = 'utf8',
      overwrite = false,
      append = false,
      includeListing = true,
    } = {}) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      const cleanName = sanitizeFileName(filename);

      if (typeof content !== 'string') {
        throw new ValidationError('File content must be a string');
      }
      if (encoding !== 'utf8' && encoding !== 'base64') {
        throw new ValidationError('encoding must be "utf8" or "base64"');
      }
      if (typeof overwrite !== 'boolean') {
        throw new ValidationError('overwrite must be a boolean');
      }
      if (typeof append !== 'boolean') {
        throw new ValidationError('append must be a boolean');
      }
      if (typeof includeListing !== 'boolean') {
        throw new ValidationError('includeListing must be a boolean');
      }
      if (overwrite && append) {
        throw new ValidationError('overwrite and append cannot both be true');
      }

      const buffer = Buffer.from(content, encoding);
      if (buffer.length > maxFileBytes) {
        throw new ValidationError(`File exceeds maximum size of ${maxFileBytes} bytes`);
      }

      return runScopeMutation(scopeInfo, async () => {
        await fsp.mkdir(scopeInfo.directory, { recursive: true });
        let targetName;
        let destPath;
        let writeBuf = buffer;
        let existedBefore = false;

        if (append || overwrite) {
          targetName = cleanName;
          destPath = join(scopeInfo.directory, targetName);
          const existingRealPath = await resolveExistingContainedPathAsync(
            scopeInfo.directory,
            destPath,
          );
          if (existingRealPath !== null) {
            existedBefore = true;
            if (append) {
              const existingBuf = await fsp.readFile(existingRealPath);
              writeBuf = Buffer.concat([existingBuf, buffer]);
              if (writeBuf.length > maxFileBytes) {
                throw new ValidationError(`File exceeds maximum size of ${maxFileBytes} bytes`);
              }
            }
          }
        } else {
          targetName = await resolveUniqueFileNameAsync(scopeInfo.directory, cleanName);
          destPath = join(scopeInfo.directory, targetName);
        }

        await writeBufferAtomicAsync(destPath, writeBuf);
        const st = await fsp.stat(destPath);
        const savedFile = buildFileEntry(targetName, destPath, st, scopeInfo.scope);
        const result = {
          scope: scopeInfo.scope,
          savedFile,
          existedBefore,
        };
        if (includeListing) {
          result.files = await readFilesList(scopeInfo);
        }
        return result;
      });
    },

    async editFile({ scope, workspaceUri, filename, target, replacement } = {}) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      const cleanName = sanitizeFileName(filename);

      if (typeof target !== 'string' || target.length === 0) {
        throw new ValidationError('target must be a non-empty string');
      }
      if (typeof replacement !== 'string') {
        throw new ValidationError('replacement must be a string');
      }

      return runScopeMutation(scopeInfo, async () => {
        const targetPath = join(scopeInfo.directory, cleanName);
        const { realPath } = await assertContainedPathAsync(scopeInfo.directory, targetPath);
        const existingBuf = await fsp.readFile(realPath);
        if (existingBuf.includes(0)) {
          throw new ValidationError('Cannot edit binary file containing NUL bytes');
        }
        let existingText;
        try {
          existingText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            existingBuf,
          );
        } catch {
          throw new ValidationError('Cannot edit invalid UTF-8 file');
        }

        // Literal split/join avoids `$` substitution sequences interpreted by String.prototype.replaceAll.
        const parts = existingText.split(target);
        const replacements = parts.length - 1;
        if (replacements === 0) {
          throw new ValidationError('Target text not found in file');
        }

        const nextBuf = Buffer.from(parts.join(replacement), 'utf8');
        if (nextBuf.length > maxFileBytes) {
          throw new ValidationError(`File exceeds maximum size of ${maxFileBytes} bytes`);
        }

        await writeBufferAtomicAsync(targetPath, nextBuf);
        const st = await fsp.stat(targetPath);
        return {
          scope: scopeInfo.scope,
          file: buildFileEntry(cleanName, targetPath, st, scopeInfo.scope),
          replacements,
        };
      });
    },

    async importFileFromPath({ scope, workspaceUri, sourcePath } = {}) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      const resolvedSource = resolveImportSourcePath(sourcePath);

      let st;
      try {
        st = await fsp.stat(resolvedSource);
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
          throw new NotFoundError(`Source file not found: ${resolvedSource}`);
        }
        throw error;
      }

      if (!st.isFile()) {
        throw new ValidationError('Source path must point to a regular file');
      }
      if (st.size > maxFileBytes) {
        throw new ValidationError(`File exceeds maximum size of ${maxFileBytes} bytes`);
      }

      const cleanName = sanitizeFileName(basename(resolvedSource));
      const buffer = await fsp.readFile(resolvedSource);
      if (buffer.length > maxFileBytes) {
        throw new ValidationError(`File exceeds maximum size of ${maxFileBytes} bytes`);
      }

      return runScopeMutation(scopeInfo, async () => {
        await fsp.mkdir(scopeInfo.directory, { recursive: true });
        const uniqueName = await resolveUniqueFileNameAsync(scopeInfo.directory, cleanName);
        const destPath = join(scopeInfo.directory, uniqueName);
        await writeBufferAtomicAsync(destPath, buffer);
        const savedStat = await fsp.stat(destPath);
        const savedFile = buildFileEntry(uniqueName, destPath, savedStat, scopeInfo.scope);
        return {
          scope: scopeInfo.scope,
          files: await readFilesList(scopeInfo),
          savedFile,
        };
      });
    },

    async renameFile({ scope, workspaceUri, filename, newFilename } = {}) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      const cleanOld = sanitizeFileName(filename);
      const cleanNew = sanitizeFileName(newFilename);

      return runScopeMutation(scopeInfo, async () => {
        const oldPath = join(scopeInfo.directory, cleanOld);
        const { stat: oldStat } = await assertContainedPathAsync(scopeInfo.directory, oldPath);

        if (cleanOld === cleanNew) {
          return {
            scope: scopeInfo.scope,
            files: await readFilesList(scopeInfo),
            renamedFile: buildFileEntry(cleanOld, oldPath, oldStat, scopeInfo.scope),
          };
        }

        const uniqueNew = await resolveUniqueFileNameAsync(scopeInfo.directory, cleanNew);
        const newPath = join(scopeInfo.directory, uniqueNew);
        await fsp.rename(oldPath, newPath);
        const st = await fsp.stat(newPath);
        const renamedFile = buildFileEntry(uniqueNew, newPath, st, scopeInfo.scope);
        return {
          scope: scopeInfo.scope,
          files: await readFilesList(scopeInfo),
          renamedFile,
        };
      });
    },

    async deleteFile({ scope, workspaceUri, filename } = {}) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      const cleanName = sanitizeFileName(filename);

      return runScopeMutation(scopeInfo, async () => {
        const targetPath = join(scopeInfo.directory, cleanName);
        await assertContainedPathAsync(scopeInfo.directory, targetPath);
        await fsp.unlink(targetPath);
        return {
          scope: scopeInfo.scope,
          files: await readFilesList(scopeInfo),
        };
      });
    },

    async resolveManagedFilePath({ scope, workspaceUri, filename } = {}) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      const cleanName = sanitizeFileName(filename);

      return enqueueScope(scopeInfo.scopeKey, async () => {
        const targetPath = join(scopeInfo.directory, cleanName);
        const { realPath } = await assertContainedPathAsync(scopeInfo.directory, targetPath);
        return realPath;
      });
    },

    async readFile({
      scope,
      workspaceUri,
      filename,
      encoding = 'utf8',
      startLine,
      endLine,
      byteOffset,
    } = {}) {
      const scopeInfo = await resolveScope(scope, workspaceUri);
      const cleanName = sanitizeFileName(filename);
      if (encoding !== 'utf8' && encoding !== 'base64') {
        throw new ValidationError('encoding must be "utf8" or "base64"');
      }
      validateReadSliceOptions({ encoding, startLine, endLine, byteOffset });

      return enqueueScope(scopeInfo.scopeKey, async () => {
        const targetPath = join(scopeInfo.directory, cleanName);
        const { realPath, stat: st } = await assertContainedPathAsync(
          scopeInfo.directory,
          targetPath,
        );
        const file = buildFileEntry(cleanName, targetPath, st, scopeInfo.scope);

        if (encoding === 'base64') {
          const buf = await fsp.readFile(realPath);
          return {
            scope: scopeInfo.scope,
            file,
            content: buf.toString('base64'),
            encoding,
          };
        }

        const effectiveStart = startLine ?? 1;
        const maxPossibleEnd =
          endLine === undefined
            ? effectiveStart + maxReadLines - 1
            : Math.min(endLine, effectiveStart + maxReadLines - 1);
        const { totalLines, selectedBuf } = await readUtf8LineSliceStream(realPath, {
          effectiveStart,
          maxPossibleEnd,
        });
        const startByte = byteOffset ?? 0;

        if (totalLines === 0) {
          if (startLine !== undefined && startLine > 1) {
            throw new ValidationError(`startLine (${startLine}) exceeds total lines (0)`);
          }
          if (startByte > 0) {
            throw new ValidationError(`byteOffset (${startByte}) exceeds file length (0)`);
          }
          return {
            scope: scopeInfo.scope,
            file,
            content: '',
            encoding,
            totalLines: 0,
            startLine: 0,
            endLine: 0,
            truncated: false,
          };
        }

        if (effectiveStart > totalLines) {
          throw new ValidationError(
            `startLine (${effectiveStart}) exceeds total lines (${totalLines})`,
          );
        }
        const requestedEnd = endLine === undefined ? totalLines : Math.min(endLine, totalLines);
        const cappedEnd = Math.min(requestedEnd, effectiveStart + maxReadLines - 1);
        const truncatedByLines = cappedEnd < requestedEnd;

        if (startByte >= selectedBuf.length) {
          throw new ValidationError(
            `byteOffset (${startByte}) exceeds selected byte length (${selectedBuf.length})`,
          );
        }

        const { text, nextByteOffset } = sliceUtf8Buffer(selectedBuf, startByte, maxReadBytes);
        const truncatedByBytes = nextByteOffset !== undefined;

        return {
          scope: scopeInfo.scope,
          file,
          content: text,
          encoding,
          totalLines,
          startLine: effectiveStart,
          endLine: cappedEnd,
          truncated: truncatedByLines || truncatedByBytes,
          ...(truncatedByBytes ? { nextByteOffset } : {}),
        };
      });
    },

    async getSettings() {
      return enqueueSettings(() => loadSettingsAsync());
    },

    async saveSettings({ defaultEditor, customEditorCommand = '' } = {}) {
      if (typeof defaultEditor !== 'string' || !VALID_EDITORS.includes(defaultEditor)) {
        throw new ValidationError(`defaultEditor must be one of: ${VALID_EDITORS.join(', ')}`);
      }
      if (customEditorCommand !== undefined && typeof customEditorCommand !== 'string') {
        throw new ValidationError('customEditorCommand must be a string');
      }
      const trimmedCustom = (customEditorCommand || '').trim();
      if (defaultEditor === 'custom' && !trimmedCustom) {
        throw new ValidationError('customEditorCommand is required when defaultEditor is "custom"');
      }

      const nextSettings = {
        defaultEditor,
        customEditorCommand: trimmedCustom,
      };
      return enqueueSettings(async () => {
        await writeJsonAtomicAsync(settingsFile, nextSettings);
        return { ...nextSettings };
      });
    },
  };
}
