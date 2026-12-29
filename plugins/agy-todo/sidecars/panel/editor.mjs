import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, promises as fsp, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, join } from 'node:path';

import { ValidationError } from './store.mjs';

const DEFAULT_EDITOR_CACHE_TTL_MS = 60_000;
const MAX_EDITOR_CACHE_ENTRIES = 128;
const editorResolutionCache = new Map();

/**
 * Clear the in-memory async editor resolution cache.
 */
export function clearEditorResolutionCache() {
  editorResolutionCache.clear();
}

function buildEditorConfigs() {
  const home = homedir();
  return {
    subl: {
      cli: 'subl',
      appName: 'Sublime Text',
      macBundlePaths: [
        '/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl',
        join(home, 'Applications/Sublime Text.app/Contents/SharedSupport/bin/subl'),
      ],
      homebrewPaths: ['/opt/homebrew/bin/subl', '/usr/local/bin/subl'],
    },
    code: {
      cli: 'code',
      appName: 'Visual Studio Code',
      macBundlePaths: [
        '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
        join(home, 'Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'),
      ],
      homebrewPaths: ['/opt/homebrew/bin/code', '/usr/local/bin/code'],
    },
    cursor: {
      cli: 'cursor',
      appName: 'Cursor',
      macBundlePaths: [
        '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
        join(home, 'Applications/Cursor.app/Contents/Resources/app/bin/cursor'),
      ],
      homebrewPaths: ['/opt/homebrew/bin/cursor', '/usr/local/bin/cursor'],
    },
    agy: {
      cli: 'agy',
      appName: 'Antigravity',
      macBundlePaths: [
        '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
        join(home, 'Applications/Antigravity.app/Contents/Resources/app/bin/agy'),
      ],
      homebrewPaths: ['/opt/homebrew/bin/agy', '/usr/local/bin/agy'],
    },
  };
}

function isExecutableFile(candidate, platform) {
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      return false;
    }
    if (platform !== 'win32') {
      accessSync(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function defaultWhich(bin, platform) {
  const pathEnv = process.env.PATH || '';
  if (!pathEnv) {
    return null;
  }
  const sep = platform === 'win32' ? ';' : delimiter;
  const dirs = pathEnv.split(sep).filter(Boolean);
  const exts =
    platform === 'win32' && !extname(bin)
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${bin}${ext}`);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

async function isExecutableFileAsync(candidate, platform) {
  try {
    const st = await fsp.stat(candidate);
    if (!st.isFile()) {
      return false;
    }
    if (platform !== 'win32') {
      await fsp.access(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function fileExistsAsync(candidate) {
  try {
    await fsp.access(candidate, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultWhichAsync(bin, platform) {
  const pathEnv = process.env.PATH || '';
  if (!pathEnv) {
    return null;
  }
  const sep = platform === 'win32' ? ';' : delimiter;
  const dirs = pathEnv.split(sep).filter(Boolean);
  const exts =
    platform === 'win32' && !extname(bin)
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${bin}${ext}`);
      if (await isExecutableFileAsync(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

function getEditorCacheKey(platform, editor) {
  const pathEnv = process.env.PATH || '';
  const pathExt = platform === 'win32' ? process.env.PATHEXT || '' : '';
  return `${platform}\0${editor}\0${pathEnv}\0${pathExt}`;
}

function setCachedEditorResolution(cacheKey, command, prefixArgs, ttlMs) {
  if (ttlMs <= 0) {
    return;
  }
  if (
    editorResolutionCache.size >= MAX_EDITOR_CACHE_ENTRIES &&
    !editorResolutionCache.has(cacheKey)
  ) {
    const oldestKey = editorResolutionCache.keys().next().value;
    if (oldestKey !== undefined) {
      editorResolutionCache.delete(oldestKey);
    }
  }
  editorResolutionCache.set(cacheKey, {
    command,
    prefixArgs,
    expiresAt: Date.now() + ttlMs,
  });
}

/**
 * Split a command line string into argv tokens with single/double quote and backslash support.
 * Never invokes a shell.
 */
export function splitCommandArgs(commandLine) {
  if (typeof commandLine !== 'string') {
    throw new ValidationError('Custom editor command must be a non-empty string');
  }
  if (/[\r\n\0]/.test(commandLine)) {
    throw new ValidationError('Custom editor command contains invalid control characters');
  }

  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\') {
        const next = commandLine[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    inToken = true;

    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '\\') {
      if (i + 1 >= commandLine.length) {
        throw new ValidationError('Custom editor command has a trailing backslash');
      }
      current += commandLine[i + 1];
      i += 1;
    } else {
      current += ch;
    }
  }

  if (quote !== null) {
    throw new ValidationError('Custom editor command has an unclosed quote');
  }

  if (inToken) {
    tokens.push(current);
  }

  if (tokens.length === 0) {
    throw new ValidationError('Custom editor command cannot be empty');
  }

  return tokens;
}

/**
 * Resolve the executable command and argument array for opening a file in an external editor.
 */
export function resolveEditorInvocation(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.includes('\0')) {
    throw new ValidationError('A valid file path is required');
  }

  const editor = options.editor || 'system';
  const platform = options.platform || process.platform;
  const existsFn = options.existsFn || existsSync;
  const whichFn = options.whichFn || ((bin) => defaultWhich(bin, platform));

  if (editor === 'system') {
    if (platform === 'darwin') {
      return { command: 'open', args: [filePath] };
    }
    if (platform === 'win32') {
      return { command: 'explorer.exe', args: [filePath] };
    }
    return { command: 'xdg-open', args: [filePath] };
  }

  if (editor === 'custom') {
    const tokens = splitCommandArgs(options.customCommand);
    return { command: tokens[0], args: [...tokens.slice(1), filePath] };
  }

  const configs = buildEditorConfigs();
  const config = configs[editor];
  if (!config) {
    throw new ValidationError(`Unsupported editor: ${editor}`);
  }

  const fromPath = whichFn(config.cli);
  if (typeof fromPath === 'string' && fromPath.length > 0) {
    return { command: fromPath, args: [filePath] };
  }

  if (platform === 'darwin') {
    const candidates = [...config.macBundlePaths, ...config.homebrewPaths];
    for (const candidate of candidates) {
      if (existsFn(candidate)) {
        return { command: candidate, args: [filePath] };
      }
    }
    return { command: 'open', args: ['-a', config.appName, filePath] };
  }

  throw new ValidationError(`Editor CLI "${config.cli}" was not found in PATH`);
}

async function resolveEditorInvocationInternal(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.includes('\0')) {
    throw new ValidationError('A valid file path is required');
  }

  const editor = options.editor || 'system';
  const platform = options.platform || process.platform;

  if (editor === 'system') {
    if (platform === 'darwin') {
      return { command: 'open', args: [filePath], fromCache: false, cacheKey: null };
    }
    if (platform === 'win32') {
      return { command: 'explorer.exe', args: [filePath], fromCache: false, cacheKey: null };
    }
    return { command: 'xdg-open', args: [filePath], fromCache: false, cacheKey: null };
  }

  if (editor === 'custom') {
    const tokens = splitCommandArgs(options.customCommand);
    return {
      command: tokens[0],
      args: [...tokens.slice(1), filePath],
      fromCache: false,
      cacheKey: null,
    };
  }

  const configs = buildEditorConfigs();
  const config = configs[editor];
  if (!config) {
    throw new ValidationError(`Unsupported editor: ${editor}`);
  }

  const hasCustomProbe = Boolean(options.whichFn || options.existsFn);
  const useCache = !hasCustomProbe && options.useCache !== false;
  const ttlMs =
    typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs)
      ? options.cacheTtlMs
      : DEFAULT_EDITOR_CACHE_TTL_MS;
  const cacheKey = useCache ? getEditorCacheKey(platform, editor) : null;

  if (useCache && cacheKey) {
    const cached = editorResolutionCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        return {
          command: cached.command,
          args: [...cached.prefixArgs, filePath],
          fromCache: true,
          cacheKey,
        };
      }
      editorResolutionCache.delete(cacheKey);
    }
  }

  const existsFn = options.existsFn || fileExistsAsync;
  const whichFn = options.whichFn || ((bin) => defaultWhichAsync(bin, platform));

  const fromPath = await whichFn(config.cli);
  if (typeof fromPath === 'string' && fromPath.length > 0) {
    if (useCache && cacheKey) {
      setCachedEditorResolution(cacheKey, fromPath, [], ttlMs);
    }
    return { command: fromPath, args: [filePath], fromCache: false, cacheKey };
  }

  if (platform === 'darwin') {
    const candidates = [...config.macBundlePaths, ...config.homebrewPaths];
    for (const candidate of candidates) {
      if (await existsFn(candidate)) {
        if (useCache && cacheKey) {
          setCachedEditorResolution(cacheKey, candidate, [], ttlMs);
        }
        return { command: candidate, args: [filePath], fromCache: false, cacheKey };
      }
    }
    const prefixArgs = ['-a', config.appName];
    if (useCache && cacheKey) {
      setCachedEditorResolution(cacheKey, 'open', prefixArgs, ttlMs);
    }
    return { command: 'open', args: [...prefixArgs, filePath], fromCache: false, cacheKey };
  }

  throw new ValidationError(`Editor CLI "${config.cli}" was not found in PATH`);
}

