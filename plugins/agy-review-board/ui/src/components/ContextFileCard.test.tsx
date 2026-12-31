import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileContents, LineAnnotation, SelectedLineRange } from '@pierre/diffs';
import type { ContextFileSummary, ReviewComment } from '../api/types';
import { CommentThread } from './CommentThread';
import { ContextFileCard, type ContextFileLoadState } from './ContextFileCard';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let lastFileProps: {
  file?: FileContents;
  options?: {
    disableFileHeader?: boolean;
    enableLineSelection?: boolean;
    onLineSelectionEnd?: (range: SelectedLineRange | null) => void;
  };
  lineAnnotations?: LineAnnotation<unknown>[];
  selectedLines?: SelectedLineRange | null;
} | null = null;

vi.mock('@pierre/diffs/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/diffs/react')>();
  return {
    ...actual,
    File: (props: {
      file: FileContents;
      options?: {
        disableFileHeader?: boolean;
        enableLineSelection?: boolean;
        onLineSelectionEnd?: (range: SelectedLineRange | null) => void;
      };
      lineAnnotations?: LineAnnotation<unknown>[];
      selectedLines?: SelectedLineRange | null;
      renderAnnotation?: (
        annotation: LineAnnotation<unknown>,
        file: FileContents,
      ) => React.ReactNode;
    }) => {
      lastFileProps = {
        file: props.file,
        options: props.options,
        lineAnnotations: props.lineAnnotations,
        selectedLines: props.selectedLines,
      };
      return (
        <div data-testid="mock-pierre-file" data-file-name={props.file.name}>
          {(props.lineAnnotations ?? []).map((ann) => (
            <div key={`ann-${ann.lineNumber}`} data-testid={`ann-line-${ann.lineNumber}`}>
              {props.renderAnnotation?.(ann, props.file)}
            </div>
          ))}
        </div>
      );
    },
  };
});

function makeSummary(overrides: Partial<ContextFileSummary> = {}): ContextFileSummary {
  return {
    path: overrides.path ?? 'src/billing-worker.ts',
    exists: overrides.exists ?? true,
    isBinary: overrides.isBinary ?? false,
    sizeBytes: overrides.sizeBytes ?? 120,
  };
}

function makeComment(overrides: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id: overrides.id ?? 'c-1',
    filePath: overrides.filePath ?? 'src/billing-worker.ts',
    side: overrides.side ?? 'additions',
    lineNumber: overrides.lineNumber ?? 2,
    endLineNumber: overrides.endLineNumber,
    quote: overrides.quote ?? 'const retries = 3;',
    anchor: overrides.anchor ?? { before: ['export function run() {'], after: ['return retries;'] },
    body: overrides.body ?? 'Check retry bound',
    createdAt: overrides.createdAt ?? '2026-12-30T10:00:00Z',
    resolved: overrides.resolved ?? false,
    roundId: overrides.roundId ?? null,
    author: overrides.author,
    triageStatus: overrides.triageStatus,
    source: overrides.source,
    severity: overrides.severity,
    category: overrides.category,
    fingerprint: overrides.fingerprint,
    parentId: overrides.parentId,
    resolvedBy: overrides.resolvedBy,
  };
}

const SAMPLE_FILE_CONTENTS = [
  'export function run() {',
  'const retries = 3;',
  'return retries;',
  '}',
  '',
].join('\n');

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (btn) => btn.textContent?.trim() === text,
  );
}

