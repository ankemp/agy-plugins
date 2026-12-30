import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  computeFindingFingerprint,
  extractAnchorsForFindings,
  extractQuoteFromRawLines,
  extractQuoteFromUnifiedPatch,
} from '../sidecars/review/lib/anchor-extract.mjs';
import { createPathGuard } from '../sidecars/review/lib/env.mjs';

function initGitRepo(repoDir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
}

function commitAll(repoDir, message) {
  execFileSync('git', ['add', '-A'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

describe('anchor-extract.mjs', () => {
  let tmpRoot;
  let repoRoot;
  let pathGuard;
  let baseSha;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-anchor-extract-test-'));
    repoRoot = path.join(tmpRoot, 'repo');
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    initGitRepo(repoRoot);

    fs.writeFileSync(
      path.join(repoRoot, 'src', 'app.js'),
      ['line 1', 'line 2', 'const oldVal = 1;', 'line 4', 'line 5', 'line 6'].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'caller.js'),
      [
        '// header',
        'function a() {',
        '  return 1;',
        '}',
        'function b() {',
        '  return a();',
        '}',
      ].join('\n') + '\n',
    );
    baseSha = commitAll(repoRoot, 'initial');

    // Modify src/app.js so it is in the branch diff.
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'app.js'),
      [
        'line 1',
        'line 2',
        'const newVal = 2;',
        'const extra = 3;',
        'line 4',
        'line 5',
        'line 6',
      ].join('\n') + '\n',
    );
    commitAll(repoRoot, 'update app');

    pathGuard = createPathGuard({ workspaceRoots: [repoRoot] });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('computes deterministic fingerprints normalized across case, slashes, and whitespace', () => {
    const a = computeFindingFingerprint({
      source: 'Software-Review',
      filePath: 'src\\app.js',
      side: 'additions',
      lineNumber: 3,
      endLineNumber: 4,
      body: 'Use   a clearer\nvariable   name',
    });
    const b = computeFindingFingerprint({
      source: '  software-review ',
      filePath: 'src/app.js',
      side: 'additions',
      lineNumber: 3,
      endLineNumber: 4,
      body: 'use a clearer variable name',
    });
    const c = computeFindingFingerprint({
      source: 'software-review',
      filePath: 'src/app.js',
      side: 'deletions',
      lineNumber: 3,
      endLineNumber: 4,
      body: 'use a clearer variable name',
    });

    assert.match(a, /^[0-9a-f]{16}$/);
    assert.equal(a, b);
    assert.notEqual(a, c);
  });

  it('extracts quotes and 2-line context from unified patches for additions and deletions', () => {
    const patch = [
      'diff --git a/src/app.js b/src/app.js',
      'index 1111111..2222222 100644',
      '--- a/src/app.js',
      '+++ b/src/app.js',
      '@@ -1,6 +1,7 @@',
      ' line 1',
      ' line 2',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      '+const extra = 3;',
      ' line 4',
      ' line 5',
      ' line 6',
    ].join('\n');

    const added = extractQuoteFromUnifiedPatch(patch, 'additions', 3, 4);
    assert.equal(added.found, true);
    assert.equal(added.lineNumber, 3);
    assert.equal(added.endLineNumber, 4);
    assert.equal(added.quote, 'const newVal = 2;\nconst extra = 3;');
    assert.deepEqual(added.anchor, {
      before: ['line 1', 'line 2'],
      after: ['line 4', 'line 5'],
    });

    const deleted = extractQuoteFromUnifiedPatch(patch, 'deletions', 3, 3);
    assert.equal(deleted.found, true);
    assert.equal(deleted.lineNumber, 3);
    assert.equal(deleted.endLineNumber, undefined);
    assert.equal(deleted.quote, 'const oldVal = 1;');
    assert.deepEqual(deleted.anchor, {
      before: ['line 1', 'line 2'],
      after: ['line 4', 'line 5'],
    });

    const missingLine = extractQuoteFromUnifiedPatch(patch, 'additions', 99, 99);
    assert.equal(missingLine.found, false);
    assert.equal(missingLine.quote, '');
  });

  it('extracts quotes and 2-line context from raw files and clamps out-of-range lines with warnings', () => {
    const content = ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n') + '\n';

    const ok = extractQuoteFromRawLines(content, 3, 3);
    assert.equal(ok.lineNumber, 3);
    assert.equal(ok.endLineNumber, undefined);
    assert.equal(ok.quote, 'l3');
    assert.deepEqual(ok.anchor, { before: ['l1', 'l2'], after: ['l4', 'l5'] });
    assert.equal(ok.warning, undefined);

    const clamped = extractQuoteFromRawLines(content, 20, 25);
    assert.equal(clamped.lineNumber, 5);
    assert.equal(clamped.endLineNumber, undefined);
    assert.equal(clamped.quote, 'l5');
    assert.deepEqual(clamped.anchor, { before: ['l3', 'l4'], after: [] });
    assert.ok(clamped.warning);

    const nonPositive = extractQuoteFromRawLines(content, 0, 0);
    assert.equal(nonPositive.lineNumber, 0);
    assert.equal(nonPositive.quote, '');
    assert.deepEqual(nonPositive.anchor, { before: [], after: [] });
    assert.ok(nonPositive.warning);

    const empty = extractQuoteFromRawLines('', 2, 2);
    assert.equal(empty.lineNumber, 0);
    assert.equal(empty.quote, '');
    assert.deepEqual(empty.anchor, { before: [], after: [] });
    assert.ok(empty.warning);
  });

  it('extracts diff and outside-diff anchors and normalizes deletions on outside-diff files', async () => {
    const diffFilesByPath = new Map([['src/app.js', { status: 'M' }]]);
    const results = await extractAnchorsForFindings({
      repoRoot,
      branch: 'main',
      baseSha,
      diffFilesByPath,
      source: 'blast-radius',
      pathGuard,
      findings: [
        {
          filePath: 'src/app.js',
          lineNumber: 3,
          side: 'additions',
          severity: 'warning',
          body: 'Check newVal',
        },
        {
          filePath: 'src/caller.js',
          lineNumber: 6,
          side: 'deletions',
          severity: 'critical',
          category: 'Nearby Bug',
          body: 'Caller breaks on return value',
        },
      ],
    });

    assert.equal(results.length, 2);
    assert.equal(results[0].finding.quote, 'const newVal = 2;');
    assert.deepEqual(results[0].finding.anchor, {
      before: ['line 1', 'line 2'],
      after: ['const extra = 3;', 'line 4'],
    });
    assert.match(results[0].finding.fingerprint, /^[0-9a-f]{16}$/);
    assert.deepEqual(results[0].warnings, []);

    assert.equal(results[1].finding.side, 'additions');
    assert.equal(results[1].finding.quote, '  return a();');
    assert.deepEqual(results[1].finding.anchor, {
      before: ['}', 'function b() {'],
      after: ['}'],
    });
    assert.match(results[1].finding.fingerprint, /^[0-9a-f]{16}$/);
    assert.ok(results[1].warnings.some((w) => /deletions/i.test(w) && /additions/i.test(w)));
  });

  it('degrades gracefully with warnings for missing, binary, non-regular, and >1 MiB outside-diff files', async () => {
    fs.writeFileSync(path.join(repoRoot, 'src', 'binary.bin'), Buffer.from([0x61, 0x00, 0x62]));
    fs.writeFileSync(path.join(repoRoot, 'src', 'huge.txt'), Buffer.alloc(1024 * 1024 + 32, 'x'));
    fs.mkdirSync(path.join(repoRoot, 'src', 'adir'), { recursive: true });

    const results = await extractAnchorsForFindings({
      repoRoot,
      branch: 'main',
      baseSha,
      diffFilesByPath: new Map(),
      source: 'software-review',
      pathGuard,
      findings: [
        { filePath: 'src/missing.js', lineNumber: 4, body: 'Missing file finding' },
        { filePath: 'src/binary.bin', lineNumber: 1, body: 'Binary file finding' },
        { filePath: 'src/huge.txt', lineNumber: 10, body: 'Oversized file finding' },
        { filePath: 'src/adir', lineNumber: 1, body: 'Directory path finding' },
      ],
    });

    assert.equal(results.length, 4);
    for (const item of results) {
      assert.equal(item.finding.quote, '');
      assert.deepEqual(item.finding.anchor, { before: [], after: [] });
      assert.match(item.finding.fingerprint, /^[0-9a-f]{16}$/);
      assert.ok(item.warnings.length > 0);
    }
    assert.ok(results[0].warnings.some((w) => /not found|missing/i.test(w)));
    assert.ok(results[1].warnings.some((w) => /binary/i.test(w)));
    assert.ok(results[2].warnings.some((w) => /1 MiB|exceeds|large/i.test(w)));
    assert.ok(results[3].warnings.some((w) => /regular/i.test(w)));
  });

  it('rejects path traversal and absolute paths with EACCES_PATH', async () => {
    const outsideFile = path.join(tmpRoot, 'secret.txt');
    fs.writeFileSync(outsideFile, 'top secret\n');

    await assert.rejects(
      () =>
        extractAnchorsForFindings({
          repoRoot,
          branch: 'main',
          baseSha,
          diffFilesByPath: new Map(),
          source: 'software-review',
          pathGuard,
          findings: [{ filePath: '../secret.txt', lineNumber: 1, body: 'Traversal' }],
        }),
      (err) => err && err.code === 'EACCES_PATH',
    );

    await assert.rejects(
      () =>
        extractAnchorsForFindings({
          repoRoot,
          branch: 'main',
          baseSha,
          diffFilesByPath: new Map(),
          source: 'software-review',
          pathGuard,
          findings: [{ filePath: outsideFile, lineNumber: 1, body: 'Absolute' }],
        }),
      (err) => err && err.code === 'EACCES_PATH',
    );
  });

  it('rejects POSIX backslash traversal, rooted backslashes, and Windows drive paths with EACCES_PATH', async () => {
    const badPaths = ['..\\outside.txt', '\\etc\\hosts', 'C:\\Windows\\win.ini', 'C:/foo'];

    for (const badPath of badPaths) {
      await assert.rejects(
        () =>
          extractAnchorsForFindings({
            repoRoot,
            branch: 'main',
            baseSha,
            diffFilesByPath: new Map(),
            source: 'software-review',
            pathGuard,
            findings: [{ filePath: badPath, lineNumber: 1, body: 'Bad path' }],
          }),
        (err) => err && err.code === 'EACCES_PATH',
        `Expected EACCES_PATH for ${badPath}`,
      );
    }
  });

  it('canonicalizes relative paths to match diffFilesByPath and rejects dot traversal', async () => {
    const diffFilesByPath = new Map([['src/app.js', { status: 'M' }]]);
    const results = await extractAnchorsForFindings({
      repoRoot,
      branch: 'main',
      baseSha,
      diffFilesByPath,
      source: 'software-review',
      pathGuard,
      findings: [
        { filePath: './src/app.js', lineNumber: 3, side: 'additions', body: 'Dot prefix' },
        { filePath: 'src/sub/../app.js', lineNumber: 3, side: 'additions', body: 'Sub parent' },
      ],
    });

    assert.equal(results[0].finding.filePath, 'src/app.js');
    assert.equal(results[0].finding.quote, 'const newVal = 2;');
    assert.deepEqual(results[0].warnings, []);

    assert.equal(results[1].finding.filePath, 'src/app.js');
    assert.equal(results[1].finding.quote, 'const newVal = 2;');
    assert.deepEqual(results[1].warnings, []);

    for (const badPath of ['.', '..', '../x']) {
      await assert.rejects(
        () =>
          extractAnchorsForFindings({
            repoRoot,
            branch: 'main',
            baseSha,
            diffFilesByPath: new Map(),
            source: 'software-review',
            pathGuard,
            findings: [{ filePath: badPath, lineNumber: 1, body: 'Traversal' }],
          }),
        (err) => err && err.code === 'EACCES_PATH',
        `Expected EACCES_PATH for ${badPath}`,
      );
    }
  });

  it('reads base blob for diff-file deletions fallback and keeps additions/deletions blob caches separate', async () => {
    // Add a file to be deleted in a later commit, and a long file whose line 1 is outside the hunk.
    const longBaseLines = Array.from({ length: 20 }, (_, i) => `base line ${i + 1}`);
    fs.writeFileSync(path.join(repoRoot, 'src', 'long.js'), longBaseLines.join('\n') + '\n');
    const deletedLines = ['del 1', 'del 2', 'del 3', 'del 4'];
    fs.writeFileSync(path.join(repoRoot, 'src', 'removed.js'), deletedLines.join('\n') + '\n');
    const oldRenamedLines = Array.from({ length: 20 }, (_, i) => `old renamed ${i + 1}`);
    fs.writeFileSync(path.join(repoRoot, 'src', 'old-name.js'), oldRenamedLines.join('\n') + '\n');
    const localBaseSha = commitAll(repoRoot, 'add long, removed, and old-name');

    // Modify line 18 of long.js and also overwrite line 1 so base vs working-tree differ at line 1.
    const longHeadLines = longBaseLines.map((l, i) =>
      i === 0 ? 'head line 1' : i === 17 ? 'head line 18' : l,
    );
    fs.writeFileSync(path.join(repoRoot, 'src', 'long.js'), longHeadLines.join('\n') + '\n');
    // Remove src/removed.js
    fs.unlinkSync(path.join(repoRoot, 'src', 'removed.js'));
    // Rename old-name.js -> new-name.js and change line 1
    fs.unlinkSync(path.join(repoRoot, 'src', 'old-name.js'));
    const newRenamedLines = oldRenamedLines.map((l, i) => (i === 0 ? 'new renamed 1' : l));
    fs.writeFileSync(path.join(repoRoot, 'src', 'new-name.js'), newRenamedLines.join('\n') + '\n');
    commitAll(repoRoot, 'modify long, delete removed, rename old-name');

    const diffFilesByPath = new Map([
      ['src/long.js', { status: 'M' }],
      ['src/removed.js', { status: 'D' }],
      ['src/new-name.js', { status: 'R', oldPath: 'src/old-name.js' }],
    ]);

    const results = await extractAnchorsForFindings({
      repoRoot,
      branch: 'main',
      baseSha: localBaseSha,
      diffFilesByPath,
      source: 'code-review',
      pathGuard,
      findings: [
        // Line 1 is outside hunk when only testing with a partial range? Use line 99 for removed.js (clamped)
        // and test both additions and deletions on long.js & new-name.js via baseSha with line outside hunk.
        {
          filePath: 'src/removed.js',
          lineNumber: 99,
          side: 'deletions',
          body: 'Out of range on deleted file',
        },
        {
          filePath: 'src/long.js',
          lineNumber: 1,
          endLineNumber: 12,
          side: 'additions',
          body: 'Span beyond hunk on additions',
        },
        {
          filePath: 'src/long.js',
          lineNumber: 1,
          endLineNumber: 12,
          side: 'deletions',
          body: 'Span beyond hunk on deletions',
        },
        {
          filePath: 'src/new-name.js',
          lineNumber: 1,
          endLineNumber: 12,
          side: 'additions',
          body: 'Span beyond hunk on renamed additions',
        },
        {
          filePath: 'src/new-name.js',
          lineNumber: 1,
          endLineNumber: 12,
          side: 'deletions',
          body: 'Span beyond hunk on renamed deletions',
        },
      ],
    });

    // Deleted file clamps to last line of base blob (line 4: 'del 4').
    assert.equal(results[0].finding.lineNumber, 4);
    assert.equal(results[0].finding.quote, 'del 4');
    assert.ok(results[0].warnings.some((w) => /clamped/i.test(w)));

    // Same file batched with additions then deletions must NOT collide in blobCache.
    assert.ok(results[1].finding.quote.startsWith('head line 1\n'));
    assert.ok(results[2].finding.quote.startsWith('base line 1\n'));

    // Renamed file batched with additions then deletions must read new path vs oldPath.
    assert.ok(results[3].finding.quote.startsWith('new renamed 1\n'));
    assert.ok(results[4].finding.quote.startsWith('old renamed 1\n'));
  });

  it('returns found: false from extractQuoteFromUnifiedPatch for partial or gapped multi-line ranges', () => {
    const partialPatch = [
      'diff --git a/src/app.js b/src/app.js',
      'index 1111111..2222222 100644',
      '--- a/src/app.js',
      '+++ b/src/app.js',
      '@@ -1,3 +1,3 @@',
      ' line 1',
      ' line 2',
      '+line 3',
    ].join('\n');

    const partial = extractQuoteFromUnifiedPatch(partialPatch, 'additions', 1, 10);
    assert.equal(partial.found, false);
    assert.equal(partial.quote, '');
    assert.deepEqual(partial.anchor, { before: [], after: [] });

    const gappedPatch = [
      'diff --git a/src/app.js b/src/app.js',
      'index 1111111..2222222 100644',
      '--- a/src/app.js',
      '+++ b/src/app.js',
      '@@ -1,2 +1,2 @@',
      ' line 1',
      '+line 2',
      '@@ -10,2 +10,2 @@',
      ' line 10',
      '+line 11',
    ].join('\n');

    const gapped = extractQuoteFromUnifiedPatch(gappedPatch, 'additions', 1, 11);
    assert.equal(gapped.found, false);
    assert.equal(gapped.quote, '');
    assert.deepEqual(gapped.anchor, { before: [], after: [] });
  });
});