/**
 * Asynchronously resolve the executable command and argument array for opening a file
 * in an external editor, using a TTL cache keyed by platform, editor, PATH, and PATHEXT.
 */
export async function resolveEditorInvocationAsync(filePath, options = {}) {
  const { command, args } = await resolveEditorInvocationInternal(filePath, options);
  return { command, args };
}

function spawnDetached(spawnFn, command, args) {
  const child = spawnFn(command, args, {
    detached: true,
    stdio: 'ignore',
  });

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = () => {
      if (typeof child?.removeListener === 'function') {
        child.removeListener('error', onError);
      } else if (typeof child?.off === 'function') {
        child.off('error', onError);
      }
    };
    const onError = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    if (typeof child?.once === 'function') {
      child.once('error', onError);
    } else if (typeof child?.on === 'function') {
      child.on('error', onError);
    }

    setImmediate(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (typeof child?.unref === 'function') {
        child.unref();
      }
      resolvePromise();
    });
  });
}

/**
 * Launch the resolved external editor detached without invoking a shell.
 */
export async function openFileInEditor(filePath, options = {}) {
  const editor = options.editor || 'system';
  const spawnFn = options.spawnFn || spawn;
  let resolved = await resolveEditorInvocationInternal(filePath, options);

  try {
    await spawnDetached(spawnFn, resolved.command, resolved.args);
  } catch (err) {
    if (err?.code === 'ENOENT' && resolved.fromCache && resolved.cacheKey) {
      editorResolutionCache.delete(resolved.cacheKey);
      resolved = await resolveEditorInvocationInternal(filePath, options);
      try {
        await spawnDetached(spawnFn, resolved.command, resolved.args);
      } catch (retryErr) {
        throw new ValidationError(
          `Failed to launch editor "${resolved.command}": ${retryErr?.message || String(retryErr)}`,
        );
      }
    } else {
      throw new ValidationError(
        `Failed to launch editor "${resolved.command}": ${err?.message || String(err)}`,
      );
    }
  }

  return { ok: true, editor, command: resolved.command, args: resolved.args };
}
