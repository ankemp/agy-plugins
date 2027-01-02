import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAgentApiInvocation,
  createAgentClient,
  DEFAULT_MODEL_TIERS,
  parseAgyModelsOutput,
} from '../sidecars/review/lib/agent.mjs';

describe('agent.mjs', () => {
  describe('buildAgentApiInvocation', () => {
    it('uses ANTIGRAVITY_AGENTAPI_EXE when set', () => {
      const result = buildAgentApiInvocation(['get-conversation-metadata', 'conv-123'], {
        ANTIGRAVITY_AGENTAPI_EXE: '/opt/agy/bin/antigravity',
      });
      assert.deepEqual(result, {
        file: '/opt/agy/bin/antigravity',
        args: ['agentapi', 'get-conversation-metadata', 'conv-123'],
      });
    });

    it('falls back to agentapi binary when ANTIGRAVITY_AGENTAPI_EXE is missing or empty', () => {
      assert.deepEqual(buildAgentApiInvocation(['send-message', 'c1', 'hi'], {}), {
        file: 'agentapi',
        args: ['send-message', 'c1', 'hi'],
      });
      assert.deepEqual(
        buildAgentApiInvocation(['send-message', 'c1', 'hi'], {
          ANTIGRAVITY_AGENTAPI_EXE: '',
        }),
        {
          file: 'agentapi',
          args: ['send-message', 'c1', 'hi'],
        },
      );
    });

    it('copies subArgs so caller array mutation does not affect invocation', () => {
      const subArgs = ['send-message', 'c1', 'hello'];
      const inv = buildAgentApiInvocation(subArgs, {});
      subArgs.push('extra');
      assert.deepEqual(inv.args, ['send-message', 'c1', 'hello']);
    });
  });

  describe('createAgentClient.getProjectId', () => {
    it('resolves and caches camelCase response.conversationMetadata.metadata.projectId per conversationId', async () => {
      const calls = [];
      const client = createAgentClient({
        env: { ANTIGRAVITY_AGENTAPI_EXE: '/bin/agy-exe' },
        execFileImpl: async (file, args, opts) => {
          calls.push({ file, args, opts });
          const convId = args[2];
          return {
            stdout: JSON.stringify({
              response: {
                conversationMetadata: {
                  metadata: {
                    projectId: `proj-${convId}`,
                  },
                },
              },
            }),
            stderr: '',
          };
        },
      });

      assert.equal(await client.getProjectId('conv-a'), 'proj-conv-a');
      assert.equal(await client.getProjectId('conv-a'), 'proj-conv-a');
      assert.equal(await client.getProjectId('conv-b'), 'proj-conv-b');

      assert.equal(calls.length, 2);
      assert.equal(calls[0].file, '/bin/agy-exe');
      assert.deepEqual(calls[0].args, ['agentapi', 'get-conversation-metadata', 'conv-a']);
      assert.equal(calls[0].opts.timeout, 5000);
      assert.deepEqual(calls[1].args, ['agentapi', 'get-conversation-metadata', 'conv-b']);
    });

    it('resolves and caches snake_case response.conversation_metadata.metadata.project_id', async () => {
      let callCount = 0;
      const client = createAgentClient({
        env: {},
        execFileImpl: async () => {
          callCount += 1;
          return {
            stdout: JSON.stringify({
              response: {
                conversation_metadata: {
                  metadata: {
                    project_id: 'proj-snake-42',
                  },
                },
              },
            }),
            stderr: '',
          };
        },
      });

      assert.equal(await client.getProjectId('conv-snake'), 'proj-snake-42');
      assert.equal(await client.getProjectId('conv-snake'), 'proj-snake-42');
      assert.equal(callCount, 1);
    });

    it('falls back to fallbackProjectId when metadata projectId is empty or missing', async () => {
      let callCount = 0;
      const client = createAgentClient({
        fallbackProjectId: 'fallback-proj-99',
        env: {},
        execFileImpl: async () => {
          callCount += 1;
          return {
            stdout: JSON.stringify({
              response: {
                conversationMetadata: {
                  metadata: {},
                },
              },
            }),
            stderr: '',
          };
        },
      });

      assert.equal(await client.getProjectId('conv-empty'), 'fallback-proj-99');
      assert.equal(await client.getProjectId('conv-empty'), 'fallback-proj-99');
      assert.equal(callCount, 1);
    });

    it('returns fallbackProjectId (or null) without poisoning cache when metadata lookup throws', async () => {
      let attempt = 0;
      const client = createAgentClient({
        fallbackProjectId: 'fallback-err',
        env: {},
        execFileImpl: async () => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error('transient failure');
          }
          return {
            stdout: JSON.stringify({
              response: {
                conversationMetadata: {
                  metadata: { projectId: 'recovered-proj' },
                },
              },
            }),
            stderr: '',
          };
        },
      });

      assert.equal(await client.getProjectId('conv-retry'), 'fallback-err');
      assert.equal(await client.getProjectId('conv-retry'), 'recovered-proj');
      assert.equal(attempt, 2);

      const noFallback = createAgentClient({
        env: {},
        execFileImpl: async () => {
          throw new Error('boom');
        },
      });
      assert.equal(await noFallback.getProjectId('conv-null'), null);
    });
  });

  describe('createAgentClient.sendReviewMessage', () => {
    it('invokes send-message via argv array with ANTIGRAVITY_PROJECT_ID in env for quick-fix', async () => {
      const calls = [];
      const client = createAgentClient({
        env: {
          ANTIGRAVITY_AGENTAPI_EXE: '/opt/agy',
          EXISTING_VAR: 'keep-me',
        },
        execFileImpl: async (file, args, opts) => {
          calls.push({ file, args, opts });
          if (args[1] === 'get-conversation-metadata') {
            return {
              stdout: JSON.stringify({
                response: {
                  conversationMetadata: {
                    metadata: { projectId: 'proj-xyz' },
                  },
                },
              }),
              stderr: '',
            };
          }
          return { stdout: '{}', stderr: '' };
        },
      });

      const res = await client.sendReviewMessage('conv-send-1', {
        mode: 'quick-fix',
        roundId: 'round-3',
        roundMdPath: '/data/reviews/abc/main/round-3.md',
        commentCount: 4,
        repoRoot: '/repo/my-app',
        branch: 'feat/login',
      });

      assert.deepEqual(res, { ok: true, projectId: 'proj-xyz' });
      assert.equal(calls.length, 2);

      const sendCall = calls[1];
      assert.equal(sendCall.file, '/opt/agy');
      assert.equal(sendCall.args[0], 'agentapi');
      assert.equal(sendCall.args[1], 'send-message');
      assert.equal(sendCall.args[2], 'conv-send-1');
      assert.equal(sendCall.args.length, 4);

      const prompt = sendCall.args[3];
      assert.match(prompt, /\/data\/reviews\/abc\/main\/round-3\.md/);
      assert.match(prompt, /4/);
      assert.match(prompt, /\/repo\/my-app/);
      assert.match(prompt, /feat\/login/);
      assert.match(prompt, /commit/i);
      assert.match(
        prompt,
        /After applying and verifying each fix, call Review Board MCP reply_to_comment with a brief fix note and resolve_comment for each addressed \[id: \.\.\.\] from the feedback file\./,
      );

      assert.equal(sendCall.opts.env.ANTIGRAVITY_PROJECT_ID, 'proj-xyz');
      assert.equal(sendCall.opts.env.EXISTING_VAR, 'keep-me');
      assert.equal(sendCall.opts.shell, undefined);
    });

    it('builds a /plan prompt for plan mode and omits ANTIGRAVITY_PROJECT_ID when unresolved', async () => {
      const calls = [];
      const client = createAgentClient({
        env: { PATH: '/usr/bin' },
        execFileImpl: async (file, args, opts) => {
          calls.push({ file, args, opts });
          if (args[0] === 'get-conversation-metadata') {
            return { stdout: JSON.stringify({ response: {} }), stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });

      const res = await client.sendReviewMessage('conv-plan', {
        mode: 'plan',
        roundId: 'round-2',
        roundMdPath: '/data/reviews/abc/main/round-2.md',
        commentCount: 2,
        repoRoot: '/repo/my-app',
        branch: 'main',
      });

      assert.deepEqual(res, { ok: true, projectId: null });
      const sendCall = calls[1];
      assert.equal(sendCall.file, 'agentapi');
      assert.equal(sendCall.args[0], 'send-message');
      assert.equal(sendCall.args[1], 'conv-plan');
      assert.match(sendCall.args[2], /\/plan/);
      assert.match(sendCall.args[2], /\/data\/reviews\/abc\/main\/round-2\.md/);
      assert.equal('ANTIGRAVITY_PROJECT_ID' in sendCall.opts.env, false);
    });

    it('propagates send-message errors so callers can roll back open rounds', async () => {
      const client = createAgentClient({
        env: {},
        execFileImpl: async (_file, args) => {
          if (args[0] === 'get-conversation-metadata') {
            return { stdout: JSON.stringify({ response: {} }), stderr: '' };
          }
          throw new Error('send-message failed');
        },
      });

      await assert.rejects(
        () =>
          client.sendReviewMessage('conv-fail', {
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/tmp/round-1.md',
            commentCount: 1,
            repoRoot: '/tmp/repo',
            branch: 'main',
          }),
        /send-message failed/,
      );
    });

    it('throws parsed.error when send-message exits 0 with JSON error payload', async () => {
      const client = createAgentClient({
        env: {},
        execFileImpl: async (_file, args) => {
          if (args[0] === 'get-conversation-metadata') {
            return { stdout: JSON.stringify({ response: {} }), stderr: '' };
          }
          return { stdout: JSON.stringify({ error: 'conversation busy' }), stderr: '' };
        },
      });

      await assert.rejects(
        () =>
          client.sendReviewMessage('conv-busy', {
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/tmp/round-1.md',
            commentCount: 1,
            repoRoot: '/tmp/repo',
            branch: 'main',
          }),
        /conversation busy/,
      );
    });

    it('surfaces parsed.error from err.stdout on non-zero exit without echoing the full prompt', async () => {
      const client = createAgentClient({
        env: {},
        execFileImpl: async (_file, args) => {
          if (args[0] === 'get-conversation-metadata') {
            return { stdout: JSON.stringify({ response: {} }), stderr: '' };
          }
          const err = new Error(
            'Command failed: agentapi send-message conv-err Read the review feedback SECRET_PROMPT_TEXT',
          );
          err.stdout = JSON.stringify({ error: 'rate limit exceeded' });
          throw err;
        },
      });

      await assert.rejects(
        () =>
          client.sendReviewMessage('conv-err', {
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/tmp/round-1.md',
            commentCount: 1,
            repoRoot: '/tmp/repo',
            branch: 'main',
          }),
        (err) => {
          assert.equal(err.message, 'rate limit exceeded');
          assert.doesNotMatch(err.message, /SECRET_PROMPT_TEXT/);
          return true;
        },
      );
    });

    it('passes --as-user and --model=<id> when model override is provided', async () => {
      const calls = [];
      const client = createAgentClient({
        env: {},
        execFileImpl: async (file, args, opts) => {
          calls.push({ file, args, opts });
          if (args[0] === 'get-conversation-metadata') {
            return { stdout: JSON.stringify({ response: {} }), stderr: '' };
          }
          return { stdout: '{}', stderr: '' };
        },
      });

      const res = await client.sendReviewMessage('conv-model', {
        mode: 'quick-fix',
        roundId: 'round-4',
        roundMdPath: '/data/round-4.md',
        commentCount: 3,
        repoRoot: '/repo',
        branch: 'main',
        model: 'gemini-4-neon-high',
      });

      assert.deepEqual(res, { ok: true, projectId: null });
      const sendCall = calls[1];
      assert.equal(sendCall.args[0], 'send-message');
      assert.equal(sendCall.args[1], '--as-user');
      assert.equal(sendCall.args[2], '--model=gemini-4-neon-high');
      assert.equal(sendCall.args[3], 'conv-model');
      assert.equal(sendCall.args.length, 5);
    });

    it('preserves exact arg vector without --as-user/--model when model is null', async () => {
      const calls = [];
      const client = createAgentClient({
        env: {},
        execFileImpl: async (file, args, opts) => {
          calls.push({ file, args, opts });
          if (args[0] === 'get-conversation-metadata') {
            return { stdout: JSON.stringify({ response: {} }), stderr: '' };
          }
          return { stdout: '{}', stderr: '' };
        },
      });

      await client.sendReviewMessage('conv-no-model', {
        mode: 'plan',
        roundId: 'round-5',
        roundMdPath: '/data/round-5.md',
        commentCount: 1,
        repoRoot: '/repo',
        branch: 'main',
        model: null,
      });

      const sendCall = calls[1];
      assert.equal(sendCall.args[0], 'send-message');
      assert.equal(sendCall.args[1], 'conv-no-model');
      assert.equal(sendCall.args.length, 3);
    });

    it('rejects invalid model ID with INVALID_PREFERENCE before spawning subprocess', async () => {
      let called = false;
      const client = createAgentClient({
        env: {},
        execFileImpl: async () => {
          called = true;
          return { stdout: '{}', stderr: '' };
        },
      });

      await assert.rejects(
        () =>
          client.sendReviewMessage('conv-bad-model', {
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/tmp/round-1.md',
            commentCount: 1,
            repoRoot: '/tmp/repo',
            branch: 'main',
            model: '--bad',
          }),
        (err) => err.code === 'INVALID_PREFERENCE',
      );
      assert.equal(called, false);
    });

    it('falls back to send-message failed when command throws an empty error message', async () => {
      const client = createAgentClient({
        env: {},
        execFileImpl: async (_file, args) => {
          if (args[0] === 'get-conversation-metadata') {
            return { stdout: JSON.stringify({ response: {} }), stderr: '' };
          }
          throw new Error('');
        },
      });

      await assert.rejects(
        () =>
          client.sendReviewMessage('conv-empty-err', {
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/tmp/round-1.md',
            commentCount: 1,
            repoRoot: '/tmp/repo',
            branch: 'main',
          }),
        (err) => err.message === 'send-message failed',
      );
    });
  });

  describe('parseAgyModelsOutput', () => {
    it('parses tab-delimited and multi-space rows, ignores blanks/status lines, drops invalid IDs, and deduplicates', () => {
      const stdout = [
        '',
        'Loading models...',
        'gemini-4-neon-high\tGemini Neon (High)',
        'claude-opus-5-5-high   Claude Opus 5.5 (High)',
        'gemini-4-neon-high\tDuplicate Entry',
        '--invalid-flag\tShould Be Dropped',
        '   ',
        '⠋ Fetching',
        'provider/model:v1\tProvider Model v1',
      ].join('\n');

      assert.deepEqual(parseAgyModelsOutput(stdout), [
        { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
        { id: 'provider/model:v1', label: 'Provider Model v1' },
      ]);
    });
  });

  describe('createAgentClient.listModels', () => {
    it('invokes agy models with timeout and no shell, caches within TTL, deduplicates in-flight, and bypasses cache on refresh', async () => {
      let callCount = 0;
      const calls = [];
      let resolveFirst;
      const firstPromise = new Promise((resolve) => {
        resolveFirst = resolve;
      });

      const client = createAgentClient({
        env: { ANTIGRAVITY_AGY_EXE: '/opt/bin/agy', KEEP_VAR: '1' },
        modelsCacheTtlMs: 60_000,
        execFileImpl: async (file, args, opts) => {
          callCount += 1;
          calls.push({ file, args, opts });
          if (callCount === 1) {
            return firstPromise;
          }
          return {
            stdout: 'gemini-4-neon-high\tGemini Neon (High)\n',
            stderr: '',
          };
        },
      });

      const p1 = client.listModels();
      const p2 = client.listModels();
      assert.equal(callCount, 1);

      resolveFirst({
        stdout: 'claude-opus-5-5-high\tClaude Opus 5.5 (High)\n',
        stderr: '',
      });
      const [r1, r2] = await Promise.all([p1, p2]);

      assert.equal(r1.source, 'cli');
      assert.equal(r1.error, null);
      assert.equal(typeof r1.cachedAt, 'string');
      assert.deepEqual(r1.models, [
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      ]);
      assert.deepEqual(r1.tiers, DEFAULT_MODEL_TIERS);
      assert.deepEqual(r2, r1);

      const cached = await client.listModels();
      assert.equal(callCount, 1);
      assert.deepEqual(cached, r1);

      const refreshed = await client.listModels({ refresh: true });
      assert.equal(callCount, 2);
      assert.equal(refreshed.source, 'cli');
      assert.deepEqual(refreshed.models, [
        { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      ]);

      assert.equal(calls[0].file, '/opt/bin/agy');
      assert.deepEqual(calls[0].args, ['models']);
      assert.equal(calls[0].opts.timeout, 5000);
      assert.equal(calls[0].opts.shell, undefined);
      assert.equal(calls[0].opts.env.KEEP_VAR, '1');
    });

    it('defaults executable to agy and falls back gracefully on ENOENT or non-zero exit', async () => {
      const seenFiles = [];
      const client = createAgentClient({
        env: {},
        execFileImpl: async (file) => {
          seenFiles.push(file);
          const err = new Error('spawn agy ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
      });

      const res = await client.listModels();
      assert.deepEqual(seenFiles, ['agy']);
      assert.equal(res.source, 'fallback');
      assert.deepEqual(res.models, []);
      assert.deepEqual(res.tiers, DEFAULT_MODEL_TIERS);
      assert.equal(res.cachedAt, null);
      assert.match(res.error, /ENOENT/);
    });

    it('prevents out-of-order stale flights from overwriting newer refresh cache and coalesces concurrent refreshes', async () => {
      let callCount = 0;
      const resolvers = [];
      const client = createAgentClient({
        env: {},
        modelsCacheTtlMs: 60_000,
        execFileImpl: async () => {
          callCount += 1;
          return new Promise((resolve) => {
            resolvers.push(resolve);
          });
        },
      });

      const slowInitial = client.listModels({ refresh: false });
      const refreshA = client.listModels({ refresh: true });
      const refreshB = client.listModels({ refresh: true });
      assert.equal(callCount, 2, 'concurrent refresh calls must coalesce into one flight');

      // Newer refresh resolves first.
      resolvers[1]({ stdout: 'model-new\tNew Model\n', stderr: '' });
      const [resA, resB] = await Promise.all([refreshA, refreshB]);
      assert.deepEqual(resA.models, [{ id: 'model-new', label: 'New Model' }]);
      assert.deepEqual(resB, resA);

      // Earlier slow flight resolves later and must not overwrite cache.
      resolvers[0]({ stdout: 'model-stale\tStale Model\n', stderr: '' });
      await slowInitial;

      const cached = await client.listModels({ refresh: false });
      assert.equal(callCount, 2);
      assert.deepEqual(cached.models, [{ id: 'model-new', label: 'New Model' }]);
    });

    it('treats exit-0 empty stdout as uncached fallback', async () => {
      let callCount = 0;
      const client = createAgentClient({
        env: {},
        modelsCacheTtlMs: 60_000,
        execFileImpl: async () => {
          callCount += 1;
          return { stdout: '', stderr: '' };
        },
      });

      const first = await client.listModels();
      assert.equal(first.source, 'fallback');
      assert.deepEqual(first.models, []);
      assert.deepEqual(first.tiers, DEFAULT_MODEL_TIERS);
      assert.equal(first.cachedAt, null);
      assert.ok(typeof first.error === 'string' && first.error.length > 0);

      await client.listModels();
      assert.equal(callCount, 2, 'empty exit-0 fallback must not be cached');
    });
  });

  describe('createAgentClient.startReviewConversation', () => {
    it('resolves projectId from sourceConversationId, omits --model when unset, and extracts conversationId', async () => {
      const calls = [];
      const client = createAgentClient({
        env: { ANTIGRAVITY_AGENTAPI_EXE: '/opt/agy' },
        execFileImpl: async (file, args, opts) => {
          calls.push({ file, args, opts });
          if (args[1] === 'get-conversation-metadata') {
            return {
              stdout: JSON.stringify({
                response: {
                  conversationMetadata: {
                    metadata: { projectId: 'proj-src' },
                  },
                },
              }),
              stderr: '',
            };
          }
          return {
            stdout: JSON.stringify({ response: { conversationId: 'conv-new-1' } }),
            stderr: '',
          };
        },
      });

      const res = await client.startReviewConversation({
        mode: 'quick-fix',
        roundId: 'round-7',
        roundMdPath: '/data/round-7.md',
        commentCount: 2,
        repoRoot: '/repo',
        branch:
          'feat/nav\nwith-newline-and-a-very-long-branch-name-that-exceeds-eighty-characters-easily-yes',
        sourceConversationId: 'conv-origin',
      });

      assert.deepEqual(res, { ok: true, projectId: 'proj-src', conversationId: 'conv-new-1' });
      assert.equal(calls.length, 2);
      const startCall = calls[1];
      assert.equal(startCall.args[0], 'agentapi');
      assert.equal(startCall.args[1], 'new-conversation');
      assert.match(startCall.args[2], /^--title=Review round-7: feat\/nav with-newline/);
      assert.equal(startCall.args[2].length <= '--title='.length + 80, true);
      assert.equal(startCall.args[2].includes('\n'), false);
      assert.match(startCall.args[3], /\/data\/round-7\.md/);
      assert.equal(startCall.opts.env.ANTIGRAVITY_PROJECT_ID, 'proj-src');
    });

    it('uses fallbackProjectId when sourceConversationId is null and passes --model=<id>', async () => {
      const calls = [];
      const client = createAgentClient({
        fallbackProjectId: 'proj-fallback',
        env: {},
        execFileImpl: async (file, args, opts) => {
          calls.push({ file, args, opts });
          return {
            stdout: JSON.stringify({ conversation: { id: 'conv-from-nested' } }),
            stderr: '',
          };
        },
      });

      const res = await client.startReviewConversation({
        mode: 'plan',
        roundId: 'round-8',
        roundMdPath: '/data/round-8.md',
        commentCount: 1,
        repoRoot: '/repo',
        branch: 'main',
        model: 'pro',
        sourceConversationId: null,
      });

      assert.deepEqual(res, {
        ok: true,
        projectId: 'proj-fallback',
        conversationId: 'conv-from-nested',
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].args[0], 'new-conversation');
      assert.equal(calls[0].args[1], '--model=pro');
      assert.equal(calls[0].args[2], '--title=Review round-8: main');
      assert.equal(calls[0].opts.env.ANTIGRAVITY_PROJECT_ID, 'proj-fallback');
    });

    it('extracts conversationId from alternate JSON shapes and returns null when absent or stdout is empty', async () => {
      const cases = [
        {
          stdout: JSON.stringify({ response: { conversation_id: 'c-resp-snake' } }),
          expected: 'c-resp-snake',
        },
        { stdout: JSON.stringify({ conversationId: 'c-top-camel' }), expected: 'c-top-camel' },
        { stdout: JSON.stringify({ conversation_id: 'c-top-snake' }), expected: 'c-top-snake' },
        {
          stdout: JSON.stringify({ conversation: { id: 'c-nested-id' } }),
          expected: 'c-nested-id',
        },
        { stdout: JSON.stringify({ ok: true }), expected: null },
        { stdout: '', expected: null },
      ];

      for (const tc of cases) {
        const client = createAgentClient({
          env: {},
          execFileImpl: async () => ({ stdout: tc.stdout, stderr: '' }),
        });
        const res = await client.startReviewConversation({
          mode: 'quick-fix',
          roundId: 'round-1',
          roundMdPath: '/data/round-1.md',
          commentCount: 1,
          repoRoot: '/repo',
          branch: 'main',
        });
        assert.equal(res.conversationId, tc.expected);
      }
    });

    it('throws sanitized error on stdout { error } or command failure', async () => {
      const errJsonClient = createAgentClient({
        env: {},
        execFileImpl: async () => ({
          stdout: JSON.stringify({ error: 'quota reached' }),
          stderr: '',
        }),
      });
      await assert.rejects(
        () =>
          errJsonClient.startReviewConversation({
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/data/round-1.md',
            commentCount: 1,
            repoRoot: '/repo',
            branch: 'main',
          }),
        /quota reached/,
      );

      const failClient = createAgentClient({
        env: {},
        execFileImpl: async (_file, args) => {
          const prompt = args[args.length - 1];
          throw new Error(`Command failed: agentapi new-conversation ${prompt}`);
        },
      });
      await assert.rejects(
        () =>
          failClient.startReviewConversation({
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/data/round-1.md',
            commentCount: 1,
            repoRoot: '/repo',
            branch: 'main',
          }),
        (err) => {
          assert.match(err.message, /<prompt>/);
          assert.doesNotMatch(err.message, /\/data\/round-1\.md/);
          return true;
        },
      );
    });

    it('rejects invalid mode before resolving projectId or spawning subprocess', async () => {
      let called = false;
      const client = createAgentClient({
        env: {},
        execFileImpl: async () => {
          called = true;
          return { stdout: '{}', stderr: '' };
        },
      });

      await assert.rejects(
        () =>
          client.startReviewConversation({
            mode: 'invalid-mode',
            roundId: 'round-1',
            roundMdPath: '/data/round-1.md',
            commentCount: 1,
            repoRoot: '/repo',
            branch: 'main',
            sourceConversationId: 'conv-origin',
          }),
        /Unsupported review message mode: invalid-mode/,
      );
      assert.equal(called, false);
    });

    it('rejects invalid model ID with INVALID_PREFERENCE before spawning subprocess', async () => {
      let called = false;
      const client = createAgentClient({
        env: {},
        execFileImpl: async () => {
          called = true;
          return { stdout: '{}', stderr: '' };
        },
      });

      await assert.rejects(
        () =>
          client.startReviewConversation({
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/data/round-1.md',
            commentCount: 1,
            repoRoot: '/repo',
            branch: 'main',
            model: '--bad',
            sourceConversationId: 'conv-origin',
          }),
        (err) => err.code === 'INVALID_PREFERENCE',
      );
      assert.equal(called, false);
    });

    it('falls back to new-conversation failed when command throws an empty error message', async () => {
      const client = createAgentClient({
        env: {},
        execFileImpl: async () => {
          throw new Error('');
        },
      });

      await assert.rejects(
        () =>
          client.startReviewConversation({
            mode: 'quick-fix',
            roundId: 'round-1',
            roundMdPath: '/data/round-1.md',
            commentCount: 1,
            repoRoot: '/repo',
            branch: 'main',
          }),
        (err) => err.message === 'new-conversation failed',
      );
    });
  });
});
