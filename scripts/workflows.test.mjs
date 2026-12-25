import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');

/**
 * Extracts step metadata (`name`, `env`, `run`) from a GitHub Actions workflow YAML file
 * without requiring external YAML parser dependencies.
 */
function extractWorkflowRunBlocks(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const blocks = [];
  let currentStepName = null;
  let currentStepIndent = -1;
  let currentEnv = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const stepStartMatch = /^(\s*)-\s+(.*)$/.exec(line);
    if (stepStartMatch) {
      currentStepIndent = stepStartMatch[1].length;
      currentStepName = null;
      currentEnv = {};
      const rest = stepStartMatch[2];
      const nameMatch = /^name:\s*(.+)$/.exec(rest);
      if (nameMatch) {
        currentStepName = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
      }
      const inlineRunMatch = /^run:\s*(.*)$/.exec(rest);
      if (inlineRunMatch) {
        const block = readRunValue(lines, i, currentStepIndent + 2, inlineRunMatch[1]);
        blocks.push({
          name: currentStepName ?? `<unnamed step at line ${i + 1}>`,
          line: i + 1,
          env: { ...currentEnv },
          script: block.script,
        });
        i = block.endIndex;
      }
      continue;
    }

    if (currentStepIndent >= 0) {
      const trimmed = line.trim();
      if (trimmed !== '' && !trimmed.startsWith('#')) {
        const indent = line.length - line.trimStart().length;
        if (indent <= currentStepIndent) {
          currentStepIndent = -1;
          currentStepName = null;
          currentEnv = {};
          continue;
        }
      }

      const nameMatch = /^(\s+)name:\s*(.+)$/.exec(line);
      if (nameMatch && nameMatch[1].length === currentStepIndent + 2) {
        currentStepName = nameMatch[2].trim().replace(/^['"]|['"]$/g, '');
        continue;
      }

      const envMatch = /^(\s+)env:\s*$/.exec(line);
      if (envMatch && envMatch[1].length === currentStepIndent + 2) {
        const envIndent = envMatch[1].length;
        let j = i + 1;
        while (j < lines.length) {
          const envLine = lines[j];
          const envTrimmed = envLine.trim();
          if (envTrimmed === '' || envTrimmed.startsWith('#')) {
            j += 1;
            continue;
          }
          const indent = envLine.length - envLine.trimStart().length;
          if (indent <= envIndent) break;
          const kvMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(envLine);
          if (kvMatch) {
            currentEnv[kvMatch[1]] = kvMatch[2].trim();
          }
          j += 1;
        }
        i = j - 1;
        continue;
      }

      const runMatch = /^(\s+)run:\s*(.*)$/.exec(line);
      if (runMatch && runMatch[1].length === currentStepIndent + 2) {
        const block = readRunValue(lines, i, runMatch[1].length, runMatch[2]);
        blocks.push({
          name: currentStepName ?? `<unnamed step at line ${i + 1}>`,
          line: i + 1,
          env: { ...currentEnv },
          script: block.script,
        });
        i = block.endIndex;
      }
    }
  }

  return blocks;
}

function readRunValue(lines, startIndex, keyIndent, restOfLine) {
  const trimmedRest = restOfLine.trim();
  if (!/^[|>][-+]?$/.test(trimmedRest)) {
    return { script: trimmedRest, endIndex: startIndex };
  }

  const bodyLines = [];
  let blockIndent = null;
  let j = startIndex + 1;
  while (j < lines.length) {
    const line = lines[j];
    if (line.trim() === '') {
      bodyLines.push('');
      j += 1;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= keyIndent) {
      break;
    }
    if (blockIndent === null) {
      blockIndent = indent;
    }
    bodyLines.push(line.slice(Math.min(blockIndent, indent)));
    j += 1;
  }

  return {
    script: bodyLines.join('\n').trimEnd(),
    endIndex: j - 1,
  };
}

function runResolveReleaseTarget(script, envVars) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-release-tag-test-'));
  const outputFile = path.join(tempDir, 'github_output.txt');
  fs.writeFileSync(outputFile, '', 'utf8');

  try {
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH ?? '',
        GITHUB_OUTPUT: outputFile,
        ...envVars,
      },
      encoding: 'utf8',
    });

    const outputs = {};
    const rawOutput = fs.readFileSync(outputFile, 'utf8');
    for (const line of rawOutput.split(/\r?\n/)) {
      if (!line) continue;
      const eq = line.indexOf('=');
      if (eq !== -1) {
        outputs[line.slice(0, eq)] = line.slice(eq + 1);
      }
    }

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      outputs,
      tempDir,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('GitHub Actions workflows static safety', () => {
  const workflowFiles = fs
    .readdirSync(workflowsDir)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .sort();

  it('forbids ${{ inputs.* }} interpolation inside any run: block in .github/workflows/', () => {
    assert.ok(workflowFiles.length > 0, 'Expected at least one workflow file');

    for (const file of workflowFiles) {
      const content = fs.readFileSync(path.join(workflowsDir, file), 'utf8');
      const blocks = extractWorkflowRunBlocks(content);
      for (const block of blocks) {
        assert.doesNotMatch(
          block.script,
          /\$\{\{\s*inputs\.[^}]*\}\}/,
          `${file}:${block.line} (${block.name}) must not interpolate \${{ inputs.* }} directly in run:`,
        );
      }
    }
  });

  it('forbids any ${{ ... }} expression inside run: blocks in release.yml', () => {
    const releaseContent = fs.readFileSync(path.join(workflowsDir, 'release.yml'), 'utf8');
    const blocks = extractWorkflowRunBlocks(releaseContent);
    assert.ok(blocks.length >= 6, 'Expected release.yml to contain run: steps');

    for (const block of blocks) {
      assert.doesNotMatch(
        block.script,
        /\$\{\{[^}]*\}\}/,
        `release.yml:${block.line} (${block.name}) must pass GitHub expressions via env: instead of interpolating them in run:`,
      );

      const syntaxCheck = spawnSync('bash', ['-n'], {
        input: block.script,
        encoding: 'utf8',
      });
      assert.equal(
        syntaxCheck.status,
        0,
        `release.yml:${block.line} (${block.name}) failed bash -n: ${syntaxCheck.stderr}`,
      );
    }
  });
});