describe('ContextFileCard & CommentThread/CommentItem triage', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    lastFileProps = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('(a) triggers onRequestLoad(summary.path) when loadState is idle and sets domId', async () => {
    const onRequestLoad = vi.fn();
    const summary = makeSummary();
    const loadState: ContextFileLoadState = { status: 'idle' };

    await act(async () => {
      root.render(
        <ContextFileCard
          domId="diff-file-context%3Asrc%2Fbilling-worker.ts"
          summary={summary}
          loadState={loadState}
          onRequestLoad={onRequestLoad}
          theme="light"
          comments={[]}
          repliesByParentId={new Map()}
          canComment
          isActive={false}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
        />,
      );
    });

    expect(onRequestLoad).toHaveBeenCalledTimes(1);
    expect(onRequestLoad).toHaveBeenCalledWith('src/billing-worker.ts');
    expect(
      container.querySelector('#diff-file-context\\%3Asrc\\%2Fbilling-worker\\.ts'),
    ).not.toBeNull();
  });

  it('(b) renders read-only <File> with anchored proposed finding and Approve / Dismiss / Edit & Approve / Save Draft actions', async () => {
    const onTriageComment = vi.fn().mockResolvedValue(undefined);
    const onUpdateComment = vi.fn().mockResolvedValue(undefined);
    const proposed = makeComment({
      id: 'p-1',
      author: 'agent',
      triageStatus: 'proposed',
      source: 'blast-radius',
      severity: 'critical',
      category: 'Nearby Bug',
      body: 'Untouched caller drops retry error',
    });

    await act(async () => {
      root.render(
        <ContextFileCard
          domId="ctx-1"
          summary={makeSummary()}
          loadState={{
            status: 'loaded',
            data: {
              path: 'src/billing-worker.ts',
              contents: SAMPLE_FILE_CONTENTS,
              sizeBytes: SAMPLE_FILE_CONTENTS.length,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          }}
          onRequestLoad={vi.fn()}
          theme="dark"
          comments={[proposed]}
          repliesByParentId={new Map()}
          canComment
          isActive
          onAddComment={vi.fn()}
          onUpdateComment={onUpdateComment}
          onDeleteComment={vi.fn()}
          onTriageComment={onTriageComment}
        />,
      );
    });

    expect(container.querySelector('[data-testid="mock-pierre-file"]')).not.toBeNull();
    expect(lastFileProps?.options?.disableFileHeader).toBe(true);
    expect(lastFileProps?.options?.enableLineSelection).toBe(true);

    const ann = container.querySelector('[data-testid="ann-line-2"]')!;
    expect(ann).not.toBeNull();
    expect(ann.textContent).toContain('Proposed');
    expect(ann.textContent).toContain('blast-radius');
    expect(ann.textContent).toContain('critical');
    expect(ann.textContent).toContain('Nearby Bug');
    expect(ann.textContent).toContain('Untouched caller drops retry error');
    // Outside-diff threads hide +/- side badge
    expect(ann.querySelector('[data-thread-side]')?.textContent).not.toMatch(/^\s*[+\u2212]\s*L2/);

    // Approve button
    await act(async () => {
      findButton(ann, 'Approve')?.click();
    });
    expect(onTriageComment).toHaveBeenCalledWith('p-1', 'approve');

    // Dismiss button
    await act(async () => {
      findButton(ann, 'Dismiss')?.click();
    });
    expect(onTriageComment).toHaveBeenCalledWith('p-1', 'dismiss');

    // Edit -> Save Draft
    await act(async () => {
      findButton(ann, 'Edit')?.click();
    });
    const textarea = ann.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment"]')!;
    await act(async () => {
      setTextareaValue(textarea, 'Edited draft body');
      findButton(ann, 'Save Draft')?.click();
    });
    expect(onUpdateComment).toHaveBeenCalledWith('p-1', { body: 'Edited draft body' });

    // Edit -> Save & Approve
    await act(async () => {
      findButton(ann, 'Edit')?.click();
    });
    const textarea2 = ann.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit comment"]',
    )!;
    await act(async () => {
      setTextareaValue(textarea2, 'Edited approved body');
      findButton(ann, 'Save & Approve')?.click();
    });
    expect(onTriageComment).toHaveBeenCalledWith('p-1', 'approve', 'Edited approved body');
  });

  it('(c) proposed-only and mixed resolved+proposed CommentThreads never render Resolved; all-agent-resolved shows Agent resolved without duplicating Resolved', async () => {
    const proposedOnly = makeComment({
      id: 'p-only',
      author: 'agent',
      triageStatus: 'proposed',
      source: 'code-review',
      severity: 'warning',
      body: 'Proposed item',
    });

    await act(async () => {
      root.render(
        <CommentThread
          thread={{
            side: 'additions',
            lineNumber: 2,
            comments: [
              { ...proposedOnly, resolvedLineNumber: 2, resolvedEndLineNumber: 2, shifted: false },
            ],
          }}
          onReply={vi.fn()}
          onResolveToggle={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onTriage={vi.fn()}
        />,
      );
    });

    expect(container.textContent).not.toContain('Resolved');

    // Mixed resolved human + proposed AI finding
    const resolvedHuman = makeComment({
      id: 'h-res',
      resolved: true,
      resolvedBy: 'human',
      body: 'Human resolved',
    });

    await act(async () => {
      root.render(
        <CommentThread
          thread={{
            side: 'additions',
            lineNumber: 2,
            comments: [
              { ...resolvedHuman, resolvedLineNumber: 2, resolvedEndLineNumber: 2, shifted: false },
              { ...proposedOnly, resolvedLineNumber: 2, resolvedEndLineNumber: 2, shifted: false },
            ],
          }}
          onReply={vi.fn()}
          onResolveToggle={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onTriage={vi.fn()}
        />,
      );
    });

    // Thread header should NOT collapse as Resolved while a proposed finding exists
    const headerText =
      container.querySelector('[data-thread-side]')?.firstElementChild?.textContent ?? '';
    expect(headerText).not.toContain('Resolved');

    // All agent-resolved thread shows Agent resolved (never duplicating Resolved)
    const agentResolved = makeComment({
      id: 'a-res',
      resolved: true,
      resolvedBy: 'agent',
      body: 'Fix this',
    });

    await act(async () => {
      root.render(
        <CommentThread
          thread={{
            side: 'additions',
            lineNumber: 2,
            comments: [
              { ...agentResolved, resolvedLineNumber: 2, resolvedEndLineNumber: 2, shifted: false },
            ],
          }}
          onReply={vi.fn()}
          onResolveToggle={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
        />,
      );
    });

    const fullText = container.textContent ?? '';
    expect(fullText).toContain('Agent resolved');
    expect(fullText.replaceAll('Agent resolved', '')).not.toContain('Resolved');
  });

  it('(d) renders fileLevel (lineNumber === 0) and orphaned comment strips alongside loaded <File> annotations', async () => {
    const onTriageComment = vi.fn().mockResolvedValue(undefined);
    const inlineComment = makeComment({ id: 'c-inline', lineNumber: 2, body: 'Inline note' });
    const fileLevelComment = makeComment({
      id: 'c-file',
      lineNumber: 0,
      quote: '',
      anchor: { before: [], after: [] },
      author: 'agent',
      triageStatus: 'proposed',
      source: 'software-review',
      severity: 'suggestion',
      body: 'File-level finding',
    });
    const orphanedComment = makeComment({
      id: 'c-orphan',
      lineNumber: 99,
      quote: 'const gone = true;',
      body: 'Orphaned finding',
    });
    const fileReply = makeComment({
      id: 'r-file',
      parentId: 'c-file',
      author: 'agent',
      body: 'Context note on file-level comment',
    });

    await act(async () => {
      root.render(
        <ContextFileCard
          domId="ctx-strips"
          summary={makeSummary()}
          loadState={{
            status: 'loaded',
            data: {
              path: 'src/billing-worker.ts',
              contents: SAMPLE_FILE_CONTENTS,
              sizeBytes: SAMPLE_FILE_CONTENTS.length,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          }}
          onRequestLoad={vi.fn()}
          theme="light"
          comments={[inlineComment, fileLevelComment, orphanedComment]}
          repliesByParentId={new Map([['c-file', [fileReply]]])}
          canComment
          isActive={false}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          onTriageComment={onTriageComment}
        />,
      );
    });

    expect(container.querySelector('[data-testid="ann-line-2"]')?.textContent).toContain(
      'Inline note',
    );
    expect(container.textContent).toContain('File-level finding');
    expect(container.textContent).toContain('Context note on file-level comment');
    expect(container.textContent).toContain('Orphaned finding');
    expect(container.textContent).toContain('const gone = true;');

    await act(async () => {
      findButton(container, 'Approve')?.click();
    });
    expect(onTriageComment).toHaveBeenCalledWith('c-file', 'approve');
  });

  it('(e) renders nested Agent reply, Agent resolved pill, Dismissed Restore button, and one-click Reopen', async () => {
    const onUpdateComment = vi.fn().mockResolvedValue(undefined);
    const onTriageComment = vi.fn().mockResolvedValue(undefined);
    const parent = makeComment({
      id: 'c-parent',
      lineNumber: 2,
      resolved: true,
      resolvedBy: 'agent',
      body: 'Use exponential backoff',
    });
    const dismissed = makeComment({
      id: 'c-dismissed',
      lineNumber: 0,
      quote: '',
      anchor: { before: [], after: [] },
      author: 'agent',
      triageStatus: 'dismissed',
      source: 'code-review',
      body: 'Dismissed nit',
    });
    const agentReply = makeComment({
      id: 'r-agent',
      parentId: 'c-parent',
      author: 'agent',
      body: 'Updated retry loop in commit abc1234',
      createdAt: '2026-12-30T10:05:00Z',
    });

    await act(async () => {
      root.render(
        <ContextFileCard
          domId="ctx-replies"
          summary={makeSummary()}
          loadState={{
            status: 'loaded',
            data: {
              path: 'src/billing-worker.ts',
              contents: SAMPLE_FILE_CONTENTS,
              sizeBytes: SAMPLE_FILE_CONTENTS.length,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          }}
          onRequestLoad={vi.fn()}
          theme="light"
          comments={[parent, dismissed]}
          repliesByParentId={new Map([['c-parent', [agentReply]]])}
          canComment
          isActive={false}
          onAddComment={vi.fn()}
          onUpdateComment={onUpdateComment}
          onDeleteComment={vi.fn()}
          onTriageComment={onTriageComment}
        />,
      );
    });

    const ann = container.querySelector('[data-testid="ann-line-2"]')!;
    expect(ann.textContent).toContain('Agent resolved');
    expect(ann.textContent).toContain('Agent');
    expect(ann.textContent).toContain('Updated retry loop in commit abc1234');
    // No duplicate plain "Resolved" badge
    expect(ann.textContent?.replaceAll('Agent resolved', '')).not.toContain('Resolved');

    await act(async () => {
      findButton(ann, 'Reopen')?.click();
    });
    expect(onUpdateComment).toHaveBeenCalledWith('c-parent', { resolved: false });

    expect(container.textContent).toContain('Dismissed');
    await act(async () => {
      findButton(container, 'Restore')?.click();
    });
    expect(onTriageComment).toHaveBeenCalledWith('c-dismissed', 'reopen_proposed');
  });

  it('(f) renders safe placeholder cards for binary, truncated, missing, and error states while keeping comments triageable and exposing Retry', async () => {
    const onRequestLoad = vi.fn();
    const onTriageComment = vi.fn().mockResolvedValue(undefined);
    const finding = makeComment({
      id: 'p-bin',
      author: 'agent',
      triageStatus: 'proposed',
      source: 'blast-radius',
      body: 'Check generated binary caller',
    });

    const cases: Array<{
      loadState: ContextFileLoadState;
      expectedText: string;
      hasRetry?: boolean;
    }> = [
      {
        loadState: {
          status: 'loaded',
          data: {
            path: 'src/billing-worker.ts',
            contents: null,
            sizeBytes: 2048,
            isBinary: true,
            truncated: false,
            missing: false,
          },
        },
        expectedText: 'Binary file',
      },
      {
        loadState: {
          status: 'loaded',
          data: {
            path: 'src/billing-worker.ts',
            contents: null,
            sizeBytes: 2 * 1024 * 1024,
            isBinary: false,
            truncated: true,
            missing: false,
          },
        },
        expectedText: 'exceeds 1 MiB',
      },
      {
        loadState: {
          status: 'loaded',
          data: {
            path: 'src/billing-worker.ts',
            contents: null,
            sizeBytes: 0,
            isBinary: false,
            truncated: false,
            missing: true,
          },
        },
        expectedText: 'no longer exists',
      },
      {
        loadState: {
          status: 'error',
          error: 'Permission denied',
        },
        expectedText: 'Permission denied',
        hasRetry: true,
      },
    ];

    for (const c of cases) {
      onRequestLoad.mockClear();
      await act(async () => {
        root.render(
          <ContextFileCard
            domId="ctx-placeholder"
            summary={makeSummary()}
            loadState={c.loadState}
            onRequestLoad={onRequestLoad}
            theme="light"
            comments={[finding]}
            repliesByParentId={new Map()}
            canComment
            isActive={false}
            onAddComment={vi.fn()}
            onUpdateComment={vi.fn()}
            onDeleteComment={vi.fn()}
            onTriageComment={onTriageComment}
          />,
        );
      });

      expect(container.querySelector('[data-testid="mock-pierre-file"]')).toBeNull();
      expect(container.textContent).toContain(c.expectedText);
      expect(container.textContent).toContain('Check generated binary caller');
      expect(findButton(container, 'Approve')).toBeDefined();

      if (c.hasRetry) {
        const retryBtn = findButton(container, 'Retry');
        expect(retryBtn).toBeDefined();
        await act(async () => {
          retryBtn?.click();
        });
        expect(onRequestLoad).toHaveBeenCalledWith('src/billing-worker.ts');
      }
    }
  });

  it('(g) supports human line selection to add a new comment with side: additions and extracted quote/anchor', async () => {
    const onAddComment = vi.fn().mockResolvedValue(undefined);

    await act(async () => {
      root.render(
        <ContextFileCard
          domId="ctx-select"
          summary={makeSummary()}
          loadState={{
            status: 'loaded',
            data: {
              path: 'src/billing-worker.ts',
              contents: SAMPLE_FILE_CONTENTS,
              sizeBytes: SAMPLE_FILE_CONTENTS.length,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          }}
          onRequestLoad={vi.fn()}
          theme="light"
          comments={[]}
          repliesByParentId={new Map()}
          canComment
          isActive={false}
          onAddComment={onAddComment}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
        />,
      );
    });

    await act(async () => {
      lastFileProps?.options?.onLineSelectionEnd?.({ start: 2, end: 3 });
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea).not.toBeNull();

    await act(async () => {
      setTextareaValue(textarea, 'Make retry count configurable');
      findButton(container, 'Add comment')?.click();
    });

    expect(onAddComment).toHaveBeenCalledTimes(1);
    expect(onAddComment).toHaveBeenCalledWith({
      filePath: 'src/billing-worker.ts',
      side: 'additions',
      lineNumber: 2,
      endLineNumber: 3,
      quote: 'const retries = 3;\nreturn retries;',
      anchor: {
        before: ['export function run() {'],
        after: ['}'],
      },
      body: 'Make retry count configurable',
    });
  });

  it('re-expands when isActive transitions to true after being collapsed', async () => {
    const props = {
      domId: 'ctx-expand',
      summary: makeSummary(),
      loadState: {
        status: 'loaded' as const,
        data: {
          path: 'src/billing-worker.ts',
          contents: SAMPLE_FILE_CONTENTS,
          sizeBytes: SAMPLE_FILE_CONTENTS.length,
          isBinary: false,
          truncated: false,
          missing: false,
        },
      },
      onRequestLoad: vi.fn(),
      theme: 'light' as const,
      comments: [],
      repliesByParentId: new Map(),
      canComment: true,
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
    };

    await act(async () => {
      root.render(<ContextFileCard {...props} isActive={false} />);
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).not.toBeNull();

    // Collapse the card
    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!;
    await act(async () => {
      toggleBtn.click();
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).toBeNull();

    // Setting isActive={true} re-expands the card
    await act(async () => {
      root.render(<ContextFileCard {...props} isActive={true} />);
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).not.toBeNull();
  });

  it('omits cacheKey from fileContents passed to <File>', async () => {
    await act(async () => {
      root.render(
        <ContextFileCard
          domId="ctx-nocache"
          summary={makeSummary()}
          loadState={{
            status: 'loaded',
            data: {
              path: 'src/billing-worker.ts',
              contents: SAMPLE_FILE_CONTENTS,
              sizeBytes: SAMPLE_FILE_CONTENTS.length,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          }}
          onRequestLoad={vi.fn()}
          theme="light"
          comments={[]}
          repliesByParentId={new Map()}
          canComment
          isActive={false}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
        />,
      );
    });

    expect(lastFileProps?.file).not.toBeNull();
    expect('cacheKey' in (lastFileProps?.file ?? {})).toBe(false);
  });

  it('defers loading to registerObserveNode when provided, fetches immediately when isActive, and unregisters when collapsed or loaded', async () => {
    const onRequestLoad = vi.fn();
    const registerObserveNode = vi.fn();
    const summary = makeSummary();
    const baseProps = {
      domId: 'ctx-lazy',
      summary,
      onRequestLoad,
      registerObserveNode,
      theme: 'light' as const,
      comments: [],
      fileReplies: [],
      canComment: true,
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
    };

    await act(async () => {
      root.render(
        <ContextFileCard {...baseProps} loadState={{ status: 'idle' }} isActive={false} />,
      );
    });

    // Must NOT eagerly fetch on mount when registerObserveNode is provided
    expect(onRequestLoad).not.toHaveBeenCalled();
    expect(registerObserveNode).toHaveBeenCalledWith(
      'context:src/billing-worker.ts',
      expect.any(HTMLElement),
      'context',
    );

    // Collapsing unregisters from observer
    registerObserveNode.mockClear();
    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!;
    await act(async () => {
      toggleBtn.click();
    });
    expect(registerObserveNode).toHaveBeenCalledWith('context:src/billing-worker.ts', null);

    // Activating expands and immediately requests load
    await act(async () => {
      root.render(
        <ContextFileCard {...baseProps} loadState={{ status: 'idle' }} isActive={true} />,
      );
    });
    expect(onRequestLoad).toHaveBeenCalledTimes(1);
    expect(onRequestLoad).toHaveBeenCalledWith('src/billing-worker.ts');
    expect(container.querySelector('button[aria-expanded="true"]')).not.toBeNull();
  });

  it('uses scoped fileReplies prop and avoids unnecessary re-renders via React.memo', async () => {
    const parent = makeComment({ id: 'c-1', lineNumber: 2, body: 'Check retry' });
    const reply = makeComment({
      id: 'r-1',
      parentId: 'c-1',
      author: 'agent',
      body: 'Reply for billing-worker',
    });
    const loadState: ContextFileLoadState = {
      status: 'loaded',
      data: {
        path: 'src/billing-worker.ts',
        contents: SAMPLE_FILE_CONTENTS,
        sizeBytes: SAMPLE_FILE_CONTENTS.length,
        isBinary: false,
        truncated: false,
        missing: false,
      },
    };
    const stableHandlers = {
      onRequestLoad: vi.fn(),
      registerObserveNode: vi.fn(),
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
    };

    await act(async () => {
      root.render(
        <ContextFileCard
          domId="ctx-memo"
          summary={makeSummary()}
          loadState={loadState}
          theme="light"
          comments={[parent]}
          fileReplies={[reply]}
          canComment
          isActive={false}
          {...stableHandlers}
        />,
      );
    });

    expect(container.textContent).toContain('Reply for billing-worker');
    const firstFileObj = lastFileProps?.file;

    // Re-render with fresh wrapper objects but shallow-equal summary/comments/fileReplies -> memo skips re-render
    lastFileProps = null;
    await act(async () => {
      root.render(
        <ContextFileCard
          domId="ctx-memo"
          summary={makeSummary()}
          loadState={{ ...loadState }}
          theme="light"
          comments={[{ ...parent }]}
          fileReplies={[{ ...reply }]}
          canComment
          isActive={false}
          {...stableHandlers}
        />,
      );
    });
    expect(lastFileProps).toBeNull();
    expect(firstFileObj).toBeDefined();
  });

  it('supports forceExpandSeq, forceExpandOrphansSeq, and highlightedCommentId', async () => {
    const orphanComment = makeComment({
      id: 'ctx-orphan-1',
      lineNumber: 99,
      quote: 'missing line',
      body: 'Orphaned context comment',
    });
    const baseProps = {
      domId: 'ctx-nav',
      summary: makeSummary(),
      loadState: {
        status: 'loaded' as const,
        data: {
          path: 'src/billing-worker.ts',
          contents: SAMPLE_FILE_CONTENTS,
          sizeBytes: SAMPLE_FILE_CONTENTS.length,
          isBinary: false,
          truncated: false,
          missing: false,
        },
      },
      onRequestLoad: vi.fn(),
      theme: 'light' as const,
      comments: [orphanComment],
      repliesByParentId: new Map(),
      canComment: true,
      isActive: false,
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
    };

    await act(async () => {
      root.render(<ContextFileCard {...baseProps} />);
    });

    // User collapses card and orphans banner
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Collapse src/billing-worker.ts"]')
        ?.click();
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).toBeNull();

    const orphanToggle = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('unanchored / modified'),
    )!;
    await act(async () => {
      orphanToggle.click();
    });
    expect(container.querySelector('[data-comment-id="ctx-orphan-1"]')).toBeNull();

    // forceExpandSeq and forceExpandOrphansSeq re-expand both, and highlightedCommentId highlights the item
    await act(async () => {
      root.render(
        <ContextFileCard
          {...baseProps}
          forceExpandSeq={1}
          forceExpandOrphansSeq={1}
          highlightedCommentId="ctx-orphan-1"
        />,
      );
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).not.toBeNull();
    const item = container.querySelector('[data-comment-id="ctx-orphan-1"]');
    expect(item).not.toBeNull();
    expect(item?.getAttribute('data-highlighted')).toBe('true');
  });

  it('does not re-expand or re-fetch on loadState cycling after user collapses with same forceExpandSeq', async () => {
    const onRequestLoad = vi.fn();
    const loadedState: ContextFileLoadState = {
      status: 'loaded',
      data: {
        path: 'src/billing-worker.ts',
        contents: SAMPLE_FILE_CONTENTS,
        sizeBytes: SAMPLE_FILE_CONTENTS.length,
        isBinary: false,
        truncated: false,
        missing: false,
      },
    };
    const baseProps = {
      domId: 'ctx-lru',
      summary: makeSummary(),
      onRequestLoad,
      registerObserveNode: vi.fn(),
      theme: 'light' as const,
      comments: [],
      repliesByParentId: new Map(),
      canComment: true,
      isActive: false,
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
    };

    await act(async () => {
      root.render(<ContextFileCard {...baseProps} loadState={loadedState} forceExpandSeq={1} />);
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).not.toBeNull();

    // User collapses the card while forceExpandSeq stays 1
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Collapse src/billing-worker.ts"]')
        ?.click();
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).toBeNull();
    onRequestLoad.mockClear();

    // Simulate LRU eviction: loaded -> idle -> loading -> loaded
    await act(async () => {
      root.render(
        <ContextFileCard {...baseProps} loadState={{ status: 'idle' }} forceExpandSeq={1} />,
      );
    });
    expect(onRequestLoad).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <ContextFileCard {...baseProps} loadState={{ status: 'loading' }} forceExpandSeq={1} />,
      );
    });
    await act(async () => {
      root.render(<ContextFileCard {...baseProps} loadState={loadedState} forceExpandSeq={1} />);
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).toBeNull();
    expect(onRequestLoad).not.toHaveBeenCalled();

    // Incrementing forceExpandSeq to 2 re-expands (and requests load only if idle)
    await act(async () => {
      root.render(
        <ContextFileCard {...baseProps} loadState={{ status: 'idle' }} forceExpandSeq={2} />,
      );
    });
    expect(onRequestLoad).toHaveBeenCalledTimes(1);
    expect(onRequestLoad).toHaveBeenCalledWith('src/billing-worker.ts');

    await act(async () => {
      root.render(<ContextFileCard {...baseProps} loadState={loadedState} forceExpandSeq={2} />);
    });
    expect(container.querySelector('[data-testid="mock-pierre-file"]')).not.toBeNull();
  });
});
