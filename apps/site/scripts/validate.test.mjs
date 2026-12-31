import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findLeakedReleaseAnchor, stripSerializedReleaseProse } from './validate.mjs';

const NODE_MODULES_LEAK_RE = /node_modules[\\/]/;
const ROOT_ASSET_LITERAL_RE = /["'`]\/(?:screenshots|assets|brand|parallax)\//;

describe('findLeakedReleaseAnchor', () => {
  it('detects patch release anchor IDs', () => {
    assert.equal(
      findLeakedReleaseAnchor('<article id="release-agy-todo-v1-2-1">'),
      'release-agy-todo-v1-2-1',
    );
    assert.equal(
      findLeakedReleaseAnchor('const id = "release-agy-todo-v1-2-10";'),
      'release-agy-todo-v1-2-10',
    );
  });

  it('detects prerelease anchor IDs', () => {
    assert.equal(
      findLeakedReleaseAnchor('href="#release-agy-todo-v1-2-0-rc-1"'),
      'release-agy-todo-v1-2-0-rc-1',
    );
  });

  it('allows major and minor X.Y.0 release anchor IDs', () => {
    assert.equal(findLeakedReleaseAnchor('<article id="release-agy-todo-v1-2-0">'), null);
    assert.equal(findLeakedReleaseAnchor('id="release-agy-review-board-v0-6-0"'), null);
  });
});

describe('stripSerializedReleaseProse', () => {
  const sampleReleases = {
    entries: [
      {
        summary: 'Removed `node_modules/pkg` and fixed "/assets/logo.png" path.',
        highlights: [
          {
            text: 'Bundled \'node_modules/pkg\' without `"/assets/logo.png"`',
            children: ['See `node_modules/pkg` docs with ${var} and `tick`.'],
          },
        ],
        details: [
          {
            paragraphs: ['Updated "/assets/logo.png" reference.'],
            items: [
              {
                text: 'node_modules/pkg',
                children: ['node_modules/pkg extra detail for "/assets/logo.png"'],
              },
            ],
          },
        ],
      },
    ],
  };

  it('strips raw, double-quoted, single-quoted, and template-literal serialized prose', () => {
    const rawProse = 'Removed `node_modules/pkg` and fixed "/assets/logo.png" path.';
    const doubleQuoted = JSON.stringify(rawProse).slice(1, -1);
    const singleQuotedProse = 'Bundled \'node_modules/pkg\' without `"/assets/logo.png"`';
    const singleQuoted = JSON.stringify(singleQuotedProse)
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll("'", "\\'");
    const templateProse = 'See `node_modules/pkg` docs with ${var} and `tick`.';
    const templateEscaped = JSON.stringify(templateProse)
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll('`', '\\`')
      .replaceAll('${', '\\${');

    const bundle = [
      rawProse,
      `const a = "${doubleQuoted}";`,
      `const b = '${singleQuoted}';`,
      `const c = \`${templateEscaped}\`;`,
      'const d = "node_modules/pkg extra detail for \\"/assets/logo.png\\"";',
    ].join('\n');

    const sanitized = stripSerializedReleaseProse(bundle, sampleReleases);
    assert.equal(NODE_MODULES_LEAK_RE.test(sanitized), false);
    assert.equal(ROOT_ASSET_LITERAL_RE.test(sanitized), false);
  });

  it('preserves real node_modules/ and root-absolute asset literals outside release prose', () => {
    const bundle = [
      'const ok = "node_modules/pkg";',
      'const realLeak = "node_modules/other-pkg/index.js";',
      'const realAsset = "/assets/real-logo.png";',
    ].join('\n');

    const sanitized = stripSerializedReleaseProse(bundle, sampleReleases);
    assert.equal(NODE_MODULES_LEAK_RE.test(sanitized), true);
    assert.equal(ROOT_ASSET_LITERAL_RE.test(sanitized), true);
  });
});
