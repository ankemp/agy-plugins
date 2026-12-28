import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const __dirname = import.meta.dirname;
const publicDir = path.resolve(__dirname, '../public');
const unixInstallerPath = path.join(publicDir, 'install.sh');
const windowsInstallerPath = path.join(publicDir, 'install.ps1');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const checksum = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(Object.keys(entries).length, 8);
  endRecord.writeUInt16LE(Object.keys(entries).length, 10);
  endRecord.writeUInt32LE(centralDir.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, endRecord]);
}

function runAsync(command, args, { stdin, env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
    if (stdin !== undefined) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

function isPureAscii(buffer) {
  return buffer.every((byte) => byte <= 0x7f);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function createTestHarness({ tamperTodoSha = false, onCatalogRequest } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-installer-test-'));
  const logFile = path.join(tmpDir, 'agy-calls.log');
  const stubAgy = path.join(tmpDir, 'stub-agy.sh');
  const stubAgyPs1 = path.join(tmpDir, 'stub-agy.ps1');
  const escapedLogFile = logFile.replaceAll("'", "''");

  fs.writeFileSync(
    stubAgy,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "plugin" ] && [ "\${2:-}" = "list" ] && [ "\${3:-}" = "--json" ]; then
  printf '[{"name":"agy-todo","version":"1.0.0"}]\\n'
  exit 0
fi
if [ "\${1:-}" = "plugin" ] && [ "\${2:-}" = "install" ]; then
  target="\${3:-}"
  has_manifest="no"
  if [ -f "$target/plugin.json" ]; then
    has_manifest="yes"
  fi
  printf 'install\\t%s\\t%s\\n' "$target" "$has_manifest" >>"${logFile}"
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  );

  fs.writeFileSync(
    stubAgyPs1,
    `param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ArgsList
)
if ($ArgsList.Count -ge 3 -and $ArgsList[0] -eq 'plugin' -and $ArgsList[1] -eq 'list' -and $ArgsList[2] -eq '--json') {
    Write-Output '[{"name":"agy-todo","version":"1.0.0"}]'
    exit 0
}
if ($ArgsList.Count -ge 3 -and $ArgsList[0] -eq 'plugin' -and $ArgsList[1] -eq 'install') {
    $target = $ArgsList[2]
    $hasManifest = if (Test-Path -LiteralPath (Join-Path $target 'plugin.json')) { 'yes' } else { 'no' }
    Add-Content -LiteralPath '${escapedLogFile}' -Value ("install\`t$target\`t$hasManifest")
    exit 0
}
exit 1
`,
    'ascii',
  );

  const todoZip = createStoredZip({
    'plugin.json': JSON.stringify({ name: 'agy-todo', version: '1.1.0' }),
  });
  const reviewZip = createStoredZip({
    'plugin.json': JSON.stringify({ name: 'agy-review-board', version: '0.5.0' }),
  });

  const files = new Map([
    ['/agy-todo-v1.1.0.zip', todoZip],
    ['/agy-review-board-v0.5.0.zip', reviewZip],
  ]);

  let server;
  const baseUrl = await new Promise((resolve, reject) => {
    server = http.createServer(async (req, res) => {
      const reqPath = (req.url ?? '/').split('?')[0];
      if (reqPath === '/marketplace.json') {
        const addr = server.address();
        const origin = `http://127.0.0.1:${addr.port}`;
        const todoSha = tamperTodoSha ? '0'.repeat(64) : sha256Hex(todoZip);
        const body = JSON.stringify({
          name: 'test-marketplace',
          owner: { name: 'ankemp' },
          plugins: [
            {
              name: 'agy-todo',
              version: '1.1.0',
              description: 'Scratchpad sidecar.',
              source: {
                url: `${origin}/agy-todo-v1.1.0.zip`,
                sha256: todoSha,
              },
            },
            {
              name: 'agy-review-board',
              version: '0.5.0',
              description: 'Local diff review board.',
              source: {
                url: `${origin}/agy-review-board-v0.5.0.zip`,
                sha256: sha256Hex(reviewZip),
              },
            },
          ],
        });
        try {
          if (onCatalogRequest) {
            await onCatalogRequest();
          }
        } finally {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(body);
        }
        return;
      }
      const data = files.get(reqPath);
      if (data) {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(data);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  const run = (args, { stdin, extraEnv = {}, cwd } = {}) =>
    runAsync('/bin/bash', [unixInstallerPath, ...args], {
      stdin,
      cwd,
      env: {
        ...process.env,
        AGY_MARKETPLACE_URL: `${baseUrl}/marketplace.json`,
        AGY_BIN: stubAgy,
        AGY_ALLOW_INSECURE_HTTP: '1',
        ...extraEnv,
      },
    });

  const runPiped = (args, { extraEnv = {} } = {}) =>
    runAsync('/bin/bash', ['-s', '--', ...args], {
      stdin: fs.readFileSync(unixInstallerPath, 'utf8'),
      env: {
        ...process.env,
        AGY_MARKETPLACE_URL: `${baseUrl}/marketplace.json`,
        AGY_BIN: stubAgy,
        AGY_ALLOW_INSECURE_HTTP: '1',
        ...extraEnv,
      },
    });

  const runPwsh = (psCommand, { extraEnv = {} } = {}) =>
    runAsync('pwsh', ['-NoProfile', '-Command', psCommand], {
      env: {
        ...process.env,
        AGY_MARKETPLACE_URL: `${baseUrl}/marketplace.json`,
        AGY_BIN: stubAgyPs1,
        AGY_ALLOW_INSECURE_HTTP: '1',
        ...extraEnv,
      },
    });

  const readCalls = () => {
    if (!fs.existsSync(logFile)) {
      return [];
    }
    return fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t'));
  };

  const cleanup = async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { baseUrl, run, runPiped, runPwsh, readCalls, cleanup };
}

test('install.sh passes bash -n syntax check and is pure ASCII', () => {
  const bytes = fs.readFileSync(unixInstallerPath);
  const source = bytes.toString('utf8');
  assert.ok(source.startsWith('#!/usr/bin/env bash\n'));
  assert.ok(isPureAscii(bytes), 'install.sh must contain only ASCII characters');
  const res = spawnSync('/bin/bash', ['-n', unixInstallerPath], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
});

test('install.ps1 passes PowerShell 5.1 static hygiene checks (and pwsh AST parse if installed)', () => {
  const bytes = fs.readFileSync(windowsInstallerPath);
  const source = bytes.toString('utf8');
  assert.ok(isPureAscii(bytes), 'install.ps1 must contain only ASCII characters');
  for (const token of [
    'param(',
    '-UseBasicParsing',
    'Get-FileHash',
    'Expand-Archive',
    'Tls12',
    'ValueFromRemainingArguments',
    '-Plugins $Plugins -All:$All -List:$List -DryRun:$DryRun -VerifyAttestation:$VerifyAttestation -MarketplaceUrl $MarketplaceUrl -Help:$Help',
    '$null -eq $catalogData.plugins',
    'if ($null -eq $rawSelection)',
    "'No selection received. Aborting.'",
    '[int]::TryParse(',
  ]) {
    assert.ok(source.includes(token), `install.ps1 missing required token: ${token}`);
  }
  const positionalBindingCount =
    source.split('[CmdletBinding(PositionalBinding = $false)]').length - 1;
  assert.ok(
    positionalBindingCount >= 2,
    `install.ps1 must declare [CmdletBinding(PositionalBinding = $false)] on both outer and inner blocks (found ${positionalBindingCount})`,
  );
  assert.ok(
    !/\bexit\s+0\b/i.test(source),
    'install.ps1 must use return instead of exit 0 so irm | iex does not close the shell',
  );

  const pwshCheck = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-Command',
      `$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${windowsInstallerPath}', [ref]$null, [ref]$errors) | Out-Null; if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }`,
    ],
    { encoding: 'utf8' },
  );
  if (pwshCheck.error?.code !== 'ENOENT') {
    assert.equal(pwshCheck.status, 0, pwshCheck.stderr || pwshCheck.stdout);
  }
});

test('install.sh supports --help, --list, --dry-run, positional, piped, --all, and rejects bad inputs', async () => {
  const harness = await createTestHarness();
  try {
    const helpRes = await harness.run(['--help']);
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /install\.sh \| bash/);
    assert.match(helpRes.stdout, /--all/);

    const listRes = await harness.run(['--list']);
    assert.equal(listRes.status, 0, listRes.stderr);
    assert.match(listRes.stdout, /agy-todo\s+v1\.1\.0\s+\[installed v1\.0\.0 -> update v1\.1\.0\]/);
    assert.match(listRes.stdout, /agy-review-board\s+v0\.5\.0/);

    const dryRunRes = await harness.run(['--dry-run', 'agy-todo']);
    assert.equal(dryRunRes.status, 0, dryRunRes.stderr);
    assert.match(dryRunRes.stdout, /\[dry-run\] Would download agy-todo/);
    assert.equal(harness.readCalls().length, 0);

    const singleRes = await harness.run(['agy-todo']);
    assert.equal(singleRes.status, 0, singleRes.stderr);
    let calls = harness.readCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'install');
    assert.ok(calls[0][1].endsWith('/unpacked/agy-todo'));
    assert.equal(calls[0][2], 'yes');
    assert.equal(fs.existsSync(calls[0][1]), false, 'temp unpacked directory should be cleaned up');

    const pipedRes = await harness.runPiped(['agy-review-board']);
    assert.equal(pipedRes.status, 0, pipedRes.stderr);
    calls = harness.readCalls();
    assert.equal(calls.length, 2);
    assert.ok(calls[1][1].endsWith('/unpacked/agy-review-board'));
    assert.equal(calls[1][2], 'yes');

    const allRes = await harness.run(['--all']);
    assert.equal(allRes.status, 0, allRes.stderr);
    assert.equal(harness.readCalls().length, 4);

    const unknownRes = await harness.run(['not-a-plugin']);
    assert.notEqual(unknownRes.status, 0);
    assert.match(unknownRes.stderr, /Unknown plugin: not-a-plugin/);

    const badFlagRes = await harness.run(['--unknown-flag']);
    assert.notEqual(badFlagRes.status, 0);
    assert.match(badFlagRes.stderr, /Unknown option: --unknown-flag/);
  } finally {
    await harness.cleanup();
  }
});

test('install.sh aborts before extracting when SHA-256 checksum mismatches', async () => {
  const harness = await createTestHarness({ tamperTodoSha: true });
  try {
    const res = await harness.run(['agy-todo']);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /SHA-256 mismatch/);
    assert.equal(harness.readCalls().length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('install.sh rejects CLI glob arguments without expanding against cwd', async () => {
  const globCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-glob-cli-'));
  fs.mkdirSync(path.join(globCwd, 'agy-todo'));
  const harness = await createTestHarness();
  try {
    const positionalRes = await harness.run(['agy-*'], { cwd: globCwd });
    assert.notEqual(positionalRes.status, 0);
    assert.match(positionalRes.stderr, /Unknown plugin: agy-\*/);
    assert.equal(harness.readCalls().length, 0);

    const flagRes = await harness.run(['--plugin', 'agy-*'], { cwd: globCwd });
    assert.notEqual(flagRes.status, 0);
    assert.match(flagRes.stderr, /Unknown plugin: agy-\*/);
    assert.equal(harness.readCalls().length, 0);
  } finally {
    await harness.cleanup();
    fs.rmSync(globCwd, { recursive: true, force: true });
  }
});

test('install.sh parse_selection_tokens rejects overflow and globs, handles octal numbers and lists', async () => {
  const selCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-glob-sel-'));
  fs.writeFileSync(path.join(selCwd, '1'), '');
  fs.writeFileSync(path.join(selCwd, '2'), '');
  try {
    const runParser = (input) =>
      runAsync(
        '/bin/bash',
        [
          '-c',
          `set -euo pipefail
source "$1"
PLUGIN_NAMES=(p1 p2 p3 p4 p5 p6 p7 p8 p9)
SELECTED_INDICES=()
parse_selection_tokens "$2"
printf '%s\\n' "\${SELECTED_INDICES[*]-}"`,
          '_',
          unixInstallerPath,
          input,
        ],
        { cwd: selCwd },
      );

    const overflowRes = await runParser('999999999999999999999');
    assert.notEqual(overflowRes.status, 0, 'integer overflow token must be rejected');

    const octalRes = await runParser('08 09');
    assert.equal(octalRes.status, 0, octalRes.stderr);
    assert.equal(octalRes.stdout.trim(), '7 8');

    const globRes = await runParser('*');
    assert.notEqual(globRes.status, 0, 'glob token * must be rejected');

    const listRes = await runParser('1, 3');
    assert.equal(listRes.status, 0, listRes.stderr);
    assert.equal(listRes.stdout.trim(), '0 2');
  } finally {
    fs.rmSync(selCwd, { recursive: true, force: true });
  }
});

test('install.sh cleans up temp directory and exits 143 on SIGTERM', async () => {
  const isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sigterm-test-'));
  let child;
  let hookError = null;
  let hookRan = false;
  const harness = await createTestHarness({
    onCatalogRequest: async () => {
      hookRan = true;
      try {
        assert.equal(
          fs.readdirSync(isolatedTmpDir).length,
          1,
          'mktemp -d must create exactly one temp dir under TMPDIR before curl runs',
        );
        child.kill('SIGTERM');
      } catch (err) {
        hookError = err;
      }
    },
  });
  try {
    const exitInfo = await new Promise((resolve, reject) => {
      child = spawn('/bin/bash', [unixInstallerPath, '--list'], {
        env: {
          ...process.env,
          AGY_MARKETPLACE_URL: `${harness.baseUrl}/marketplace.json`,
          AGY_BIN: path.join(isolatedTmpDir, 'no-agy'),
          AGY_ALLOW_INSECURE_HTTP: '1',
          TMPDIR: isolatedTmpDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal }));
    });
    assert.equal(hookRan, true, 'onCatalogRequest hook must have fired');
    assert.ifError(hookError);
    assert.equal(exitInfo.code, 143, `expected exit code 143, got ${JSON.stringify(exitInfo)}`);
    assert.deepEqual(
      fs.readdirSync(isolatedTmpDir),
      [],
      'temp dir under TMPDIR must be cleaned up on SIGTERM',
    );
  } finally {
    await harness.cleanup();
    fs.rmSync(isolatedTmpDir, { recursive: true, force: true });
  }
});

test('install.sh defines main(), BASH_SOURCE guard, and isolates unzip stdin', () => {
  const source = fs.readFileSync(unixInstallerPath, 'utf8');
  assert.match(source, /^main\(\) \{$/m);
  assert.match(
    source.trimEnd(),
    /if \[ "\$\{BASH_SOURCE\[0\]:-\$0\}" = "\$0" \]; then\n {2}main "\$@"\nfi$/,
  );
  assert.match(source, /unzip -qo "\$zip_path" -d "\$extract_dir" <\/dev\/null/);
});

test('install.ps1 E2E via pwsh when installed', async (t) => {
  if (spawnSync('pwsh', ['--version'], { encoding: 'utf8' }).error?.code === 'ENOENT') {
    t.skip('pwsh not installed');
    return;
  }

  const escapedInstallerPath = windowsInstallerPath.replaceAll("'", "''");
  const harness = await createTestHarness();
  try {
    const helpRes = await harness.runPwsh(`& '${escapedInstallerPath}' -Help`);
    assert.equal(helpRes.status, 0, helpRes.stderr || helpRes.stdout);
    assert.match(helpRes.stdout, /install\.ps1/);
    assert.match(helpRes.stdout, /-All/);

    const listRes = await harness.runPwsh(`& '${escapedInstallerPath}' -List`);
    assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
    assert.match(listRes.stdout, /agy-todo\s+v1\.1\.0\s+\[installed v1\.0\.0 -> update v1\.1\.0\]/);
    assert.match(listRes.stdout, /agy-review-board\s+v0\.5\.0/);

    const dryRunRes = await harness.runPwsh(`& '${escapedInstallerPath}' -DryRun agy-todo`);
    assert.equal(dryRunRes.status, 0, dryRunRes.stderr || dryRunRes.stdout);
    assert.match(dryRunRes.stdout, /\[dry-run\] Would download agy-todo/);
    assert.equal(harness.readCalls().length, 0);

    const scriptblockRes = await harness.runPwsh(
      `& ([scriptblock]::Create((Get-Content -Raw '${escapedInstallerPath}'))) agy-todo`,
    );
    assert.equal(scriptblockRes.status, 0, scriptblockRes.stderr || scriptblockRes.stdout);
    let calls = harness.readCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'install');
    assert.match(calls[0][1], /[\\/]unpacked[\\/]agy-todo$/);
    assert.equal(calls[0][2], 'yes');

    const multiRes = await harness.runPwsh(`& '${escapedInstallerPath}' agy-review-board agy-todo`);
    assert.equal(multiRes.status, 0, multiRes.stderr || multiRes.stdout);
    calls = harness.readCalls();
    assert.equal(calls.length, 3);
    assert.match(calls[1][1], /[\\/]unpacked[\\/]agy-review-board$/);
    assert.equal(calls[1][2], 'yes');
    assert.match(calls[2][1], /[\\/]unpacked[\\/]agy-todo$/);
    assert.equal(calls[2][2], 'yes');

    const allRes = await harness.runPwsh(`& '${escapedInstallerPath}' -All`);
    assert.equal(allRes.status, 0, allRes.stderr || allRes.stdout);
    assert.equal(harness.readCalls().length, 5);
  } finally {
    await harness.cleanup();
  }

  const tamperedHarness = await createTestHarness({ tamperTodoSha: true });
  try {
    const tamperedRes = await tamperedHarness.runPwsh(`& '${escapedInstallerPath}' agy-todo`);
    assert.notEqual(tamperedRes.status, 0);
    assert.match(tamperedRes.stderr + tamperedRes.stdout, /SHA-256 mismatch/);
    assert.equal(tamperedHarness.readCalls().length, 0);
  } finally {
    await tamperedHarness.cleanup();
  }
});
