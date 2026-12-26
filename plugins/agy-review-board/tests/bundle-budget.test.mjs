import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import zlib from 'node:zlib';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '../..');
const ASSETS_DIR = path.join(
  REPO_ROOT,
  'dist',
  'plugins',
  'agy-review-board',
  'sidecars',
  'review',
  'dist',
  'assets',
);

const MAX_INDEX_ENTRY_RAW_BYTES = 300 * 1024;
const MAX_TOTAL_RAW_BYTES = 1600 * 1024;
const MAX_TOTAL_GZIP_BYTES = 560 * 1024;

describe('review board UI build-output budget', () => {
  test('emits a single worker-only highlights chunk, split vendor chunks, and stays within size budgets', () => {
    assert.ok(
      fs.existsSync(ASSETS_DIR),
      `Expected built assets directory at ${ASSETS_DIR}. Run "pnpm --filter agy-review-board build" first.`,
    );

    const files = fs.readdirSync(ASSETS_DIR).sort();
    const jsFiles = files.filter((file) => file.endsWith('.js'));

    // 1. Exactly one highlights-*.js runtime chunk (excluding highlights-themes-loader-*.js)
    const highlightsChunks = jsFiles.filter((file) =>
      /^highlights-(?!themes-loader-).+\.js$/.test(file),
    );
    assert.equal(
      highlightsChunks.length,
      1,
      `Expected exactly 1 highlights-*.js chunk, found ${highlightsChunks.length}: ${highlightsChunks.join(', ')}`,
    );

    // 2. Only the ES worker chunk may reference the highlights-*.js chunk
    const [highlightsChunk] = highlightsChunks;
    const workerChunks = jsFiles.filter((file) => /^worker-.+\.js$/.test(file));
    assert.equal(
      workerChunks.length,
      1,
      `Expected exactly 1 worker-*.js chunk, found ${workerChunks.length}: ${workerChunks.join(', ')}`,
    );

    const referencingChunks = jsFiles.filter((file) => {
      if (file === highlightsChunk) return false;
      const content = fs.readFileSync(path.join(ASSETS_DIR, file), 'utf8');
      return content.includes(highlightsChunk);
    });
    assert.deepEqual(
      referencingChunks,
      workerChunks,
      `Expected only worker chunk (${workerChunks.join(', ')}) to reference ${highlightsChunk}, but found: ${referencingChunks.join(', ')}`,
    );

    // 3. Separate hashed vendor-react and vendor-pierre-diffs chunks exist
    const reactVendorChunks = jsFiles.filter((file) => /^vendor-react-.+\.js$/.test(file));
    const diffsVendorChunks = jsFiles.filter((file) => /^vendor-pierre-diffs-.+\.js$/.test(file));
    assert.equal(
      reactVendorChunks.length,
      1,
      `Expected 1 vendor-react-*.js chunk, found ${reactVendorChunks.length}: ${reactVendorChunks.join(', ')}`,
    );
    assert.equal(
      diffsVendorChunks.length,
      1,
      `Expected 1 vendor-pierre-diffs-*.js chunk, found ${diffsVendorChunks.length}: ${diffsVendorChunks.join(', ')}`,
    );

    // 4. Main index-*.js entry chunk stays below 300 KiB raw
    const indexChunks = jsFiles.filter((file) => /^index-.+\.js$/.test(file));
    assert.equal(
      indexChunks.length,
      1,
      `Expected 1 index-*.js chunk, found ${indexChunks.length}: ${indexChunks.join(', ')}`,
    );
    const indexRawBytes = fs.statSync(path.join(ASSETS_DIR, indexChunks[0])).size;
    assert.ok(
      indexRawBytes < MAX_INDEX_ENTRY_RAW_BYTES,
      `Expected ${indexChunks[0]} (${(indexRawBytes / 1024).toFixed(1)} KiB) to be under ${MAX_INDEX_ENTRY_RAW_BYTES / 1024} KiB raw`,
    );

    // 5. Total raw and gzip asset budgets
    let totalRawBytes = 0;
    let totalGzipBytes = 0;
    for (const file of files) {
      const buf = fs.readFileSync(path.join(ASSETS_DIR, file));
      totalRawBytes += buf.length;
      totalGzipBytes += zlib.gzipSync(buf).length;
    }

    assert.ok(
      totalRawBytes <= MAX_TOTAL_RAW_BYTES,
      `Expected total raw asset size (${(totalRawBytes / 1024).toFixed(1)} KiB) to be <= ${MAX_TOTAL_RAW_BYTES / 1024} KiB`,
    );
    assert.ok(
      totalGzipBytes <= MAX_TOTAL_GZIP_BYTES,
      `Expected total gzip asset size (${(totalGzipBytes / 1024).toFixed(1)} KiB) to be <= ${MAX_TOTAL_GZIP_BYTES / 1024} KiB`,
    );
  });
});
