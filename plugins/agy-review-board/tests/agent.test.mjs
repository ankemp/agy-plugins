import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildAgentApiInvocation, createAgentClient } from '../sidecars/review/lib/agent.mjs';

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
  });
});
