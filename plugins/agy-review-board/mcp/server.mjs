import path from 'node:path';
import { workspaceUriToPath } from '@agy/plugin-utils';
import { isDirectExecution } from '@agy/sidecar-server';

import manifest from '../plugin.json' with { type: 'json' };
import { extractAnchorsForFindings } from '../sidecars/review/lib/anchor-extract.mjs';
import { createPathGuard, resolveDataDir } from '../sidecars/review/lib/env.mjs';
import {
  detectGitRoots,
  getBranchDiffSummary,
  resolveBaseRef,
} from '../sidecars/review/lib/git.mjs';
import { createStateStore } from '../sidecars/review/lib/state.mjs';
import { VALID_SEVERITIES, isTopLevelComment } from '../sidecars/review/shared/comment-rules.mjs';
import { compareStrings } from '../sidecars/review/shared/round-markdown.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'agy-review-board',
  version: manifest.version,
};

const TRIAGE_FILTERS = Object.freeze(['proposed', 'approved', 'dismissed', 'human']);
const SIDES = Object.freeze(['additions', 'deletions']);

const REPO_PATH_PROP = Object.freeze({
  type: 'string',
  description: 'Absolute git repository path or file:// URI.',
});

const BRANCH_PROP = Object.freeze({
  type: 'string',
  description: 'Optional branch name; defaults to the repository HEAD branch.',
});

const COMMENT_ID_PROP = Object.freeze({
  type: 'string',
  description: 'Top-level Review Board comment ID (e.g., c-...).',
});

export const TOOLS = [
  {
    name: 'import_findings',
    description:
      'Batch-import AI review findings into AGY Review Board as top-level proposed comments for human triage. Quotes, 2-line anchors, and dedup fingerprints are extracted server-side.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: REPO_PATH_PROP,
        branch: BRANCH_PROP,
        source: {
          type: 'string',
          description:
            'Originating review source label (e.g., "software-review", "code-review", "blast-radius").',
        },
        findings: {
          type: 'array',
          minItems: 1,
          description: 'Verified findings to import as proposed comments.',
          items: {
            type: 'object',
            properties: {
              filePath: {
                type: 'string',
                description: 'Repository-relative POSIX path (empty string for general review).',
              },
              lineNumber: {
                type: 'integer',
                description: '1-based start line number (0 or omitted for file-level comment).',
              },
              endLineNumber: {
                type: 'integer',
                description: 'Optional 1-based inclusive end line number.',
              },
              side: {
                type: 'string',
                enum: SIDES,
                default: 'additions',
                description: 'Diff side; normalized to "additions" for outside-diff files.',
              },
              severity: {
                type: 'string',
                enum: VALID_SEVERITIES,
                description: 'Optional finding severity.',
              },
              category: {
                type: 'string',
                description: 'Optional axis or category label (e.g., "Standards", "Nearby Bug").',
              },
              body: {
                type: 'string',
                description: 'Finding body text.',
              },
            },
            required: ['filePath', 'body'],
          },
        },
        replaceProposedForSource: {
          type: 'boolean',
          default: false,
          description:
            'Remove existing unsent proposed findings from the same source before importing (preserves approved, dismissed, human comments, and other sources).',
        },
        forceReopenDismissed: {
          type: 'boolean',
          default: false,
          description:
            'Reopen matching dismissed unsent findings in place back to proposed when true (false by default).',
        },
      },
      required: ['repoPath', 'source', 'findings'],
    },
  },
  {
    name: 'list_comments',
    description:
      'List Review Board comments for a repository branch (lock-free read). Filters apply to top-level comments first, with linked replies attached when includeReplies is true.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: REPO_PATH_PROP,
        branch: BRANCH_PROP,
        triageStatus: {
          type: 'string',
          enum: TRIAGE_FILTERS,
          description:
            'Optional top-level filter: "proposed", "approved", "dismissed", or "human".',
        },
        resolved: {
          type: 'boolean',
          description: 'Optional filter by top-level resolved state.',
        },
        source: {
          type: 'string',
          description: 'Optional filter by top-level comment source label.',
        },
        roundId: {
          type: 'string',
          description: 'Optional filter by assigned review round ID (e.g., "round-1").',
        },
        filePath: {
          type: 'string',
          description: 'Optional filter by exact repository-relative file path.',
        },
        includeReplies: {
          type: 'boolean',
          default: true,
          description: 'Attach sorted child replies to each returned top-level comment.',
        },
      },
      required: ['repoPath'],
    },
  },
  {
    name: 'reply_to_comment',
    description:
      'Append an agent-authored reply linked to an existing top-level human comment or approved finding. Rejects proposed, dismissed, and child reply targets.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: REPO_PATH_PROP,
        branch: BRANCH_PROP,
        commentId: COMMENT_ID_PROP,
        body: {
          type: 'string',
          description: 'Reply message body.',
        },
      },
      required: ['repoPath', 'commentId', 'body'],
    },
  },
  {
    name: 'resolve_comment',
    description:
      'Mark an existing top-level human comment or approved finding as resolved by the agent, optionally appending a resolution note reply. Rejects proposed, dismissed, and child reply targets.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: REPO_PATH_PROP,
        branch: BRANCH_PROP,
        commentId: COMMENT_ID_PROP,
        resolutionNote: {
          type: 'string',
          description: 'Optional brief fix/verification note appended as a linked agent reply.',
        },
      },
      required: ['repoPath', 'commentId'],
    },
  },
];

function makeCodedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function makeToolResult(payload, isError = false) {
  const result = {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
  if (isError) {
    result.isError = true;
  }
  return result;
}

function makeJsonRpcError(id, code, message) {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  };
}

function validateNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw makeCodedError('EINVAL', `${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function validateFindingInputs(findings) {
  if (!Array.isArray(findings) || findings.length === 0) {
    throw makeCodedError('EINVAL', 'findings must be a non-empty array');
  }
  for (let i = 0; i < findings.length; i += 1) {
    const item = findings[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw makeCodedError('EINVAL', `findings[${i}] must be an object`);
    }
    if (typeof item.filePath !== 'string') {
      throw makeCodedError('EINVAL', `findings[${i}].filePath must be a string`);
    }
    if (typeof item.body !== 'string' || item.body.trim().length === 0) {
      throw makeCodedError('EINVAL', `findings[${i}].body must be a non-empty string`);
    }
    if (item.lineNumber !== undefined && !Number.isInteger(item.lineNumber)) {
      throw makeCodedError('EINVAL', `findings[${i}].lineNumber must be an integer`);
    }
    if (item.endLineNumber !== undefined && !Number.isInteger(item.endLineNumber)) {
      throw makeCodedError('EINVAL', `findings[${i}].endLineNumber must be an integer`);
    }
    if (item.side !== undefined && !SIDES.includes(item.side)) {
      throw makeCodedError('EINVAL', `findings[${i}].side must be "additions" or "deletions"`);
    }
    if (item.severity !== undefined && !VALID_SEVERITIES.includes(item.severity)) {
      throw makeCodedError(
        'EINVAL',
        `findings[${i}].severity must be one of: ${VALID_SEVERITIES.join(', ')}`,
      );
    }
    if (item.category !== undefined && typeof item.category !== 'string') {
      throw makeCodedError('EINVAL', `findings[${i}].category must be a string`);
    }
  }
}

async function resolveRepoAndBranch(rawRepoPath, requestedBranch) {
  const trimmed = validateNonEmptyString(rawRepoPath, 'repoPath');
  let fsPath;
  try {
    fsPath = workspaceUriToPath(trimmed);
  } catch (err) {
    throw makeCodedError('EINVAL', err?.message || `Invalid repoPath: ${trimmed}`);
  }
  if (!fsPath || !path.isAbsolute(fsPath)) {
    throw makeCodedError('EINVAL', `repoPath must be an absolute path or file:// URI: ${trimmed}`);
  }
  const detected = await detectGitRoots([fsPath]);
  if (detected.length === 0) {
    throw makeCodedError('EINVAL', `Not a git repository: ${fsPath}`);
  }
  const detectedEntry = detected[0];
  const branch =
    typeof requestedBranch === 'string' && requestedBranch.trim().length > 0
      ? requestedBranch.trim()
      : detectedEntry?.branch || 'HEAD';
  return {
    repoRoot: detectedEntry.repoRoot,
    branch,
    headSha: detectedEntry?.headSha ?? null,
  };
}

