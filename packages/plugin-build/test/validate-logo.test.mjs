import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ALLOWED_LOGO_EXTENSIONS, validateLogoFile, validatePluginBundle } from '../src/index.mjs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IEND_CHUNK = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeTempDir(prefix = 'agy-logo-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePngBuffer({ width = 256, height = 256, includeIend = true } = {}) {
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // color type RGBA
  const ihdrCrc = Buffer.alloc(4);
  const parts = [PNG_SIGNATURE, ihdrLen, ihdrType, ihdrData, ihdrCrc];
  if (includeIend) {
    parts.push(IEND_CHUNK);
  }
  return Buffer.concat(parts);
}

function makeWebpBuffer({ chunk = 'VP8 ', size = 32 } = {}) {
  const buf = Buffer.alloc(size);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(Math.max(0, size - 8), 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write(chunk, 12, 'ascii');
  return buf;
}

function makeJpegBuffer({ includeEoi = true } = {}) {
  return includeEoi
    ? Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])
    : Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
}

function writeManifest(pluginDir, logo) {
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify(
      {
        name: 'test-plugin',
        displayName: 'Test Plugin',
        version: '0.1.0',
        description: 'Fixture plugin for logo validation.',
        logo,
      },
      null,
      2,
    ),
    'utf8',
  );
}

test('ALLOWED_LOGO_EXTENSIONS contains supported lowercase extensions', () => {
  assert.deepEqual(ALLOWED_LOGO_EXTENSIONS, ['.png', '.svg', '.webp', '.jpg', '.jpeg']);
  assert.equal(Object.isFrozen(ALLOWED_LOGO_EXTENSIONS), true);
});

test('validateLogoFile rejects invalid paths, directories, missing, empty, and escaping symlinks', (t) => {
  const dir = makeTempDir();
  const outsideDir = makeTempDir('agy-logo-outside-');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  // Directory path (must not throw EISDIR)
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  const dirResult = validateLogoFile(dir, 'assets');
  assert.equal(dirResult.ok, false);
  assert.match(dirResult.error, /file|directory/i);

  // Missing file
  const missingResult = validateLogoFile(dir, 'assets/missing.png');
  assert.equal(missingResult.ok, false);
  assert.match(missingResult.error, /missing/i);

  // 0-byte file
  fs.writeFileSync(path.join(dir, 'assets/empty.png'), Buffer.alloc(0));
  const emptyResult = validateLogoFile(dir, 'assets/empty.png');
  assert.equal(emptyResult.ok, false);
  assert.match(emptyResult.error, /empty/i);

  // Symlink escaping pluginDir
  const outsideLogo = path.join(outsideDir, 'escape.png');
  fs.writeFileSync(outsideLogo, makePngBuffer());
  fs.symlinkSync(outsideLogo, path.join(dir, 'assets/escape.png'));
  const symlinkResult = validateLogoFile(dir, 'assets/escape.png');
  assert.equal(symlinkResult.ok, false);
  assert.match(symlinkResult.error, /escap/i);

  // Absolute path
  const absResult = validateLogoFile(dir, outsideLogo);
  assert.equal(absResult.ok, false);
  assert.match(absResult.error, /escap|relative|absolute/i);

  // .. traversal
  const traversalResult = validateLogoFile(dir, '../escape.png');
  assert.equal(traversalResult.ok, false);
  assert.match(traversalResult.error, /escap/i);

  // Unsupported extension
  fs.writeFileSync(path.join(dir, 'assets/logo.bmp'), Buffer.from('BM1234567890'));
  const bmpResult = validateLogoFile(dir, 'assets/logo.bmp');
  assert.equal(bmpResult.ok, false);
  assert.match(bmpResult.error, /extension|unsupported/i);

  // Non-string / empty logo path
  assert.equal(validateLogoFile(dir, '').ok, false);
  assert.equal(validateLogoFile(dir, null).ok, false);
});

