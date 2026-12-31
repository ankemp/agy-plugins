import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommitInfo, ReviewComment, ReviewRound, SendReviewRoundResponse } from '../api/types';
import { ReclassifyRoundModal } from './ReclassifyRoundModal';
import { SendReviewModal } from './SendReviewModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeComment(overrides: Partial<ReviewComment> = {}): ReviewComment {
  return {
    ...overrides,
    id: overrides.id ?? 'c-1',
    filePath: overrides.filePath ?? 'src/app.ts',
    side: overrides.side ?? 'additions',
    lineNumber: overrides.lineNumber ?? 10,
    endLineNumber: overrides.endLineNumber,
    quote: overrides.quote ?? 'const x = 1;',
    anchor: overrides.anchor ?? { before: [], after: [] },
    body: overrides.body ?? 'Please rename x',
    createdAt: overrides.createdAt ?? '2026-12-23T20:00:00Z',
    resolved: overrides.resolved ?? false,
    roundId: overrides.roundId ?? null,
  };
}

function makeRound(overrides: Partial<ReviewRound> = {}): ReviewRound {
  return {
    roundId: overrides.roundId ?? 'round-1',
    index: overrides.index ?? 1,
    createdAt: overrides.createdAt ?? '2026-12-23T20:00:00Z',
    mode: overrides.mode ?? 'quick-fix',
    preReviewSha: overrides.preReviewSha ?? 'aaaaaaa111111111111111111111111111111111',
    postReviewSha: overrides.postReviewSha ?? null,
    reportedShas: overrides.reportedShas ?? [],
    status: overrides.status ?? 'open',
    exportMdPath: overrides.exportMdPath ?? '/tmp/round-1.md',
    exportJsonPath: overrides.exportJsonPath ?? '/tmp/round-1.json',
  };
}