/**
 * Create an AGY Review Board MCP server instance handling JSON-RPC 2.0 messages.
 *
 * Operates exclusively with `{ ingest: false }` lock-free reads and locked async
 * `branch-state.json` mutations so `open-rounds.json` and `round-N-result.json`
 * remain strictly sidecar-owned.
 */
export function createMcpServer({ dataDir, store } = {}) {
  const resolvedDataDir = resolveDataDir(process.env, { dataDir });
  const resolvedStore = store || createStateStore(resolvedDataDir);

  const toolHandlers = {
    async import_findings(args) {
      const source = validateNonEmptyString(args.source, 'source');
      validateFindingInputs(args.findings);

      const replaceProposedForSource =
        args.replaceProposedForSource === undefined ? false : args.replaceProposedForSource;
      const forceReopenDismissed =
        args.forceReopenDismissed === undefined ? false : args.forceReopenDismissed;
      if (typeof replaceProposedForSource !== 'boolean') {
        throw makeCodedError('EINVAL', 'replaceProposedForSource must be a boolean');
      }
      if (typeof forceReopenDismissed !== 'boolean') {
        throw makeCodedError('EINVAL', 'forceReopenDismissed must be a boolean');
      }

      const { repoRoot, branch, headSha } = await resolveRepoAndBranch(args.repoPath, args.branch);

      // Extract git diff summary and file/patch anchors strictly outside `.branch-state.lock`.
      const branchState = resolvedStore.loadBranchState(repoRoot, branch);
      const baseInfo = await resolveBaseRef(repoRoot, {
        overrideBaseRef: branchState.baseRefOverride ?? undefined,
        recordedBaseSha: branchState.recordedBaseSha ?? undefined,
        includeAvailableRefs: false,
        headSha,
        branch,
      });
      const diffSummary = await getBranchDiffSummary(repoRoot, baseInfo.baseSha, 'HEAD', {
        includeUncommitted: true,
        includeNumstat: false,
        skipContentHash: true,
        headSha,
      });
      const diffFilesByPath = new Map(
        diffSummary.files.map((file) => [
          file.path,
          { status: file.status, ...(file.oldPath ? { oldPath: file.oldPath } : {}) },
        ]),
      );

      const sanitizedFindings = args.findings.map((finding) => {
        const clean = {
          filePath: finding.filePath,
          body: finding.body,
        };
        if (finding.lineNumber !== undefined) clean.lineNumber = finding.lineNumber;
        if (finding.endLineNumber !== undefined) clean.endLineNumber = finding.endLineNumber;
        if (finding.side !== undefined) clean.side = finding.side;
        if (finding.severity !== undefined) clean.severity = finding.severity;
        if (finding.category !== undefined) clean.category = finding.category;
        return clean;
      });

      const extracted = await extractAnchorsForFindings({
        repoRoot,
        branch,
        baseSha: baseInfo.baseSha,
        diffFilesByPath,
        source,
        findings: sanitizedFindings,
        pathGuard: createPathGuard({ workspaceRoots: [repoRoot] }),
      });

      const preparedFindings = extracted.map((item) => item.finding);
      const warnings = extracted.flatMap((item, idx) =>
        item.warnings.map((w) => `findings[${idx}] (${item.finding.filePath || 'general'}): ${w}`),
      );

      const result = await resolvedStore.importFindings(repoRoot, branch, {
        source,
        findings: preparedFindings,
        replaceProposedForSource,
        forceReopenDismissed,
      });

      return {
        repoRoot,
        branch,
        source,
        imported: result.imported,
        skippedDuplicate: result.skippedDuplicate,
        skippedDismissed: result.skippedDismissed,
        replaced: result.replaced,
        commentIds: result.commentIds,
        warnings,
      };
    },

    async list_comments(args) {
      if (args.triageStatus !== undefined && !TRIAGE_FILTERS.includes(args.triageStatus)) {
        throw makeCodedError('EINVAL', `triageStatus must be one of: ${TRIAGE_FILTERS.join(', ')}`);
      }
      if (args.resolved !== undefined && typeof args.resolved !== 'boolean') {
        throw makeCodedError('EINVAL', 'resolved must be a boolean');
      }
      const includeReplies = args.includeReplies === undefined ? true : args.includeReplies;
      if (typeof includeReplies !== 'boolean') {
        throw makeCodedError('EINVAL', 'includeReplies must be a boolean');
      }
      const sourceFilter =
        typeof args.source === 'string' && args.source.trim().length > 0
          ? args.source.trim()
          : null;
      const roundIdFilter =
        typeof args.roundId === 'string' && args.roundId.trim().length > 0
          ? args.roundId.trim()
          : null;
      const filePathFilter = typeof args.filePath === 'string' ? args.filePath : null;

      const { repoRoot, branch } = await resolveRepoAndBranch(args.repoPath, args.branch);
      const state = resolvedStore.loadBranchState(repoRoot, branch);

      const repliesByParentId = new Map();
      if (includeReplies) {
        for (const comment of state.comments) {
          if (isTopLevelComment(comment)) continue;
          let list = repliesByParentId.get(comment.parentId);
          if (!list) {
            list = [];
            repliesByParentId.set(comment.parentId, list);
          }
          list.push(comment);
        }
        for (const list of repliesByParentId.values()) {
          list.sort(
            (a, b) =>
              compareStrings(a.createdAt ?? '', b.createdAt ?? '') ||
              compareStrings(a.id ?? '', b.id ?? ''),
          );
        }
      }

      const matched = state.comments.filter((comment) => {
        if (!isTopLevelComment(comment)) return false;
        if (args.triageStatus === 'human') {
          if ((comment.author ?? 'human') !== 'human' || comment.triageStatus) return false;
        } else if (args.triageStatus !== undefined) {
          if (comment.triageStatus !== args.triageStatus) return false;
        }
        if (args.resolved !== undefined && Boolean(comment.resolved) !== args.resolved) {
          return false;
        }
        if (sourceFilter !== null && comment.source !== sourceFilter) return false;
        if (roundIdFilter !== null && comment.roundId !== roundIdFilter) return false;
        if (filePathFilter !== null && comment.filePath !== filePathFilter) return false;
        return true;
      });

      const comments = matched.map((comment) => {
        if (!includeReplies) {
          const copy = { ...comment };
          delete copy.replies;
          return copy;
        }
        return {
          ...comment,
          replies: repliesByParentId.get(comment.id) ?? [],
        };
      });

      return {
        repoRoot,
        branch,
        total: comments.length,
        comments,
      };
    },

    async reply_to_comment(args) {
      const commentId = validateNonEmptyString(args.commentId, 'commentId');
      const body = validateNonEmptyString(args.body, 'body');
      const { repoRoot, branch } = await resolveRepoAndBranch(args.repoPath, args.branch);
      const reply = await resolvedStore.replyToComment(repoRoot, branch, commentId, {
        body,
        author: 'agent',
      });
      return {
        repoRoot,
        branch,
        reply,
      };
    },

    async resolve_comment(args) {
      const commentId = validateNonEmptyString(args.commentId, 'commentId');
      if (args.resolutionNote !== undefined && typeof args.resolutionNote !== 'string') {
        throw makeCodedError('EINVAL', 'resolutionNote must be a string');
      }
      const { repoRoot, branch } = await resolveRepoAndBranch(args.repoPath, args.branch);
      const result = await resolvedStore.resolveCommentByAgent(repoRoot, branch, commentId, {
        resolutionNote: args.resolutionNote,
      });
      return {
        repoRoot,
        branch,
        comment: result.comment,
        reply: result.reply,
      };
    },
  };

  async function handleToolCall(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return makeToolResult({ error: 'tools/call params must be an object' }, true);
    }
    const toolName = params.name;
    if (typeof toolName !== 'string' || !Object.hasOwn(toolHandlers, toolName)) {
      return makeToolResult({ error: `Unknown tool: ${String(toolName)}` }, true);
    }
    if (
      params.arguments !== undefined &&
      (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))
    ) {
      return makeToolResult({ error: 'Tool arguments must be an object' }, true);
    }

    const args = params.arguments || {};
    try {
      const output = await toolHandlers[toolName](args);
      return makeToolResult(output, false);
    } catch (error) {
      return makeToolResult(
        {
          error: error?.message || 'Tool execution failed',
          code: error?.code || 'INTERNAL_ERROR',
        },
        true,
      );
    }
  }

  async function handleJsonRpcMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      const errId = msg && typeof msg === 'object' && msg.id !== undefined ? msg.id : null;
      return makeJsonRpcError(errId, -32600, 'Invalid Request');
    }

    if (typeof msg.method !== 'string' || msg.method.length === 0) {
      const errId = msg.id !== undefined ? msg.id : null;
      return makeJsonRpcError(errId, -32600, 'Invalid Request');
    }

    // Notifications carry no id and must not receive a JSON-RPC response.
    if (msg.id === undefined) {
      return null;
    }

    switch (msg.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {
              tools: {},
            },
            serverInfo: SERVER_INFO,
          },
        };

      case 'ping':
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {},
        };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: TOOLS,
          },
        };

      case 'tools/call':
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: await handleToolCall(msg.params),
        };

      default:
        return makeJsonRpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  return {
    tools: TOOLS,
    handleJsonRpcMessage,
  };
}

