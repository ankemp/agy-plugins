import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CHANGELOG_HEADING_RE,
  compareSemver,
  findChangelogEntry,
  formatGitHubReleaseBody,
  getUnexpectedDirtyPaths,
  parseChangelog,
  parseSemver,
  validateReleaseChangelogEntry,
} from './changelog.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-changelog-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('CHANGELOG_HEADING_RE', () => {
  it('matches standard headings and optional tag overrides', () => {
    const standard = CHANGELOG_HEADING_RE.exec('## v0.6.0 - 2026-12-30');
    assert.ok(standard);
    assert.equal(standard[1], '0.6.0');
    assert.equal(standard[2], '2026-12-30');
    assert.equal(standard[3], undefined);

    const override = CHANGELOG_HEADING_RE.exec('## v1.0.0 - 2026-12-25 (v0.1.0)');
    assert.ok(override);
    assert.equal(override[1], '1.0.0');
    assert.equal(override[2], '2026-12-25');
    assert.equal(override[3], 'v0.1.0');

    const pre = CHANGELOG_HEADING_RE.exec('## v2.0.0-rc.1 - 2027-01-05 (custom_tag-1)');
    assert.ok(pre);
    assert.equal(pre[1], '2.0.0-rc.1');
    assert.equal(pre[2], '2027-01-05');
    assert.equal(pre[3], 'custom_tag-1');
  });

  it('rejects malformed headings', () => {
    assert.equal(CHANGELOG_HEADING_RE.exec('## 0.6.0 - 2026-12-30'), null);
    assert.equal(CHANGELOG_HEADING_RE.exec('## v0.6 - 2026-12-30'), null);
    assert.equal(CHANGELOG_HEADING_RE.exec('## v0.6.0 2026-12-30'), null);
    assert.equal(CHANGELOG_HEADING_RE.exec('## v0.6.0 - 2026-12-30 ()'), null);
    assert.equal(CHANGELOG_HEADING_RE.exec('### v0.6.0 - 2026-12-30'), null);
  });
});

describe('compareSemver', () => {
  it('compares major, minor, patch, and prerelease precedence', () => {
    assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
    assert.ok(compareSemver('2.0.0', '1.9.9') > 0);
    assert.ok(compareSemver('1.2.0', '1.1.9') > 0);
    assert.ok(compareSemver('1.2.3', '1.2.2') > 0);
    assert.ok(compareSemver('1.0.0', '1.0.0-rc.1') > 0);
    assert.ok(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.1') > 0);
    assert.ok(compareSemver('1.0.0-alpha.10', '1.0.0-alpha.2') > 0);
    assert.ok(compareSemver('1.0.0-beta', '1.0.0-alpha.99') > 0);
    assert.ok(compareSemver('1.0.0-alpha', '1.0.0-alpha.1') < 0);
  });

  it('throws on invalid semver input', () => {
    assert.throws(() => compareSemver('not-a-version', '1.0.0'));
  });
});

describe('parseSemver', () => {
  it('parses valid release and prerelease semver strings and rejects invalid ones', () => {
    assert.deepEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3, pre: null });
    assert.deepEqual(parseSemver('0.5.0-rc.1'), { major: 0, minor: 5, patch: 0, pre: 'rc.1' });
    assert.equal(parseSemver('v1.2.3'), null);
    assert.equal(parseSemver('1.2'), null);
    assert.equal(parseSemver('not-a-version'), null);
  });
});