test('validateLogoFile rejects malformed or truncated PNG, SVG, WebP, and JPEG files', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });

  // Truncated 8-byte PNG stub
  fs.writeFileSync(path.join(dir, 'assets/stub.png'), PNG_SIGNATURE);
  assert.equal(validateLogoFile(dir, 'assets/stub.png').ok, false);

  // PNG missing IEND
  fs.writeFileSync(path.join(dir, 'assets/no-iend.png'), makePngBuffer({ includeIend: false }));
  const noIend = validateLogoFile(dir, 'assets/no-iend.png');
  assert.equal(noIend.ok, false);
  assert.match(noIend.error, /IEND/i);

  // Non-square PNG
  fs.writeFileSync(path.join(dir, 'assets/rect.png'), makePngBuffer({ width: 256, height: 128 }));
  const rect = validateLogoFile(dir, 'assets/rect.png');
  assert.equal(rect.ok, false);
  assert.match(rect.error, /square/i);

  // Too small PNG (< 128x128)
  fs.writeFileSync(path.join(dir, 'assets/small.png'), makePngBuffer({ width: 64, height: 64 }));
  const small = validateLogoFile(dir, 'assets/small.png');
  assert.equal(small.ok, false);
  assert.match(small.error, /128/);

  // Invalid SVG root
  fs.writeFileSync(path.join(dir, 'assets/bad.svg'), '<div>not svg</div>', 'utf8');
  const badSvg = validateLogoFile(dir, 'assets/bad.svg');
  assert.equal(badSvg.ok, false);
  assert.match(badSvg.error, /svg/i);

  // Truncated < 30-byte WebP
  fs.writeFileSync(path.join(dir, 'assets/short.webp'), makeWebpBuffer({ size: 20 }));
  const shortWebp = validateLogoFile(dir, 'assets/short.webp');
  assert.equal(shortWebp.ok, false);
  assert.match(shortWebp.error, /webp/i);

  // Truncated JPEG missing FF D9 EOI
  fs.writeFileSync(path.join(dir, 'assets/no-eoi.jpg'), makeJpegBuffer({ includeEoi: false }));
  const noEoi = validateLogoFile(dir, 'assets/no-eoi.jpg');
  assert.equal(noEoi.ok, false);
  assert.match(noEoi.error, /jpeg|eoi/i);
});

test('validateLogoFile accepts valid PNG, SVG, WebP, JPEG, and uppercase extensions', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });

  const cases = [
    ['assets/logo.png', makePngBuffer({ width: 256, height: 256 }), '.png'],
    ['assets/LOGO.PNG', makePngBuffer({ width: 128, height: 128 }), '.png'],
    ['assets/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>', '.svg'],
    [
      'assets/prolog.SVG',
      '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '.svg',
    ],
    ['assets/vp8.webp', makeWebpBuffer({ chunk: 'VP8 ', size: 30 }), '.webp'],
    ['assets/vp8l.webp', makeWebpBuffer({ chunk: 'VP8L', size: 32 }), '.webp'],
    ['assets/vp8x.WEBP', makeWebpBuffer({ chunk: 'VP8X', size: 32 }), '.webp'],
    ['assets/logo.jpg', makeJpegBuffer({ includeEoi: true }), '.jpg'],
    ['assets/logo.jpeg', makeJpegBuffer({ includeEoi: true }), '.jpeg'],
  ];

  for (const [rel, data, expectedExt] of cases) {
    fs.writeFileSync(path.join(dir, rel), data);
    const res = validateLogoFile(dir, rel);
    assert.equal(res.ok, true, `expected ${rel} to pass, got: ${res.error}`);
    assert.equal(res.ext, expectedExt);
    assert.equal(typeof res.resolvedPath, 'string');
  }
});

test('validatePluginBundle wires validateLogoFile for directory, invalid, and valid logos', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });

  // Directory logo -> clean error, no throw
  writeManifest(dir, 'assets');
  const dirReport = validatePluginBundle(dir);
  assert.equal(dirReport.ok, false);
  assert.equal(
    dirReport.errors.some((e) => e.includes('plugin.json logo')),
    true,
  );

  // Truncated PNG stub -> fails
  fs.writeFileSync(path.join(dir, 'assets/logo.png'), PNG_SIGNATURE);
  writeManifest(dir, 'assets/logo.png');
  const stubReport = validatePluginBundle(dir);
  assert.equal(stubReport.ok, false);
  assert.equal(
    stubReport.errors.some((e) => /IHDR|truncated|bytes/i.test(e)),
    true,
  );

  // Valid PNG -> passes
  fs.writeFileSync(path.join(dir, 'assets/logo.png'), makePngBuffer({ width: 256, height: 256 }));
  const okReport = validatePluginBundle(dir);
  assert.equal(okReport.ok, true, `expected valid bundle, got: ${okReport.errors.join('; ')}`);
  assert.deepEqual(okReport.errors, []);
  assert.deepEqual(okReport.warnings, []);
});