export function parseCliArgs(argv) {
  let dataDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && i + 1 < argv.length) {
      dataDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    }
  }
  return { dataDir };
}

function runStdioServer() {
  const { dataDir } = parseCliArgs(process.argv.slice(2));
  const server = createMcpServer({ dataDir });
  const inFlight = new Set();
  let stdinBuffer = '';
  let stdinEnded = false;

  function writeResponse(payload) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  function processLine(rawLine) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) {
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeResponse(makeJsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    const task = Promise.resolve()
      .then(() => server.handleJsonRpcMessage(parsed))
      .then((response) => {
        if (response !== null) {
          writeResponse(response);
        }
      })
      .catch((error) => {
        process.stderr.write(`agy-review-board MCP request error: ${error?.stack || error}\n`);
        const errId =
          parsed && typeof parsed === 'object' && parsed.id !== undefined ? parsed.id : null;
        if (errId !== null) {
          writeResponse(makeJsonRpcError(errId, -32603, 'Internal error'));
        }
      })
      .finally(() => {
        inFlight.delete(task);
        if (stdinEnded && inFlight.size === 0) {
          process.exitCode = 0;
        }
      });

    inFlight.add(task);
  }

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdinBuffer += chunk;
    let newlineIdx = stdinBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = stdinBuffer.slice(0, newlineIdx);
      stdinBuffer = stdinBuffer.slice(newlineIdx + 1);
      processLine(line);
      newlineIdx = stdinBuffer.indexOf('\n');
    }
  });

  process.stdin.on('end', () => {
    stdinEnded = true;
    if (stdinBuffer.trim().length > 0) {
      const trailing = stdinBuffer;
      stdinBuffer = '';
      processLine(trailing);
    }
    if (inFlight.size === 0) {
      process.exitCode = 0;
    }
  });

  process.stdin.on('error', (error) => {
    process.stderr.write(`agy-review-board MCP stdin error: ${error?.stack || error}\n`);
    process.exit(1);
  });
}

if (isDirectExecution(import.meta.url)) {
  runStdioServer();
}