describe('parseChangelog', () => {
  it('parses summaries, sections, nested bullets, paragraphs, CRLF, and tag overrides', () => {
    const markdown = [
      '# Changelog',
      '',
      '## v0.6.0 - 2026-12-30',
      '',
      'Adds **per-turn diff history** to `agy-review-board`.',
      '',
      '### Highlights',
      '',
      '- **Turn selector** in the header bar.',
      '  Continues on the next line.',
      '- Second highlight.',
      '',
      '### Changes',
      '',
      '- **Diff workspace**',
      '  - Preserves scroll position across turns.',
      '  - Keeps `Turns` tab active.',
      '    Still part of the second child.',
      '    - Deep note ignored? No, 4-space child test is below.',
      '',
      '### Upgrade Notes',
      '',
      'Restart the sidecar after upgrading.',
      '',
      '- Re-open `/review` if already open.',
      '',
      '### Extra Details',
      '',
      'Additional context paragraph.',
      '',
      '## v0.5.0-rc.1 - 2026-12-27',
      '',
      'Release candidate summary.',
      '',
      '### Fixes',
      '',
      '- Fixes a 4-space indented child group.',
      '    - Four-space child bullet.',
      '',
      '## v0.4.0 - 2026-12-25 (v0.1.0)',
      '',
      'Initial release of agy-review-board.',
      '',
    ].join('\r\n');

    const parsed = parseChangelog(markdown, {
      pluginName: 'agy-review-board',
      filePath: 'plugins/agy-review-board/CHANGELOG.md',
    });

    assert.equal(parsed.pluginName, 'agy-review-board');
    assert.equal(parsed.entries.length, 3);

    const [latest, rc, initial] = parsed.entries;
    assert.equal(latest.version, '0.6.0');
    assert.equal(latest.major, 0);
    assert.equal(latest.minor, 6);
    assert.equal(latest.patch, 0);
    assert.equal(latest.isPrerelease, false);
    assert.equal(latest.date, '2026-12-30');
    assert.equal(latest.tag, 'agy-review-board-v0.6.0');
    assert.equal(latest.summary, 'Adds **per-turn diff history** to `agy-review-board`.');
    assert.ok(!latest.rawBody.startsWith('## '));
    assert.ok(!latest.rawBody.startsWith('\n'));
    assert.ok(!latest.rawBody.endsWith('\n'));
    assert.ok(latest.rawBody.includes('### Highlights'));
    assert.ok(!latest.rawBody.includes('## v0.5.0-rc.1'));

    assert.equal(latest.sections.length, 4);
    assert.equal(latest.sections[0].kind, 'highlights');
    assert.equal(
      latest.sections[0].items[0].text,
      '**Turn selector** in the header bar. Continues on the next line.',
    );
    assert.equal(latest.sections[1].kind, 'changes');
    assert.equal(latest.sections[1].items[0].text, '**Diff workspace**');
    assert.equal(latest.sections[1].items[0].children.length, 3);
    assert.equal(
      latest.sections[1].items[0].children[0],
      'Preserves scroll position across turns.',
    );
    assert.equal(
      latest.sections[1].items[0].children[1],
      'Keeps `Turns` tab active. Still part of the second child.',
    );
    assert.equal(latest.sections[2].kind, 'upgradeNotes');
    assert.deepEqual(latest.sections[2].paragraphs, ['Restart the sidecar after upgrading.']);
    assert.deepEqual(latest.sections[2].items, [
      { text: 'Re-open `/review` if already open.', children: [] },
    ]);
    assert.equal(latest.sections[3].kind, 'other');
    assert.equal(latest.sections[3].heading, 'Extra Details');
    assert.deepEqual(latest.sections[3].paragraphs, ['Additional context paragraph.']);

    assert.equal(rc.version, '0.5.0-rc.1');
    assert.equal(rc.isPrerelease, true);
    assert.equal(rc.sections[0].kind, 'fixes');
    assert.deepEqual(rc.sections[0].items[0].children, ['Four-space child bullet.']);

    assert.equal(initial.version, '0.4.0');
    assert.equal(initial.tag, 'v0.1.0');
    assert.equal(initial.summary, 'Initial release of agy-review-board.');
    assert.deepEqual(initial.sections, []);
    assert.equal(initial.rawBody, 'Initial release of agy-review-board.');
  });

  it('rejects empty changelog files with zero release entries', () => {
    assert.throws(
      () => parseChangelog('# Changelog\n\nNothing yet.\n', { pluginName: 'agy-todo' }),
      /no release entries/i,
    );
  });

  it('rejects invalid calendar dates like 2026-02-30', () => {
    const md = '## v1.0.0 - 2026-02-30\n\nInvalid date entry.\n';
    assert.throws(() => parseChangelog(md, { pluginName: 'agy-todo' }), /invalid.*date/i);
  });

  it('rejects duplicate versions', () => {
    const md = [
      '## v1.0.0 - 2026-12-30',
      '',
      'First summary.',
      '',
      '## v1.0.0 - 2026-12-29',
      '',
      'Duplicate summary.',
    ].join('\n');
    assert.throws(() => parseChangelog(md, { pluginName: 'agy-todo' }), /duplicate/i);
  });

  it('rejects non-descending semver order', () => {
    const md = [
      '## v1.0.0 - 2026-12-30',
      '',
      'Older version first.',
      '',
      '## v1.1.0 - 2026-12-29',
      '',
      'Newer version second.',
    ].join('\n');
    assert.throws(() => parseChangelog(md, { pluginName: 'agy-todo' }), /descending/i);
  });

  it('rejects missing opening summary', () => {
    const md = ['## v1.0.0 - 2026-12-30', '', '### Highlights', '', '- Bullet only.'].join('\n');
    assert.throws(() => parseChangelog(md, { pluginName: 'agy-todo' }), /summary/i);
  });

  it('rejects ### Installation inside CHANGELOG.md', () => {
    const md = [
      '## v1.0.0 - 2026-12-30',
      '',
      'Summary text.',
      '',
      '### Installation',
      '',
      'Do not include this.',
    ].join('\n');
    assert.throws(() => parseChangelog(md, { pluginName: 'agy-todo' }), /Installation/i);
  });

  it('rejects malformed ## headings', () => {
    const md = ['## Release 1.0.0', '', 'Summary text.'].join('\n');
    assert.throws(() => parseChangelog(md, { pluginName: 'agy-todo' }), /heading/i);
  });

  it('strips a leading UTF-8 BOM so the first release heading is preserved', () => {
    const single = '\uFEFF## v2.0.0 - 2026-12-31\n\nSingle entry after BOM.\n';
    const singleParsed = parseChangelog(single, { pluginName: 'agy-todo' });
    assert.equal(singleParsed.entries.length, 1);
    assert.equal(singleParsed.entries[0].version, '2.0.0');
    assert.equal(singleParsed.entries[0].date, '2026-12-31');

    const multi = [
      '\uFEFF## v2.0.0 - 2026-12-31',
      '',
      'Newest entry after BOM.',
      '',
      '## v1.0.0 - 2026-12-25',
      '',
      'Initial entry.',
    ].join('\n');
    const multiParsed = parseChangelog(multi, { pluginName: 'agy-todo' });
    assert.equal(multiParsed.entries.length, 2);
    assert.equal(multiParsed.entries[0].version, '2.0.0');
    assert.equal(multiParsed.entries[1].version, '1.0.0');
  });

  it('ignores headings, ### Installation, and bullets inside backtick and tilde code fences', () => {
    const md = [
      '## v1.0.0 - 2026-12-31',
      '',
      'Summary with fenced examples.',
      '',
      '### Changes',
      '',
      '```markdown',
      '## Setup',
      '### Installation',
      '- not a bullet item',
      '```',
      '',
      '````markdown',
      '```',
      '## Still inside four-backtick fence',
      '### Installation',
      '- still not a bullet',
      '~~~',
      '````',
      '',
      '~~~markdown',
      '## Tilde heading',
      '### Installation',
      '- tilde list item',
      '```',
      '~~~',
      '',
      '- Real change bullet.',
    ].join('\n');

    const parsed = parseChangelog(md, { pluginName: 'agy-todo' });
    assert.equal(parsed.entries.length, 1);
    const changes = parsed.entries[0].sections[0];
    assert.equal(changes.kind, 'changes');
    assert.deepEqual(changes.items, [{ text: 'Real change bullet.', children: [] }]);
    assert.equal(changes.paragraphs.length, 3);
    assert.ok(changes.paragraphs[0].includes('## Setup'));
    assert.ok(changes.paragraphs[1].includes('## Still inside four-backtick fence'));
    assert.ok(changes.paragraphs[2].includes('## Tilde heading'));
  });

  it('rejects prose paragraphs inside ### Highlights', () => {
    const md = [
      '## v1.0.0 - 2026-12-31',
      '',
      'Opening summary sentence.',
      '',
      '### Highlights',
      '',
      'Prose paragraph that should be a bullet.',
      '',
      '- Valid highlight bullet.',
    ].join('\n');

    assert.throws(() => parseChangelog(md, { pluginName: 'agy-todo' }), /### Highlights/);
  });
});

describe('findChangelogEntry', () => {
  it('normalizes optional leading v', () => {
    const changelog = parseChangelog('## v1.2.0 - 2026-12-29\n\nAdds sync.\n', {
      pluginName: 'agy-todo',
    });
    assert.equal(findChangelogEntry(changelog, '1.2.0')?.version, '1.2.0');
    assert.equal(findChangelogEntry(changelog, 'v1.2.0')?.version, '1.2.0');
    assert.equal(findChangelogEntry(changelog, '9.9.9'), undefined);
  });
});

describe('validateReleaseChangelogEntry', () => {
  it('returns the entry when present and throws contextual errors otherwise', () => {
    withTempDir((dir) => {
      const missingPath = path.join(dir, 'CHANGELOG.md');
      assert.throws(
        () =>
          validateReleaseChangelogEntry(missingPath, { pluginName: 'agy-todo', version: '1.0.0' }),
        /CHANGELOG\.md/,
      );

      fs.writeFileSync(missingPath, '# Changelog\n\n## v1.0.0 - 2026-12-25\n\nInitial.\n', 'utf8');
      const entry = validateReleaseChangelogEntry(missingPath, {
        pluginName: 'agy-todo',
        version: 'v1.0.0',
      });
      assert.equal(entry.version, '1.0.0');

      assert.throws(
        () =>
          validateReleaseChangelogEntry(missingPath, { pluginName: 'agy-todo', version: '1.1.0' }),
        /1\.1\.0/,
      );
    });
  });
});

describe('formatGitHubReleaseBody', () => {
  it('preserves rawBody verbatim and appends canonical Installation block', () => {
    const changelog = parseChangelog(
      [
        '## v0.6.0 - 2026-12-30',
        '',
        'Adds turn diffs.',
        '',
        '### Highlights',
        '',
        '- Better diffs.',
      ].join('\n'),
      { pluginName: 'agy-review-board' },
    );

    const body = formatGitHubReleaseBody(changelog.entries[0], { pluginName: 'agy-review-board' });
    const expected = [
      'Adds turn diffs.',
      '',
      '### Highlights',
      '',
      '- Better diffs.',
      '',
      '### Installation',
      '',
      'Install or update via the marketplace catalog (`marketplace.json`), or download and unpack `agy-review-board-v0.6.0.zip` from the release assets below:',
      '',
      '```bash',
      'agy plugin install ./agy-review-board',
      '```',
      '',
      'Verify archive integrity against `SHA256SUMS.txt`.',
      '',
    ].join('\n');

    assert.equal(body, expected);
  });
});

describe('getUnexpectedDirtyPaths', () => {
  it('parses NUL-delimited modified, untracked, staged, and renamed entries', () => {
    const porcelainZ = [
      ' M plugins/agy-todo/CHANGELOG.md',
      '?? plugins/agy-review-board/CHANGELOG.md',
      'M  README.md',
      'R  docs/new-name.md\0docs/old-name.md',
      '',
    ].join('\0');

    const result = getUnexpectedDirtyPaths(porcelainZ, ['plugins/agy-todo/CHANGELOG.md']);
    assert.deepEqual(result.matchedAllowed, ['plugins/agy-todo/CHANGELOG.md']);
    assert.deepEqual(result.unexpected, [
      'plugins/agy-review-board/CHANGELOG.md',
      'README.md',
      'docs/new-name.md',
      'docs/old-name.md',
    ]);
  });

  it('handles empty output and allowed-only changes', () => {
    assert.deepEqual(getUnexpectedDirtyPaths('', ['plugins/agy-todo/CHANGELOG.md']), {
      unexpected: [],
      matchedAllowed: [],
    });

    assert.deepEqual(
      getUnexpectedDirtyPaths('?? plugins/agy-todo/CHANGELOG.md\0', [
        'plugins/agy-todo/CHANGELOG.md',
      ]),
      {
        unexpected: [],
        matchedAllowed: ['plugins/agy-todo/CHANGELOG.md'],
      },
    );
  });
});