function makeCommit(sha: string, subject: string): CommitInfo {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject,
    author: 'Dev',
    committedAt: '2026-12-23T20:05:00Z',
    files: ['src/app.ts'],
    provenance: {
      kind: 'plan',
      task: null,
      wave: null,
      roundId: null,
    },
  };
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SendReviewModal & ReclassifyRoundModal', () => {
  let container: HTMLDivElement;
  let root: Root;
  let clipboardWrite: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('preserves generalNote and custom comment selection when openRound changes while open', async () => {
    const comments = [
      makeComment({ id: 'c-1', body: 'First comment' }),
      makeComment({ id: 'c-2', body: 'Second comment', lineNumber: 20 }),
    ];
    const openRound = makeRound({ roundId: 'round-1', status: 'open' });

    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={vi.fn()}
          conversationId="conv-1"
          comments={comments}
          openRound={openRound}
          onSubmitReview={vi.fn()}
        />,
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('#general-review-note')!;
    const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[1].checked).toBe(true);

    await act(async () => {
      setTextareaValue(textarea, 'Keep this draft note intact');
      checkboxes[1].click();
    });

    expect(textarea.value).toBe('Keep this draft note intact');
    expect(checkboxes[1].checked).toBe(false);

    // Background poll completes the prior openRound while modal stays open.
    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={vi.fn()}
          conversationId="conv-1"
          comments={comments}
          openRound={null}
          onSubmitReview={vi.fn()}
        />,
      );
    });

    expect(container.querySelector<HTMLTextAreaElement>('#general-review-note')!.value).toBe(
      'Keep this draft note intact',
    );
    const updatedCheckboxes =
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(updatedCheckboxes[0].checked).toBe(true);
    expect(updatedCheckboxes[1].checked).toBe(false);
  });

  it('Copy Markdown awaits onSubmitReview, copies canonical res.markdown, and prunes exported IDs', async () => {
    const comments = [
      makeComment({ id: 'c-1', body: 'Export me' }),
      makeComment({ id: 'c-2', body: 'Keep me unselected', lineNumber: 25 }),
    ];
    const serverMarkdown =
      '# Review Round round-7\n\n- **Branch:** feat/copy\n- **Pre-review SHA:** deadbee';
    const response: SendReviewRoundResponse = {
      round: makeRound({ roundId: 'round-7', index: 7, mode: 'copy', status: 'exported' }),
      markdown: serverMarkdown,
      dispatched: false,
    };
    const onSubmitReview = vi.fn().mockResolvedValue(response);

    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={vi.fn()}
          conversationId="conv-1"
          comments={comments}
          openRound={null}
          onSubmitReview={onSubmitReview}
        />,
      );
    });

    const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => {
      checkboxes[1].click(); // uncheck c-2 so only c-1 is exported
    });

    const copyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Copy Markdown',
    );
    expect(copyBtn).toBeDefined();

    await act(async () => {
      copyBtn!.click();
    });

    expect(onSubmitReview).toHaveBeenCalledTimes(1);
    expect(onSubmitReview).toHaveBeenCalledWith({
      mode: 'copy',
      commentIds: ['c-1'],
      generalNote: '',
    });
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    expect(clipboardWrite).toHaveBeenCalledWith(serverMarkdown);

    // c-1 was pruned from selection so header shows 0 selected.
    expect(container.textContent).toContain('(0 selected)');
    expect(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0].checked).toBe(
      false,
    );
  });

  it('Copy Markdown prunes exported IDs and shows failure toast without calling document.execCommand when clipboard write rejects', async () => {
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const execCommandSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommandSpy,
    });

    try {
      clipboardWrite.mockRejectedValueOnce(new Error('Permission denied'));
      const comments = [
        makeComment({ id: 'c-1', body: 'Export me' }),
        makeComment({ id: 'c-2', body: 'Keep me unselected', lineNumber: 25 }),
      ];
      const serverMarkdown = '# Review Round round-8\n\n- **Branch:** feat/copy-reject';
      const response: SendReviewRoundResponse = {
        round: makeRound({ roundId: 'round-8', index: 8, mode: 'copy', status: 'exported' }),
        markdown: serverMarkdown,
        dispatched: false,
      };
      const onSubmitReview = vi.fn().mockResolvedValue(response);

      await act(async () => {
        root.render(
          <SendReviewModal
            open
            onClose={vi.fn()}
            conversationId="conv-1"
            comments={comments}
            openRound={null}
            onSubmitReview={onSubmitReview}
          />,
        );
      });

      const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      await act(async () => {
        checkboxes[1].click();
      });

      const copyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.trim() === 'Copy Markdown',
      );
      expect(copyBtn).toBeDefined();

      await act(async () => {
        copyBtn?.click();
      });

      expect(onSubmitReview).toHaveBeenCalledTimes(1);
      expect(onSubmitReview).toHaveBeenCalledWith({
        mode: 'copy',
        commentIds: ['c-1'],
        generalNote: '',
      });
      expect(clipboardWrite).toHaveBeenCalledTimes(1);
      expect(clipboardWrite).toHaveBeenCalledWith(serverMarkdown);
      expect(execCommandSpy).not.toHaveBeenCalled();

      expect(container.textContent).toContain('(0 selected)');
      expect(
        container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0].checked,
      ).toBe(false);
      expect(container.textContent).toContain(
        'Exported round (clipboard copy unavailable in this browser context).',
      );
    } finally {
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        delete (document as unknown as Record<string, unknown>).execCommand;
      }
    }
  });

  it('Copy Markdown prunes exported IDs and shows failure toast without calling document.execCommand when navigator.clipboard is unavailable', async () => {
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const execCommandSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommandSpy,
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });

    try {
      const comments = [
        makeComment({ id: 'c-1', body: 'Export me' }),
        makeComment({ id: 'c-2', body: 'Keep me unselected', lineNumber: 25 }),
      ];
      const serverMarkdown = '# Review Round round-9\n\n- **Branch:** feat/no-clipboard';
      const response: SendReviewRoundResponse = {
        round: makeRound({ roundId: 'round-9', index: 9, mode: 'copy', status: 'exported' }),
        markdown: serverMarkdown,
        dispatched: false,
      };
      const onSubmitReview = vi.fn().mockResolvedValue(response);

      await act(async () => {
        root.render(
          <SendReviewModal
            open
            onClose={vi.fn()}
            conversationId="conv-1"
            comments={comments}
            openRound={null}
            onSubmitReview={onSubmitReview}
          />,
        );
      });

      const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      await act(async () => {
        checkboxes[1].click();
      });

      const copyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.trim() === 'Copy Markdown',
      );
      expect(copyBtn).toBeDefined();

      await act(async () => {
        copyBtn?.click();
      });

      expect(onSubmitReview).toHaveBeenCalledTimes(1);
      expect(onSubmitReview).toHaveBeenCalledWith({
        mode: 'copy',
        commentIds: ['c-1'],
        generalNote: '',
      });
      expect(execCommandSpy).not.toHaveBeenCalled();

      expect(container.textContent).toContain('(0 selected)');
      expect(
        container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0].checked,
      ).toBe(false);
      expect(container.textContent).toContain(
        'Exported round (clipboard copy unavailable in this browser context).',
      );
    } finally {
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        delete (document as unknown as Record<string, unknown>).execCommand;
      }
    }
  });

  it('guards against rapid double-click submissions with submittingRef', async () => {
    let resolveSubmit!: (value: SendReviewRoundResponse | null) => void;
    const onSubmitReview = vi.fn(
      () =>
        new Promise<SendReviewRoundResponse | null>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={onClose}
          conversationId="conv-1"
          comments={[makeComment({ id: 'c-1' })]}
          openRound={null}
          onSubmitReview={onSubmitReview}
        />,
      );
    });

    const sendBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Quick Fix (Send to Agent)',
    );
    expect(sendBtn).toBeDefined();

    await act(async () => {
      sendBtn!.click();
      sendBtn!.click();
    });

    expect(onSubmitReview).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSubmit(null);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ReclassifyRoundModal handles awaiting_reply close flow, 0-commit close, and double-submit guard', async () => {
    const preSha = '1111111111111111111111111111111111111111';
    const fixSha = '2222222222222222222222222222222222222222';
    const completedSha = '3333333333333333333333333333333333333333';

    const awaitingRound = makeRound({
      roundId: 'round-2',
      index: 2,
      status: 'awaiting_reply',
      preReviewSha: preSha,
    });
    const commits = [
      makeCommit(preSha, 'Initial'),
      makeCommit(fixSha, 'Followup fix'),
      makeCommit(completedSha, 'Old round commit'),
    ];

    let resolveAction!: () => void;
    const onCloseOrReclassify = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAction = resolve;
        }),
    );
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <ReclassifyRoundModal
          open
          onClose={onClose}
          openRound={awaitingRound}
          commits={commits}
          onCloseOrReclassify={onCloseOrReclassify}
        />,
      );
    });

    expect(container.textContent).toContain('Awaiting reply');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    const closeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Close Round',
    );
    expect(closeBtn).toBeDefined();

    await act(async () => {
      closeBtn!.click();
      closeBtn!.click();
    });

    expect(onCloseOrReclassify).toHaveBeenCalledTimes(1);
    expect(onCloseOrReclassify).toHaveBeenCalledWith({
      roundId: 'round-2',
      action: 'close',
      keepShas: [fixSha, completedSha],
      postReviewSha: completedSha,
    });

    await act(async () => {
      resolveAction();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Closing an open round with 0 commits passes keepShas: [] cleanly.
    const onCloseEmpty = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <ReclassifyRoundModal
          open
          onClose={vi.fn()}
          openRound={makeRound({
            roundId: 'round-3',
            index: 3,
            status: 'open',
            preReviewSha: preSha,
          })}
          commits={[makeCommit(preSha, 'Initial')]}
          onCloseOrReclassify={onCloseEmpty}
        />,
      );
    });

    const closeEmptyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Close Round',
    )!;
    await act(async () => {
      closeEmptyBtn.click();
    });

    expect(onCloseEmpty).toHaveBeenCalledTimes(1);
    expect(onCloseEmpty).toHaveBeenCalledWith({
      roundId: 'round-3',
      action: 'close',
      keepShas: [],
      postReviewSha: preSha,
    });
  });

  it('dismisses modals on Escape and backdrop click when idle, and blocks dismissal while submitting', async () => {
    let resolveSubmit!: (value: SendReviewRoundResponse | null) => void;
    const onSubmitReview = vi.fn(
      () =>
        new Promise<SendReviewRoundResponse | null>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={onClose}
          conversationId="conv-1"
          comments={[makeComment({ id: 'c-1' })]}
          openRound={null}
          onSubmitReview={onSubmitReview}
        />,
      );
    });

    // Escape dismisses when idle.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Backdrop click dismisses when idle, while clicking inside dialog does not.
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    const backdrop = dialog.parentElement!;
    await act(async () => {
      dialog.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      backdrop.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    // Start in-flight submission; Escape, backdrop click, and close button are blocked.
    const sendBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Quick Fix (Send to Agent)',
    )!;
    await act(async () => {
      sendBtn.click();
    });

    const closeModalBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close modal"]',
    )!;
    expect(closeModalBtn.disabled).toBe(true);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      backdrop.click();
      closeModalBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSubmit(null);
    });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('traps and restores focus and exposes role=alert, role=status, and aria-expanded in SendReviewModal', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Send Review';
    document.body.appendChild(trigger);
    trigger.focus();

    const onSubmitReview = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network failure'))
      .mockResolvedValueOnce({
        round: makeRound({ roundId: 'round-10', index: 10, mode: 'copy', status: 'exported' }),
        markdown: '# Round 10',
        dispatched: false,
      });

    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={vi.fn()}
          conversationId="conv-1"
          comments={[
            makeComment({ id: 'c-1', body: 'Open comment' }),
            makeComment({ id: 'c-2', body: 'Resolved comment', resolved: true }),
          ]}
          openRound={null}
          onSubmitReview={onSubmitReview}
        />,
      );
    });

    const closeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close modal"]',
    )!;
    expect(document.activeElement).toBe(closeBtn);

    const toggleOtherBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('resolved / sent'),
    )!;
    expect(toggleOtherBtn.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      toggleOtherBtn.click();
    });
    expect(toggleOtherBtn.getAttribute('aria-expanded')).toBe('true');

    // Trigger error to verify role="alert".
    const quickFixBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Quick Fix (Send to Agent)',
    )!;
    await act(async () => {
      quickFixBtn.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Network failure');

    // Trigger copy to verify role="status".
    const copyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Copy Markdown',
    )!;
    await act(async () => {
      copyBtn.click();
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Copied Markdown to clipboard',
    );

    // Tab wrap inside modal: Shift+Tab from first -> last (quickFixBtn).
    closeBtn.focus();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(quickFixBtn);

    // Closing modal restores focus to trigger.
    await act(async () => {
      root.render(
        <SendReviewModal
          open={false}
          onClose={vi.fn()}
          conversationId="conv-1"
          comments={[]}
          openRound={null}
          onSubmitReview={onSubmitReview}
        />,
      );
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('supports focus trap/restore and role=alert in close-only ReclassifyRoundModal', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Close Round';
    document.body.appendChild(trigger);
    trigger.focus();

    const preSha = '1111111111111111111111111111111111111111';
    const completedSha = '3333333333333333333333333333333333333333';
    const openRound = makeRound({
      roundId: 'round-2',
      index: 2,
      status: 'open',
      preReviewSha: preSha,
    });
    const onCloseOrReclassify = vi.fn().mockRejectedValueOnce(new Error('Round update failed'));

    await act(async () => {
      root.render(
        <ReclassifyRoundModal
          open
          onClose={vi.fn()}
          openRound={openRound}
          commits={[makeCommit(preSha, 'Base'), makeCommit(completedSha, 'Fix')]}
          onCloseOrReclassify={onCloseOrReclassify}
        />,
      );
    });

    expect(container.querySelector('[role="tablist"]')).toBeNull();

    // Trigger error to verify role="alert".
    const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Close Round',
    )!;
    await act(async () => {
      submitBtn.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Round update failed');

    // Closing restores focus to trigger.
    await act(async () => {
      root.render(
        <ReclassifyRoundModal
          open={false}
          onClose={vi.fn()}
          openRound={openRound}
          commits={[]}
          onCloseOrReclassify={onCloseOrReclassify}
        />,
      );
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('renders resolved and round badges only for otherComments when revealed', async () => {
    const comments = [
      makeComment({ id: 'c-unsent', body: 'Unsent unresolved comment' }),
      makeComment({
        id: 'c-resolved',
        body: 'Resolved comment',
        resolved: true,
        lineNumber: 20,
      }),
      makeComment({
        id: 'c-sent',
        body: 'Previously sent comment',
        roundId: 'round-1',
        lineNumber: 30,
      }),
    ];

    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={vi.fn()}
          conversationId="conv-1"
          comments={comments}
          openRound={null}
          onSubmitReview={vi.fn()}
        />,
      );
    });

    const initialLabels = Array.from(container.querySelectorAll<HTMLLabelElement>('label')).filter(
      (label) => label.querySelector('input[type="checkbox"]') !== null,
    );
    expect(initialLabels).toHaveLength(1);
    expect(initialLabels[0].textContent).toContain('Unsent unresolved comment');
    expect(initialLabels[0].textContent).not.toContain('[resolved]');
    expect(initialLabels[0].textContent).not.toContain('[round-1]');

    const toggleOtherBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Show 2 resolved / sent',
    );
    expect(toggleOtherBtn).toBeDefined();

    await act(async () => {
      toggleOtherBtn?.click();
    });

    const allLabels = Array.from(container.querySelectorAll<HTMLLabelElement>('label')).filter(
      (label) => label.querySelector('input[type="checkbox"]') !== null,
    );
    expect(allLabels).toHaveLength(3);
    expect(allLabels[0].textContent).not.toContain('[resolved]');
    expect(allLabels[0].textContent).not.toContain('[round-1]');
    expect(allLabels[1].textContent).toContain('[resolved]');
    expect(allLabels[1].textContent).not.toContain('[round-1]');
    expect(allLabels[2].textContent).not.toContain('[resolved]');
    expect(allLabels[2].textContent).toContain('[round-1]');
  });

  it('renders empty message when no open round exists in ReclassifyRoundModal', async () => {
    await act(async () => {
      root.render(
        <ReclassifyRoundModal
          open
          onClose={vi.fn()}
          openRound={null}
          commits={[]}
          onCloseOrReclassify={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('No open review round to close.');
  });

  it('excludes proposed, dismissed, and agent replies from selection and otherComments while showing unreviewed notice', async () => {
    const comments = [
      makeComment({ id: 'c-human', body: 'Human open comment', filePath: 'src/app.ts' }),
      makeComment({
        id: 'c-approved',
        body: 'Approved outside-diff finding',
        filePath: 'src/billing-worker.ts',
        author: 'agent',
        triageStatus: 'approved',
        source: 'blast-radius',
        severity: 'critical',
        lineNumber: 5,
      }),
      makeComment({
        id: 'c-resolved',
        body: 'Human resolved comment',
        resolved: true,
        lineNumber: 20,
      }),
      makeComment({
        id: 'c-sent',
        body: 'Previously sent approved finding',
        roundId: 'round-1',
        author: 'agent',
        triageStatus: 'approved',
        lineNumber: 30,
      }),
      makeComment({
        id: 'p-1',
        body: 'Unreviewed proposed finding 1',
        author: 'agent',
        triageStatus: 'proposed',
        lineNumber: 40,
      }),
      makeComment({
        id: 'p-2',
        body: 'Unreviewed proposed finding 2',
        author: 'agent',
        triageStatus: 'proposed',
        lineNumber: 41,
      }),
      makeComment({
        id: 'd-1',
        body: 'Dismissed finding should never appear',
        author: 'agent',
        triageStatus: 'dismissed',
        lineNumber: 50,
      }),
      makeComment({
        id: 'r-agent',
        parentId: 'c-human',
        author: 'agent',
        body: 'Agent reply note should never appear',
        lineNumber: 10,
      }),
    ];

    const onSubmitReview = vi.fn().mockResolvedValue(null);
    const diffFilePaths = new Set(['src/app.ts']);

    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={vi.fn()}
          conversationId="conv-1"
          comments={comments}
          openRound={null}
          diffFilePaths={diffFilePaths}
          onSubmitReview={onSubmitReview}
        />,
      );
    });

    // Only human + approved unsent unresolved comments are selectable by default.
    const initialLabels = Array.from(container.querySelectorAll<HTMLLabelElement>('label')).filter(
      (label) => label.querySelector('input[type="checkbox"]') !== null,
    );
    expect(initialLabels).toHaveLength(2);
    expect(container.textContent).toContain('(2 selected)');
    expect(container.textContent).toContain(
      '2 proposed findings not yet reviewed (excluded from Send Review)',
    );
    expect(container.textContent).not.toContain('Dismissed finding should never appear');
    expect(container.textContent).not.toContain('Agent reply note should never appear');

    // (outside diff) appears for src/billing-worker.ts and not src/app.ts in row & preview.
    expect(initialLabels[0].textContent).not.toContain('(outside diff)');
    expect(initialLabels[1].textContent).toContain('(outside diff)');
    const preview = container.querySelector('pre')?.textContent ?? '';
    expect(preview).toContain('src/billing-worker.ts:5 (additions) (outside diff)');
    expect(preview).not.toContain('src/app.ts:10 (additions) (outside diff)');

    // Reveal otherComments — only resolved human & previously sent approved appear (count = 2).
    const toggleOtherBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Show 2 resolved / sent',
    );
    expect(toggleOtherBtn).toBeDefined();

    await act(async () => {
      toggleOtherBtn?.click();
    });

    const allLabels = Array.from(container.querySelectorAll<HTMLLabelElement>('label')).filter(
      (label) => label.querySelector('input[type="checkbox"]') !== null,
    );
    expect(allLabels).toHaveLength(4);
    expect(container.textContent).not.toContain('Unreviewed proposed finding 1');
    expect(container.textContent).not.toContain('Dismissed finding should never appear');
    expect(container.textContent).not.toContain('Agent reply note should never appear');

    // Submitting sends only the 2 eligible selected IDs.
    const quickFixBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Quick Fix (Send to Agent)',
    )!;
    await act(async () => {
      quickFixBtn.click();
    });

    expect(onSubmitReview).toHaveBeenCalledWith({
      mode: 'quick-fix',
      commentIds: ['c-human', 'c-approved'],
      generalNote: '',
    });
  });

  it('uses singular wording when exactly 1 proposed finding is unreviewed', async () => {
    await act(async () => {
      root.render(
        <SendReviewModal
          open
          onClose={vi.fn()}
          conversationId="conv-1"
          comments={[
            makeComment({
              id: 'p-solo',
              author: 'agent',
              triageStatus: 'proposed',
              body: 'Single proposed',
            }),
          ]}
          openRound={null}
          onSubmitReview={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain(
      '1 proposed finding not yet reviewed (excluded from Send Review)',
    );
  });
});
