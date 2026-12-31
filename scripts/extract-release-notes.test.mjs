import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const scriptPath = path.resolve(import.meta.dirname, 'extract-release-notes.mjs');

function withFixtureRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-extract-notes-test-'));
  try {
    const pluginDir = path.join(dir, 'plugins', 'agy-todo');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'CHANGELOG.md'),
      [
        '# Changelog',
        '',
        '## v1.2.0 - 2026-12-29',
        '',
        'Adds workspace sync.',
        '',
        '### Highlights',
        '',
        '- Instant sync across windows.',
        '',
      ].join('\n'),
      'utf8',
    );
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('extract-release-notes.mjs', () => {
  it('prints formatted release notes to stdout when --out is omitted', () => {
    withFixtureRepo((repoRoot) => {
      const res = spawnSync(
        process.execPath,
        [scriptPath, '--plugin', 'agy-todo', '--version', '1.2.0', '--repo-root', repoRoot],
        { encoding: 'utf8' },
      );

      assert.equal(res.status, 0, res.stderr);
      assert.ok(res.stdout.startsWith('Adds workspace sync.\n\n### Highlights\n'));
      assert.ok(res.stdout.includes('### Installation\n'));
      assert.ok(res.stdout.includes('agy-todo-v1.2.0.zip'));
      assert.ok(res.stdout.includes('agy plugin install ./agy-todo'));
      assert.ok(res.stdout.includes('SHA256SUMS.txt'));
    });
  });

  it('writes formatted release notes to --out and creates parent directories', () => {
    withFixtureRepo((repoRoot) => {
      const outPath = path.join(repoRoot, 'dist', 'releases', 'release-notes.md');
      const res = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--plugin',
          'agy-todo',
          '--version',
          'v1.2.0',
          '--repo-root',
          repoRoot,
          '--out',
          outPath,
        ],
        { encoding: 'utf8' },
      );

      assert.equal(res.status, 0, res.stderr);
      const written = fs.readFileSync(outPath, 'utf8');
      assert.ok(written.includes('Adds workspace sync.'));
      assert.ok(written.includes('agy-todo-v1.2.0.zip'));
      assert.ok(written.endsWith('\n'));
    });
  });

  it('fails non-zero on invalid --plugin, missing --version, or absent entry', () => {
    withFixtureRepo((repoRoot) => {
      const traversal = spawnSync(
        process.execPath,
        [scriptPath, '--plugin', '../etc', '--version', '1.2.0', '--repo-root', repoRoot],
        { encoding: 'utf8' },
      );
      assert.notEqual(traversal.status, 0);
      assert.match(traversal.stderr, /plugin/i);

      const missingVersion = spawnSync(
        process.execPath,
        [scriptPath, '--plugin', 'agy-todo', '--repo-root', repoRoot],
        { encoding: 'utf8' },
      );
      assert.notEqual(missingVersion.status, 0);
      assert.match(missingVersion.stderr, /version/i);

      const absentEntry = spawnSync(
        process.execPath,
        [scriptPath, '--plugin', 'agy-todo', '--version', '9.9.9', '--repo-root', repoRoot],
        { encoding: 'utf8' },
      );
      assert.notEqual(absentEntry.status, 0);
      assert.match(absentEntry.stderr, /9\.9\.9/);
    });
  });

  it('fails non-zero on missing, empty, or flag-swallowed CLI values', () => {
    withFixtureRepo((repoRoot) => {
      const cases = [
        {
          label: 'trailing --out',
          args: ['--plugin', 'agy-todo', '--version', '1.2.0', '--repo-root', repoRoot, '--out'],
          pattern: /--out/,
        },
        {
          label: 'empty --out ""',
          args: [
            '--plugin',
            'agy-todo',
            '--version',
            '1.2.0',
            '--repo-root',
            repoRoot,
            '--out',
            '',
          ],
          pattern: /--out/,
        },
        {
          label: 'empty --out=',
          args: ['--plugin', 'agy-todo', '--version', '1.2.0', '--repo-root', repoRoot, '--out='],
          pattern: /--out/,
        },
        {
          label: 'trailing --repo-root',
          args: ['--plugin', 'agy-todo', '--version', '1.2.0', '--repo-root'],
          pattern: /--repo-root/,
        },
        {
          label: 'empty --repo-root=',
          args: ['--plugin', 'agy-todo', '--version', '1.2.0', '--repo-root='],
          pattern: /--repo-root/,
        },
        {
          label: 'flag-swallowed --plugin --version',
          args: ['--plugin', '--version', '1.2.1', '--repo-root', repoRoot],
          pattern: /--plugin/,
        },
        {
          label: 'flag-swallowed --out --plugin',
          args: ['--version', '1.2.0', '--repo-root', repoRoot, '--out', '--plugin', 'agy-todo'],
          pattern: /--out/,
        },
      ];

      for (const testCase of cases) {
        const res = spawnSync(process.execPath, [scriptPath, ...testCase.args], {
          encoding: 'utf8',
        });
        assert.notEqual(res.status, 0, `${testCase.label} should exit non-zero`);
        assert.match(res.stderr, testCase.pattern, `${testCase.label} stderr: ${res.stderr}`);
      }
    });
  });
});