describe('release.yml Resolve release target step', () => {
  const releaseContent = fs.readFileSync(path.join(workflowsDir, 'release.yml'), 'utf8');
  const blocks = extractWorkflowRunBlocks(releaseContent);
  const resolveStep = blocks.find((b) => b.name === 'Resolve release target');

  it('binds EVENT_NAME and INPUT_TAG via step env:', () => {
    assert.ok(resolveStep, 'Resolve release target step must exist in release.yml');
    assert.equal(resolveStep.env.EVENT_NAME, '${{ github.event_name }}');
    assert.equal(resolveStep.env.INPUT_TAG, '${{ inputs.tag }}');
  });

  it('accepts valid semver tag (v0.1.0) on workflow_dispatch', () => {
    const res = runResolveReleaseTarget(resolveStep.script, {
      EVENT_NAME: 'workflow_dispatch',
      INPUT_TAG: 'v0.1.0',
      GITHUB_REF_NAME: 'main',
    });

    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.outputs, {
      mode: 'all',
      plugin: '',
      version: '0.1.0',
      tag: 'v0.1.0',
    });
  });

  it('accepts valid plugin tag matching plugin.json version on workflow_dispatch', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'plugins', 'agy-todo', 'plugin.json'), 'utf8'),
    );
    const tag = `agy-todo-v${manifest.version}`;
    const res = runResolveReleaseTarget(resolveStep.script, {
      EVENT_NAME: 'workflow_dispatch',
      INPUT_TAG: tag,
      GITHUB_REF_NAME: 'main',
    });

    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.outputs, {
      mode: 'plugin',
      plugin: 'agy-todo',
      version: manifest.version,
      tag,
    });
  });

  it('reads GITHUB_REF_NAME on push tag triggers', () => {
    const res = runResolveReleaseTarget(resolveStep.script, {
      EVENT_NAME: 'push',
      INPUT_TAG: '',
      GITHUB_REF_NAME: 'v1.2.3',
    });

    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.outputs, {
      mode: 'all',
      plugin: '',
      version: '1.2.3',
      tag: 'v1.2.3',
    });
  });

  it('rejects empty and whitespace-only INPUT_TAG values', () => {
    for (const invalidTag of ['', '   ', '\t\n']) {
      const res = runResolveReleaseTarget(resolveStep.script, {
        EVENT_NAME: 'workflow_dispatch',
        INPUT_TAG: invalidTag,
        GITHUB_REF_NAME: 'main',
      });

      assert.notEqual(res.status, 0, `Expected non-zero exit for tag ${JSON.stringify(invalidTag)}`);
      assert.match(res.stderr, /Invalid release tag:/);
    }
  });

  it('rejects shell metacharacter payloads without evaluating them', () => {
    const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cmd-inj-sentinel-'));
    const sentinelFile = path.join(sentinelDir, 'pwned');

    try {
      const payloads = [
        `$(touch ${sentinelFile})`,
        `\`touch ${sentinelFile}\``,
        `v0.1.0"; touch ${sentinelFile}; #`,
        `v0.1.0$(touch ${sentinelFile})`,
      ];

      for (const payload of payloads) {
        const res = runResolveReleaseTarget(resolveStep.script, {
          EVENT_NAME: 'workflow_dispatch',
          INPUT_TAG: payload,
          GITHUB_REF_NAME: 'main',
        });

        assert.notEqual(res.status, 0, `Expected non-zero exit for payload: ${payload}`);
        assert.equal(
          fs.existsSync(sentinelFile),
          false,
          `Shell payload was evaluated for input: ${payload}`,
        );
      }
    } finally {
      fs.rmSync(sentinelDir, { recursive: true, force: true });
    }
  });
});
