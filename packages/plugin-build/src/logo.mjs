import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_LOGO_EXTENSIONS = Object.freeze(['.png', '.svg', '.webp', '.jpg', '.jpeg']);

const ALLOWED_LOGO_EXTENSION_SET = new Set(ALLOWED_LOGO_EXTENSIONS);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from('IEND', 'ascii');
const WEBP_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X']);
const XML_PROLOG_RE = /^\s*<\?xml[^?]*\?>\s*/i;

/**
 * Validate a plugin logo path and file integrity against packaging requirements.
 * @param {string} pluginDir
 * @param {unknown} logoRelPath
 * @returns {{ ok: true, resolvedPath: string, ext: string } | { ok: false, error: string }}
 */
export function validateLogoFile(pluginDir, logoRelPath) {
  if (typeof logoRelPath !== 'string' || logoRelPath.trim() === '') {
    return { ok: false, error: 'logo path must be a non-empty string' };
  }

  const resolvedRoot = path.resolve(pluginDir);
  const resolvedLogo = path.resolve(resolvedRoot, logoRelPath);
  const relFromRoot = path.relative(resolvedRoot, resolvedLogo);
  if (
    path.isAbsolute(logoRelPath) ||
    relFromRoot === '' ||
    relFromRoot.startsWith('..') ||
    path.isAbsolute(relFromRoot)
  ) {
    return { ok: false, error: `logo path escapes plugin directory: ${logoRelPath}` };
  }

  if (!fs.existsSync(resolvedLogo)) {
    return { ok: false, error: `logo file is missing: ${logoRelPath}` };
  }

  let stat;
  try {
    stat = fs.statSync(resolvedLogo);
  } catch (err) {
    return { ok: false, error: `unable to stat logo file "${logoRelPath}": ${err.message}` };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      error: `logo path must be a regular file, not a directory: ${logoRelPath}`,
    };
  }

  let realRoot;
  let realLogoPath;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
    realLogoPath = fs.realpathSync(resolvedLogo);
  } catch (err) {
    return { ok: false, error: `unable to resolve logo path "${logoRelPath}": ${err.message}` };
  }

  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (!realLogoPath.startsWith(rootPrefix)) {
    return { ok: false, error: `logo symlink escapes plugin directory: ${logoRelPath}` };
  }

  const ext = path.extname(realLogoPath).toLowerCase();
  if (!ALLOWED_LOGO_EXTENSION_SET.has(ext)) {
    return {
      ok: false,
      error: `unsupported logo extension "${ext || '(none)'}" for "${logoRelPath}" (allowed: ${ALLOWED_LOGO_EXTENSIONS.join(', ')})`,
    };
  }

  if (stat.size === 0) {
    return { ok: false, error: `logo file is empty: ${logoRelPath}` };
  }

  const buf = fs.readFileSync(realLogoPath);

  if (ext === '.svg') {
    const content = buf.toString('utf8').replace(XML_PROLOG_RE, '').trimStart();
    if (!content.startsWith('<svg')) {
      return { ok: false, error: `invalid SVG logo (missing <svg root element): ${logoRelPath}` };
    }
    return { ok: true, resolvedPath: realLogoPath, ext };
  }

  if (ext === '.png') {
    if (buf.length < 33) {
      return {
        ok: false,
        error: `truncated PNG logo (expected at least 33 bytes, got ${buf.length}): ${logoRelPath}`,
      };
    }
    if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
      return { ok: false, error: `invalid PNG signature: ${logoRelPath}` };
    }
    if (buf.toString('ascii', 12, 16) !== 'IHDR') {
      return { ok: false, error: `invalid PNG logo (missing IHDR chunk): ${logoRelPath}` };
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width !== height) {
      return {
        ok: false,
        error: `PNG logo must be square (got ${width}x${height}): ${logoRelPath}`,
      };
    }
    if (width < 128 || height < 128) {
      return {
        ok: false,
        error: `PNG logo must be at least 128x128 (got ${width}x${height}): ${logoRelPath}`,
      };
    }
    if (!buf.subarray(Math.max(0, buf.length - 12)).includes(PNG_IEND)) {
      return {
        ok: false,
        error: `truncated PNG logo (missing trailing IEND chunk): ${logoRelPath}`,
      };
    }
    return { ok: true, resolvedPath: realLogoPath, ext };
  }

  if (ext === '.webp') {
    if (buf.length < 30) {
      return {
        ok: false,
        error: `truncated WebP logo (expected at least 30 bytes, got ${buf.length}): ${logoRelPath}`,
      };
    }
    const riff = buf.toString('ascii', 0, 4);
    const webp = buf.toString('ascii', 8, 12);
    const chunk = buf.toString('ascii', 12, 16);
    if (riff !== 'RIFF' || webp !== 'WEBP' || !WEBP_CHUNKS.has(chunk)) {
      return { ok: false, error: `invalid WebP logo header: ${logoRelPath}` };
    }
    return { ok: true, resolvedPath: realLogoPath, ext };
  }

  // .jpg / .jpeg
  if (
    buf.length < 4 ||
    buf[0] !== 0xff ||
    buf[1] !== 0xd8 ||
    buf[2] !== 0xff ||
    buf[buf.length - 2] !== 0xff ||
    buf[buf.length - 1] !== 0xd9
  ) {
    return {
      ok: false,
      error: `invalid or truncated JPEG logo (expected FF D8 FF prefix and FF D9 EOI suffix): ${logoRelPath}`,
    };
  }

  return { ok: true, resolvedPath: realLogoPath, ext };
}
