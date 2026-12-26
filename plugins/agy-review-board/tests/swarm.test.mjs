import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseBoardLandedLines,
  extractWorkerBriefs,
  createSwarmWatcher,
} from '../sidecars/review/lib/swarm.mjs';

function makeTmpAppData() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-swarm-test-'));
  const appDataDir = path.join(root, 'app-data');
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  return { root, appDataDir };
}

function setupSwarm(appDataDir, convId, files = {}) {
  const convDir = path.join(appDataDir, 'brain', convId);
  const swarmDir = path.join(convDir, '.system_generated', 'swarm');
  fs.mkdirSync(swarmDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const body = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    fs.writeFileSync(path.join(swarmDir, name), body, 'utf8');
  }
  return { convDir, swarmDir };
}

function listDirRecursive(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listDirRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out.sort();
}

describe('swarm.mjs', () => {
  const convUuid = 'fc3d0ef5-e411-4f4c-8300-b2c73eff369e';
  const otherUuid = '11111111-2222-3333-4444-555555555555';
  let tmpRoot;
  let appDataDir;

  beforeEach(() => {
    ({ root: tmpRoot, appDataDir } = makeTmpAppData());
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('parseBoardLandedLines', () => {
    it('parses canonical gate-post line with repeated roster-name and integrator-N', () => {
      const entries = [
        {
          seq: 5,
          agent: 'coordinator',
          time: '2026-12-23T18:00:00Z',
          text: 'gate: base=abc1234 wave=wave-1 landed: api-worker=1111111, api-worker=1111112, ui-worker=2222222, integrator-1=3333333',
        },
      ];
      const result = parseBoardLandedLines(entries);
      assert.equal(result.baseSha, 'abc1234');
      assert.deepEqual(result.landed, [
        {
          sha: '1111111',
          task: 'api-worker',
          wave: 'wave-1',
          seq: 5,
          time: '2026-12-23T18:00:00Z',
        },
        {
          sha: '1111112',
          task: 'api-worker',
          wave: 'wave-1',
          seq: 5,
          time: '2026-12-23T18:00:00Z',
        },
        { sha: '2222222', task: 'ui-worker', wave: 'wave-1', seq: 5, time: '2026-12-23T18:00:00Z' },
        {
          sha: '3333333',
          task: 'integrator-1',
          wave: 'wave-1',
          seq: 5,
          time: '2026-12-23T18:00:00Z',
        },
      ]);
    });

    it('tolerates omitted gate: prefix and falls back to plan.json.threads for wave', () => {
      const planJson = {
        threads: [
          { id: 'wave-1', title: 'Wave 1', goal: 'core', tasks: ['env-worker'] },
          { id: 'wave-2', title: 'Wave 2', goal: 'backend', tasks: ['git-worker', 'swarm-worker'] },
        ],
      };
      const entries = [
        {
          seq: 10,
          agent: 'coordinator',
          time: '2026-12-23T18:05:00Z',
          text: 'base=ABCDEF0123 wave=explicit-wave landed: git-worker=aaaaaaa, env-worker=bbbbbbb',
        },
        {
          seq: 11,
          agent: 'coordinator',
          time: '2026-12-23T18:06:00Z',
          text: 'base=abcdef0123 landed: swarm-worker=ccccccc',
        },
      ];
      const result = parseBoardLandedLines(entries, planJson);
      assert.equal(result.baseSha, 'abcdef0123');
      assert.deepEqual(result.landed, [
        {
          sha: 'aaaaaaa',
          task: 'git-worker',
          wave: 'explicit-wave',
          seq: 10,
          time: '2026-12-23T18:05:00Z',
        },
        {
          sha: 'bbbbbbb',
          task: 'env-worker',
          wave: 'explicit-wave',
          seq: 10,
          time: '2026-12-23T18:05:00Z',
        },
        {
          sha: 'ccccccc',
          task: 'swarm-worker',
          wave: 'wave-2',
          seq: 11,
          time: '2026-12-23T18:06:00Z',
        },
      ]);
    });

    it('falls back to legacy commits format associating with entry.agent or first @mention', () => {
      const planJson = {
        threads: [
          { id: 'wave-legacy', title: 'Legacy', goal: 'g', tasks: ['api-worker', 'ui-worker'] },
        ],
      };
      const entries = [
        {
          seq: 2,
          agent: 'api-worker',
          time: '2026-12-23T17:00:00Z',
          text: '[done] landed commits 198720323, 536a69c96 on branch',
        },
        {
          seq: 3,
          agent: 'coordinator',
          time: '2026-12-23T17:01:00Z',
          text: '@ui-worker commit deadbeef passed checks',
        },
        {
          seq: 4,
          agent: 'coordinator',
          time: '2026-12-23T17:02:00Z',
          kind: 'brief',
          text: '@ignored-worker example commits 1111111, 2222222 should not parse',
        },
      ];
      const result = parseBoardLandedLines(entries, planJson);
      assert.equal(result.baseSha, null);
      assert.deepEqual(result.landed, [
        {
          sha: '198720323',
          task: 'api-worker',
          wave: 'wave-legacy',
          seq: 2,
          time: '2026-12-23T17:00:00Z',
        },
        {
          sha: '536a69c96',
          task: 'api-worker',
          wave: 'wave-legacy',
          seq: 2,
          time: '2026-12-23T17:00:00Z',
        },
        {
          sha: 'deadbeef',
          task: 'ui-worker',
          wave: 'wave-legacy',
          seq: 3,
          time: '2026-12-23T17:01:00Z',
        },
      ]);
    });

    it('handles empty, null, or unrelated entries cleanly', () => {
      assert.deepEqual(parseBoardLandedLines([]), { baseSha: null, landed: [] });
      assert.deepEqual(parseBoardLandedLines(null), { baseSha: null, landed: [] });
      assert.deepEqual(
        parseBoardLandedLines([{ seq: 1, agent: 'coordinator', time: 't', text: 'hello world' }]),
        { baseSha: null, landed: [] },
      );
    });
  });

  describe('extractWorkerBriefs', () => {
    it('extracts kind=brief entries keyed by leading @mention with latest seq winning', () => {
      const entries = [
        {
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          time: 't1',
          text: '@api-worker first brief',
        },
        { seq: 2, agent: 'coordinator', time: 't2', text: '@api-worker not a brief' },
        {
          seq: 3,
          agent: 'coordinator',
          kind: 'brief',
          time: 't3',
          text: 'no leading mention @ui-worker',
        },
        {
          seq: 4,
          agent: 'coordinator',
          kind: 'brief',
          time: 't4',
          text: '  @api-worker updated brief',
        },
        { seq: 5, agent: 'coordinator', kind: 'brief', time: 't5', text: '@ui-worker build ui' },
      ];
      assert.deepEqual(extractWorkerBriefs(entries), {
        'api-worker': { seq: 4, time: 't4', text: '  @api-worker updated brief' },
        'ui-worker': { seq: 5, time: 't5', text: '@ui-worker build ui' },
      });
    });
  });

  describe('createSwarmWatcher', () => {
    it('returns inactive state cleanly when no .system_generated/swarm/ exists', () => {
      const watcher = createSwarmWatcher({ appDataDir });
      const state = watcher.readSwarmState(otherUuid);
      assert.deepEqual(state, {
        active: false,
        signature: 'none',
        snapshot: null,
        summary: null,
        provenance: { baseSha: null, landed: [] },
        deltaEntries: [],
        latestSeq: 0,
      });
    });

    it('returns inactive state cleanly for invalid conversation IDs', () => {
      const watcher = createSwarmWatcher({ appDataDir });
      const state = watcher.readSwarmState('../escape');
      assert.equal(state.active, false);
      assert.equal(state.signature, 'none');
      assert.equal(state.snapshot, null);
    });

    it('normalizes snapshot, summary, provenance, and briefs accurately', () => {
      const { swarmDir } = setupSwarm(appDataDir, convUuid, {
        'swarm.json': {
          version: 1,
          backend: 'local',
          swarm_id: 's1',
          created_at: '2026-12-23T17:00:00Z',
        },
        'plan.json': {
          goal: { title: 'Review Board', line: 'Build review board' },
          tasks: { 'api-worker': 'API', 'ui-worker': 'UI', 'old-worker': 'Old' },
          threads: [
            { id: 'wave-1', title: 'Wave 1', goal: 'Init', tasks: ['old-worker'] },
            { id: 'wave-2', title: 'Wave 2', goal: 'Core', tasks: ['api-worker', 'ui-worker'] },
          ],
        },
        'members.json': {
          title: 'AGY Review Board Swarm',
          members: {
            coordinator: { role: 'coordinator', phase: 'RUNNING' },
            'old-worker': { role: 'worker', phase: 'KILLED', killed: true },
            'api-worker': {
              role: 'worker',
              desired_state: 'WORKING',
              workspace_mode: 'share',
              workspace: '/tmp/wt-api',
            },
            'ui-worker': { role: 'worker', phase: 'WAITING', workspace_mode: 'inherit' },
          },
        },
        'board.jsonl':
          [
            JSON.stringify({
              seq: 1,
              agent: 'coordinator',
              kind: 'brief',
              time: 't1',
              text: '@api-worker own api',
            }),
            JSON.stringify({
              seq: 2,
              agent: 'coordinator',
              time: 't2',
              text: 'gate: base=abc1234 wave=wave-1 landed: old-worker=0000111',
            }),
            JSON.stringify({
              seq: 3,
              agent: 'coordinator',
              time: 't3',
              text: 'gate: base=abc1234 wave=wave-2 landed: api-worker=2222333',
            }),
          ].join('\n') + '\n',
      });

      const beforeFiles = listDirRecursive(swarmDir);
      const watcher = createSwarmWatcher({ appDataDir });
      const state = watcher.readSwarmState(convUuid);

      assert.equal(state.active, true);
      assert.notEqual(state.signature, 'none');
      assert.equal(state.latestSeq, 3);
      assert.equal(state.deltaEntries.length, 3);

      assert.deepEqual(state.summary, {
        active: true,
        title: 'AGY Review Board Swarm',
        activeWave: 'wave-2',
        activeWorkerCount: 2,
        totalWorkerCount: 3,
      });

      assert.deepEqual(state.snapshot.goal, { title: 'Review Board', line: 'Build review board' });
      assert.equal(state.snapshot.title, 'AGY Review Board Swarm');
      assert.deepEqual(state.snapshot.tasks, {
        'api-worker': 'API',
        'ui-worker': 'UI',
        'old-worker': 'Old',
      });
      assert.equal(state.snapshot.threads.length, 2);
      assert.equal(state.snapshot.members.coordinator.role, 'coordinator');
      assert.equal(state.snapshot.members['api-worker'].phase, 'WORKING');
      assert.equal(state.snapshot.members['api-worker'].workspace_mode, 'share');
      assert.equal(state.snapshot.members['api-worker'].workspace, '/tmp/wt-api');
      assert.equal(state.snapshot.members['old-worker'].killed, true);
      assert.deepEqual(state.snapshot.briefs['api-worker'], {
        seq: 1,
        time: 't1',
        text: '@api-worker own api',
      });

      assert.equal(state.provenance.baseSha, 'abc1234');
      assert.equal(state.provenance.landed.length, 2);

      // Verify sinceSeq delta filtering
      const delta = watcher.readSwarmState(convUuid, { sinceSeq: 2 });
      assert.deepEqual(
        delta.deltaEntries.map((e) => e.seq),
        [3],
      );
      assert.equal(delta.latestSeq, 3);

      // Verify zero files written inside .system_generated/swarm/
      assert.deepEqual(listDirRecursive(swarmDir), beforeFiles);
    });

    it('falls back to plan.json goal.title and latest thread when all workers are killed', () => {
      setupSwarm(appDataDir, convUuid, {
        'swarm.json': {
          version: 1,
          backend: 'local',
          swarm_id: 's2',
          created_at: '2026-12-23T17:00:00Z',
        },
        'plan.json': {
          goal: { title: 'Plan Goal Title', line: 'One liner' },
          tasks: { w1: 't1' },
          threads: [
            { id: 'wave-1', title: 'Wave 1', goal: 'g1', tasks: ['w1'] },
            { id: 'wave-2', title: 'Wave 2', goal: 'g2', tasks: ['w2'] },
          ],
        },
        'members.json': {
          members: {
            w1: { role: 'worker', phase: 'KILLED' },
            w2: { role: 'worker', desired_state: 'KILLED' },
          },
        },
        'board.jsonl': '',
      });

      const watcher = createSwarmWatcher({ appDataDir });
      const state = watcher.readSwarmState(convUuid);
      assert.equal(state.snapshot.title, 'Plan Goal Title');
      assert.equal(state.summary.activeWave, 'wave-2');
      assert.equal(state.summary.activeWorkerCount, 0);
      assert.equal(state.summary.totalWorkerCount, 2);
    });

    it('uses stat-keyed cache when unchanged, keeps last-good JSON on torn rewrite, and ignores torn final NDJSON line', () => {
      const { swarmDir } = setupSwarm(appDataDir, convUuid, {
        'swarm.json': {
          version: 1,
          backend: 'local',
          swarm_id: 's3',
          created_at: '2026-12-23T17:00:00Z',
        },
        'plan.json': {
          goal: { title: 'Cache Test', line: 'l' },
          tasks: { w1: 't1' },
          threads: [{ id: 'wave-1', title: 'Wave 1', goal: 'g1', tasks: ['w1'] }],
        },
        'members.json': {
          title: 'Good Title',
          members: { w1: { role: 'worker', phase: 'RUNNING' } },
        },
        'board.jsonl': [
          JSON.stringify({ seq: 1, agent: 'coordinator', time: 't1', text: 'first line' }),
          '{"seq":2,"agent":"coordinator","text":"torn',
        ].join('\n'),
      });

      const watcher = createSwarmWatcher({ appDataDir });
      const first = watcher.readSwarmState(convUuid);
      const second = watcher.readSwarmState(convUuid);

      // Cached object identity preserved when stat unchanged
      assert.equal(first.signature, second.signature);
      assert.equal(first.snapshot, second.snapshot);
      assert.equal(first.summary, second.summary);
      assert.equal(first.provenance, second.provenance);
      // Torn trailing NDJSON line silently skipped
      assert.equal(first.latestSeq, 1);
      assert.equal(first.deltaEntries.length, 1);

      // Simulate concurrent torn/truncated write to members.json
      const membersPath = path.join(swarmDir, 'members.json');
      fs.writeFileSync(membersPath, '{"title": "Truncated', 'utf8');
      // Bump mtime explicitly so statKey definitely differs
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(membersPath, future, future);

      const third = watcher.readSwarmState(convUuid);
      assert.equal(third.snapshot.title, 'Good Title');
      assert.equal(third.summary.activeWorkerCount, 1);

      // Restore valid updated members.json
      fs.writeFileSync(
        membersPath,
        JSON.stringify({
          title: 'Updated Title',
          members: { w1: { role: 'worker', phase: 'WAITING' } },
        }),
        'utf8',
      );
      const later = new Date(Date.now() + 10000);
      fs.utimesSync(membersPath, later, later);

      const fourth = watcher.readSwarmState(convUuid);
      assert.equal(fourth.snapshot.title, 'Updated Title');
      assert.equal(fourth.snapshot.members.w1.phase, 'WAITING');
    });

    it('lists and reads only the 3 allowlisted plan artifacts', () => {
      const convDir = path.join(appDataDir, 'brain', convUuid);
      fs.mkdirSync(convDir, { recursive: true });
      fs.writeFileSync(path.join(convDir, 'implementation_plan.md'), '# Impl Plan\n', 'utf8');
      fs.writeFileSync(path.join(convDir, 'design_spec.md'), '# Design Spec\n', 'utf8');
      fs.writeFileSync(path.join(convDir, 'secret.md'), '# Secret\n', 'utf8');

      const watcher = createSwarmWatcher({ appDataDir });
      assert.deepEqual(watcher.listPlanArtifacts(convUuid), {
        implementationPlan: true,
        designSpec: true,
        walkthrough: false,
      });

      const plan = watcher.readPlanArtifact(convUuid, 'implementation_plan.md');
      assert.equal(plan.name, 'implementation_plan.md');
      assert.equal(plan.content, '# Impl Plan\n');
      assert.equal(typeof plan.mtimeMs, 'number');

      const spec = watcher.readPlanArtifact(convUuid, 'design_spec.md');
      assert.equal(spec.name, 'design_spec.md');
      assert.equal(spec.content, '# Design Spec\n');

      assert.equal(watcher.readPlanArtifact(convUuid, 'walkthrough.md'), null);
      // Reject non-allowlisted filenames and traversal attempts
      assert.equal(watcher.readPlanArtifact(convUuid, 'secret.md'), null);
      assert.equal(watcher.readPlanArtifact(convUuid, '../other/implementation_plan.md'), null);
      assert.equal(
        watcher.readPlanArtifact(convUuid, '.system_generated/swarm/members.json'),
        null,
      );
      assert.equal(watcher.readPlanArtifact('../escape', 'implementation_plan.md'), null);
    });

    it('tails board.jsonl incrementally across multi-byte UTF-8, non-LF EOF, torn line completion, truncation, rewrite, and plan.json wave updates', () => {
      const { swarmDir } = setupSwarm(appDataDir, convUuid, {
        'swarm.json': {
          version: 1,
          backend: 'local',
          swarm_id: 's-tail',
          created_at: '2026-12-23T17:00:00Z',
        },
        'plan.json': {
          goal: { title: 'Tail Test', line: 'l' },
          tasks: { 'api-worker': 'API' },
          threads: [{ id: 'wave-1', title: 'Wave 1', goal: 'g1', tasks: ['api-worker'] }],
        },
        'members.json': {
          title: 'Tail Swarm',
          members: { 'api-worker': { role: 'worker', phase: 'RUNNING' } },
        },
        'board.jsonl':
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            kind: 'brief',
            time: 't1',
            text: '@api-worker start — phase → 🚀',
          }) + '\n',
      });

      const boardPath = path.join(swarmDir, 'board.jsonl');
      const planPath = path.join(swarmDir, 'plan.json');
      const watcher = createSwarmWatcher({ appDataDir });

      const s1 = watcher.readSwarmState(convUuid);
      assert.equal(s1.latestSeq, 1);
      assert.equal(s1.snapshot.briefs['api-worker'].text, '@api-worker start — phase → 🚀');

      // (a) Append valid final JSON line WITHOUT trailing newline (including multi-byte UTF-8).
      const line2 = JSON.stringify({
        seq: 2,
        agent: 'api-worker',
        time: 't2',
        text: 'done — commit → ✅ landed: api-worker=aaaa111',
      });
      fs.appendFileSync(boardPath, line2, 'utf8');
      const s2 = watcher.readSwarmState(convUuid);
      assert.equal(s2.latestSeq, 2);
      assert.equal(s2.deltaEntries.length, 2);
      assert.deepEqual(
        s2.provenance.landed.map((l) => ({ sha: l.sha, task: l.task, wave: l.wave })),
        [{ sha: 'aaaa111', task: 'api-worker', wave: 'wave-1' }],
      );

      // (b) Append newline + genuinely torn trailing line, then complete it on the next append.
      const line3Part1 =
        '\n{"seq":3,"agent":"api-worker","time":"t3","text":"landed: api-worker=bbbb222 — ';
      const line3Part2 = 'complete → 🎉"}\n';
      fs.appendFileSync(boardPath, line3Part1, 'utf8');
      const s3Torn = watcher.readSwarmState(convUuid);
      assert.equal(s3Torn.latestSeq, 2);
      assert.equal(s3Torn.provenance.landed.length, 1);

      fs.appendFileSync(boardPath, line3Part2, 'utf8');
      const s3Done = watcher.readSwarmState(convUuid);
      assert.equal(s3Done.latestSeq, 3);
      assert.deepEqual(
        s3Done.provenance.landed.map((l) => ({ sha: l.sha, task: l.task, wave: l.wave })),
        [
          { sha: 'aaaa111', task: 'api-worker', wave: 'wave-1' },
          { sha: 'bbbb222', task: 'api-worker', wave: 'wave-1' },
        ],
      );

      // (d) Update plan.json wave mapping while board.jsonl is unchanged.
      fs.writeFileSync(
        planPath,
        JSON.stringify({
          goal: { title: 'Tail Test', line: 'l' },
          tasks: { 'api-worker': 'API' },
          threads: [{ id: 'wave-9', title: 'Wave 9', goal: 'g9', tasks: ['api-worker'] }],
        }),
        'utf8',
      );
      const laterPlan = new Date(Date.now() + 5000);
      fs.utimesSync(planPath, laterPlan, laterPlan);
      const sWave = watcher.readSwarmState(convUuid);
      assert.equal(sWave.latestSeq, 3);
      assert.deepEqual(
        sWave.provenance.landed.map((l) => l.wave),
        ['wave-9', 'wave-9'],
      );

      // (c1) Truncate board.jsonl -> full re-read.
      const truncated =
        JSON.stringify({
          seq: 10,
          agent: 'api-worker',
          time: 't10',
          text: 'landed: api-worker=cccc333',
        }) + '\n';
      fs.writeFileSync(boardPath, truncated, 'utf8');
      const laterTrunc = new Date(Date.now() + 10000);
      fs.utimesSync(boardPath, laterTrunc, laterTrunc);
      const sTrunc = watcher.readSwarmState(convUuid);
      assert.equal(sTrunc.latestSeq, 10);
      assert.deepEqual(
        sTrunc.provenance.landed.map((l) => l.sha),
        ['cccc333'],
      );

      // (c2) Same-size in-place rewrite -> full re-read.
      const rewritten =
        JSON.stringify({
          seq: 11,
          agent: 'api-worker',
          time: 't11',
          text: 'landed: api-worker=dddd444',
        }) + '\n';
      assert.equal(Buffer.byteLength(rewritten, 'utf8'), Buffer.byteLength(truncated, 'utf8'));
      fs.writeFileSync(boardPath, rewritten, 'utf8');
      const laterRewrite = new Date(Date.now() + 15000);
      fs.utimesSync(boardPath, laterRewrite, laterRewrite);
      const sRewrite = watcher.readSwarmState(convUuid);
      assert.equal(sRewrite.latestSeq, 11);
      assert.deepEqual(
        sRewrite.provenance.landed.map((l) => l.sha),
        ['dddd444'],
      );
    });

    it('omits deltaEntries when includeEntries is false while preserving summary, provenance, and latestSeq', () => {
      setupSwarm(appDataDir, convUuid, {
        'swarm.json': {
          version: 1,
          backend: 'local',
          swarm_id: 's-no-entries',
          created_at: '2026-12-23T17:00:00Z',
        },
        'plan.json': {
          goal: { title: 'No Entries', line: 'l' },
          tasks: { w1: 't1' },
          threads: [{ id: 'wave-1', title: 'Wave 1', goal: 'g1', tasks: ['w1'] }],
        },
        'members.json': {
          title: 'Lean Swarm',
          members: { w1: { role: 'worker', phase: 'RUNNING' } },
        },
        'board.jsonl':
          JSON.stringify({ seq: 5, agent: 'w1', time: 't5', text: 'landed: w1=1234567' }) + '\n',
      });

      const watcher = createSwarmWatcher({ appDataDir });
      const lean = watcher.readSwarmState(convUuid, { includeEntries: false });
      assert.equal(lean.active, true);
      assert.notEqual(lean.signature, 'none');
      assert.deepEqual(lean.deltaEntries, []);
      assert.equal(lean.latestSeq, 5);
      assert.equal(lean.summary.title, 'Lean Swarm');
      assert.equal(lean.provenance.landed.length, 1);
      assert.equal(lean.provenance.landed[0].sha, '1234567');
    });

    it('caches listPlanArtifacts by brain directory stat and invalidates on file create/delete', () => {
      const convDir = path.join(appDataDir, 'brain', convUuid);
      fs.mkdirSync(convDir, { recursive: true });
      const watcher = createSwarmWatcher({ appDataDir });

      assert.deepEqual(watcher.listPlanArtifacts(convUuid), {
        implementationPlan: false,
        designSpec: false,
        walkthrough: false,
      });

      const planPath = path.join(convDir, 'implementation_plan.md');
      fs.writeFileSync(planPath, '# Plan\n', 'utf8');
      assert.deepEqual(watcher.listPlanArtifacts(convUuid), {
        implementationPlan: true,
        designSpec: false,
        walkthrough: false,
      });

      fs.unlinkSync(planPath);
      assert.deepEqual(watcher.listPlanArtifacts(convUuid), {
        implementationPlan: false,
        designSpec: false,
        walkthrough: false,
      });
    });

    it('stays bounded across 40 distinct conversations and preserves === reference equality on cache hits', () => {
      const watcher = createSwarmWatcher({ appDataDir });
      const ids = [];
      for (let i = 0; i < 40; i += 1) {
        const suffix = String(i).padStart(12, '0');
        const id = `aaaaaaaa-bbbb-cccc-dddd-${suffix}`;
        ids.push(id);
        setupSwarm(appDataDir, id, {
          'swarm.json': {
            version: 1,
            backend: 'local',
            swarm_id: `s-${i}`,
            created_at: '2026-12-23T17:00:00Z',
          },
          'plan.json': { goal: { title: `Swarm ${i}`, line: 'l' }, tasks: {}, threads: [] },
          'members.json': { title: `Swarm ${i}`, members: {} },
          'board.jsonl':
            JSON.stringify({ seq: 1, agent: 'coordinator', time: 't1', text: `msg ${i}` }) + '\n',
        });
        watcher.readSwarmState(id);
        watcher.listPlanArtifacts(id);
      }

      const lastId = ids[ids.length - 1];
      const hit1 = watcher.readSwarmState(lastId);
      const hit2 = watcher.readSwarmState(lastId);
      assert.equal(hit1.snapshot, hit2.snapshot);
      assert.equal(hit1.summary, hit2.summary);
      assert.equal(hit1.provenance, hit2.provenance);
    });
  });
});
