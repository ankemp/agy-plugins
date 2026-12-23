import { useEffect, useMemo, useState } from 'react';
import type {
  CommitInfo,
  ReviewComment,
  ReviewRound,
  RoundMode,
} from '../api/types';
import styles from './SendReviewModal.module.css';

export interface SendReviewModalProps {
  open: boolean;
  onClose: () => void;
  mode: 'send' | 'reclassify';
  conversationId: string | null;
  comments: ReviewComment[];
  openRound: ReviewRound | null;
  rounds: ReviewRound[];
  commits: CommitInfo[];
  onSubmitReview: (payload: {
    mode: RoundMode;
    commentIds: string[];
    generalNote: string;
  }) => Promise<void>;
  onCloseOrReclassify: (payload: {
    roundId: string;
    action: 'close' | 'reclassify';
    keepShas: string[];
    reclassifyKind?: 'one-off' | 'plan';
    postReviewSha?: string | null;
  }) => Promise<void>;
}

function buildCodeFence(text: string): string {
  const matches = text.match(/`+/g);
  let maxLen = 2;
  if (matches) {
    for (const run of matches) {
      if (run.length > maxLen) maxLen = run.length;
    }
  }
  return '`'.repeat(maxLen + 1);
}

function formatCommentLocation(comment: ReviewComment): string {
  if (!comment.filePath) return 'General comment';
  if (comment.lineNumber <= 0) return `${comment.filePath} (file)`;
  const range =
    comment.endLineNumber && comment.endLineNumber > comment.lineNumber
      ? `${comment.lineNumber}-${comment.endLineNumber}`
      : `${comment.lineNumber}`;
  return `${comment.filePath}:${range} (${comment.side})`;
}

function buildMarkdownPreview(comments: ReviewComment[], generalNote: string): string {
  const lines: string[] = [
    '# Review Feedback Preview',
    '',
    `- **Comments:** ${comments.length}`,
  ];

  const trimmedNote = generalNote.trim();
  if (trimmedNote) {
    lines.push('', '## General Note', '', trimmedNote);
  }

  const general = comments.filter((c) => !c.filePath);
  const fileLevel = comments.filter((c) => c.filePath && c.lineNumber <= 0);
  const lineLevel = comments.filter((c) => c.filePath && c.lineNumber > 0);

  if (general.length > 0) {
    lines.push('', '## General Comments', '');
    for (const comment of general) {
      lines.push(`- ${comment.body.trim()}`);
    }
  }

  if (fileLevel.length > 0) {
    lines.push('', '## File-Level Comments');
    let currentFile: string | null = null;
    for (const comment of fileLevel) {
      if (comment.filePath !== currentFile) {
        currentFile = comment.filePath;
        lines.push('', `### \`${currentFile}\``, '');
      }
      lines.push(`- ${comment.body.trim()}`);
    }
  }

  if (lineLevel.length > 0) {
    lines.push('', '## Line Comments');
    for (const comment of lineLevel) {
      const range =
        comment.endLineNumber && comment.endLineNumber > comment.lineNumber
          ? `${comment.lineNumber}-${comment.endLineNumber}`
          : `${comment.lineNumber}`;
      lines.push('', `### ${comment.filePath}:${range} (${comment.side})`, '');
      if (comment.quote) {
        const fence = buildCodeFence(comment.quote);
        lines.push(fence, comment.quote, fence, '');
      }
      lines.push(comment.body.trim());
    }
  }

  return lines.join('\n');
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

export function SendReviewModal({
  open,
  onClose,
  mode,
  conversationId,
  comments,
  openRound,
  rounds,
  commits,
  onSubmitReview,
  onCloseOrReclassify,
}: SendReviewModalProps) {
  const [selectedCommentIds, setSelectedCommentIds] = useState<Set<string>>(() => new Set());
  const [showOtherComments, setShowOtherComments] = useState(false);
  const [generalNote, setGeneralNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Reclassify mode state
  const completedRounds = useMemo(
    () => rounds.filter((r) => r.status === 'completed'),
    [rounds],
  );
  const [reclassifyTab, setReclassifyTab] = useState<'close' | 'reclassify'>('close');
  const [selectedRoundId, setSelectedRoundId] = useState<string>('');
  const [keptShas, setKeptShas] = useState<Set<string>>(() => new Set());
  const [reclassifyKind, setReclassifyKind] = useState<'one-off' | 'plan'>('one-off');

  const commitsBySha = useMemo(() => {
    const map = new Map<string, CommitInfo>();
    for (const c of commits) {
      map.set(c.sha, c);
    }
    return map;
  }, [commits]);

  // Candidate commits for closing an open round, in oldest-first chronological order.
  const openRoundCandidates = useMemo(() => {
    if (!openRound) return [];
    if (!openRound.preReviewSha) return commits;
    const preIdx = commits.findIndex((c) => c.sha === openRound.preReviewSha);
    if (preIdx === -1) return commits;
    return commits.slice(preIdx + 1);
  }, [commits, openRound]);

  const activeCompletedRound = useMemo(
    () =>
      completedRounds.find((r) => r.roundId === selectedRoundId) ??
      completedRounds.at(-1) ??
      null,
    [completedRounds, selectedRoundId],
  );

  // Reported commits for the selected completed round, ordered oldest-first chronologically.
  const completedRoundCommits = useMemo(() => {
    if (!activeCompletedRound) return [];
    const reportedSet = new Set(activeCompletedRound.reportedShas);
    const orderedFromLog = commits.filter((c) => reportedSet.has(c.sha));
    const foundShas = new Set(orderedFromLog.map((c) => c.sha));
    const extras: CommitInfo[] = activeCompletedRound.reportedShas
      .filter((sha) => !foundShas.has(sha))
      .map((sha) => ({
        sha,
        shortSha: sha.slice(0, 7),
        subject: '(commit outside current base range)',
        author: '',
        committedAt: '',
        files: [],
        provenance: {
          kind: 'review-followup',
          task: null,
          wave: null,
          roundId: activeCompletedRound.roundId,
        },
      }));
    return [...orderedFromLog, ...extras];
  }, [activeCompletedRound, commits]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setToast(null);

    if (mode === 'send') {
      const defaults = comments
        .filter((c) => !c.resolved && c.roundId === null)
        .map((c) => c.id);
      setSelectedCommentIds(new Set(defaults));
      setGeneralNote('');
      setShowOtherComments(false);
    } else {
      const initialTab = openRound ? 'close' : 'reclassify';
      setReclassifyTab(initialTab);
      const lastCompleted = completedRounds.at(-1);
      setSelectedRoundId(lastCompleted?.roundId ?? '');
      if (initialTab === 'close') {
        setKeptShas(new Set(openRoundCandidates.map((c) => c.sha)));
      } else if (lastCompleted) {
        setKeptShas(new Set(lastCompleted.reportedShas));
      } else {
        setKeptShas(new Set());
      }
      setReclassifyKind('one-off');
    }
  }, [open, mode, openRound?.roundId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || mode !== 'reclassify') return;
    if (reclassifyTab === 'close') {
      setKeptShas(new Set(openRoundCandidates.map((c) => c.sha)));
    } else if (activeCompletedRound) {
      setKeptShas(new Set(activeCompletedRound.reportedShas));
    }
  }, [reclassifyTab, activeCompletedRound?.roundId, open, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open, submitting]);

  if (!open) return null;

  const unsentUnresolved = comments.filter((c) => !c.resolved && c.roundId === null);
  const otherComments = comments.filter((c) => c.resolved || c.roundId !== null);
  const selectedComments = comments.filter((c) => selectedCommentIds.has(c.id));
  const markdownPreview = buildMarkdownPreview(selectedComments, generalNote);
  const noConversationTooltip =
    'No active conversation ID is attached to this review session. Open from the AGY Review Board launcher or use Copy Markdown.';

  const toggleComment = (id: string) => {
    setSelectedCommentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSha = (sha: string) => {
    setKeptShas((prev) => {
      const next = new Set(prev);
      if (next.has(sha)) next.delete(sha);
      else next.add(sha);
      return next;
    });
  };

  const handleSend = async (submitMode: RoundMode) => {
    setError(null);
    setToast(null);
    setSubmitting(true);

    try {
      const orderedIds = selectedComments.map((c) => c.id);
      if (submitMode === 'copy') {
        const copied = await copyToClipboard(markdownPreview);
        await onSubmitReview({
          mode: 'copy',
          commentIds: orderedIds,
          generalNote,
        });
        setToast(
          copied
            ? 'Copied Markdown to clipboard and exported round.'
            : 'Exported round (clipboard copy unavailable in this browser context).',
        );
        return;
      }

      await onSubmitReview({
        mode: submitMode,
        commentIds: orderedIds,
        generalNote,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit review round.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReclassifySubmit = async () => {
    setError(null);
    setSubmitting(true);
    try {
      if (reclassifyTab === 'close' && openRound) {
        const keepShas = openRoundCandidates
          .filter((c) => keptShas.has(c.sha))
          .map((c) => c.sha);
        await onCloseOrReclassify({
          roundId: openRound.roundId,
          action: 'close',
          keepShas,
          postReviewSha: keepShas.at(-1) ?? openRound.preReviewSha,
        });
        onClose();
        return;
      }

      if (reclassifyTab === 'reclassify' && activeCompletedRound) {
        const keepShas = completedRoundCommits
          .filter((c) => keptShas.has(c.sha))
          .map((c) => c.sha);
        await onCloseOrReclassify({
          roundId: activeCompletedRound.roundId,
          action: 'reclassify',
          keepShas,
          reclassifyKind,
          postReviewSha: keepShas.at(-1) ?? activeCompletedRound.preReviewSha,
        });
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update review round.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'send' ? 'Send review' : 'Close or reclassify review round'}
      >
        <div className={styles.header}>
          <h2 className={styles.title}>
            {mode === 'send' ? 'Send Review Round' : 'Close / Reclassify Round'}
          </h2>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            disabled={submitting}
            aria-label="Close modal"
          >
            ×
          </button>
        </div>

        {mode === 'reclassify' && openRound && completedRounds.length > 0 ? (
          <div className={styles.tabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={reclassifyTab === 'close'}
              className={`${styles.tab} ${reclassifyTab === 'close' ? styles.tabActive : ''}`}
              onClick={() => setReclassifyTab('close')}
            >
              Close open round ({openRound.roundId})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={reclassifyTab === 'reclassify'}
              className={`${styles.tab} ${
                reclassifyTab === 'reclassify' ? styles.tabActive : ''
              }`}
              onClick={() => setReclassifyTab('reclassify')}
            >
              Reclassify completed round
            </button>
          </div>
        ) : null}

        <div className={styles.body}>
          {error ? <div className={styles.errorBox}>{error}</div> : null}
          {toast ? <div className={styles.toastBox}>{toast}</div> : null}

          {mode === 'send' ? (
            <>
              {conversationId === null ? (
                <div className={styles.noticeBox}>{noConversationTooltip}</div>
              ) : null}

              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <span className={styles.label}>
                    Comments included ({selectedComments.length} selected)
                  </span>
                  {otherComments.length > 0 ? (
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={() => setShowOtherComments((v) => !v)}
                    >
                      {showOtherComments
                        ? 'Hide resolved / sent'
                        : `Show ${otherComments.length} resolved / sent`}
                    </button>
                  ) : null}
                </div>

                {unsentUnresolved.length === 0 && !showOtherComments ? (
                  <div className={styles.emptyState}>
                    No unsent unresolved comments. Add a general note below or include previous comments.
                  </div>
                ) : (
                  <div className={styles.commentList}>
                    {unsentUnresolved.map((comment) => (
                      <label key={comment.id} className={styles.commentItem}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={selectedCommentIds.has(comment.id)}
                          onChange={() => toggleComment(comment.id)}
                        />
                        <div className={styles.itemContent}>
                          <div className={styles.itemMeta}>
                            <span>{formatCommentLocation(comment)}</span>
                          </div>
                          <div className={styles.itemBody}>{comment.body}</div>
                        </div>
                      </label>
                    ))}
                    {showOtherComments
                      ? otherComments.map((comment) => (
                          <label key={comment.id} className={styles.commentItem}>
                            <input
                              type="checkbox"
                              className={styles.checkbox}
                              checked={selectedCommentIds.has(comment.id)}
                              onChange={() => toggleComment(comment.id)}
                            />
                            <div className={styles.itemContent}>
                              <div className={styles.itemMeta}>
                                <span>{formatCommentLocation(comment)}</span>
                                {comment.resolved ? <span>[resolved]</span> : null}
                                {comment.roundId ? <span>[{comment.roundId}]</span> : null}
                              </div>
                              <div className={styles.itemBody}>{comment.body}</div>
                            </div>
                          </label>
                        ))
                      : null}
                  </div>
                )}
              </div>

              <div className={styles.section}>
                <label className={styles.label} htmlFor="general-review-note">
                  General note (optional)
                </label>
                <textarea
                  id="general-review-note"
                  className={styles.textarea}
                  placeholder="Optional overall instructions or summary for this round…"
                  value={generalNote}
                  onChange={(e) => setGeneralNote(e.target.value)}
                />
              </div>

              <div className={styles.section}>
                <span className={styles.label}>Markdown preview</span>
                <pre className={styles.preview}>{markdownPreview}</pre>
              </div>
            </>
          ) : reclassifyTab === 'close' && openRound ? (
            <>
              <div className={styles.section}>
                <span className={styles.label}>
                  Closing {openRound.roundId} (pre-review SHA:{' '}
                  <code>{openRound.preReviewSha?.slice(0, 7) ?? 'none'}</code>)
                </span>
                <span className={styles.hint}>
                  Select commits (oldest-first) that belong to this review round. Unchecked commits remain outside this round.
                </span>
              </div>

              {openRoundCandidates.length === 0 ? (
                <div className={styles.emptyState}>
                  No new commits after <code>{openRound.preReviewSha?.slice(0, 7) ?? 'HEAD'}</code>. Closing will set post-review SHA to pre-review SHA.
                </div>
              ) : (
                <div className={styles.commentList}>
                  {openRoundCandidates.map((commit) => (
                    <label key={commit.sha} className={styles.commentItem}>
                      <input
                        type="checkbox"
                        className={styles.checkbox}
                        checked={keptShas.has(commit.sha)}
                        onChange={() => toggleSha(commit.sha)}
                      />
                      <div className={styles.itemContent}>
                        <div className={styles.itemMeta}>
                          <code>{commit.shortSha}</code>
                          <span>{commit.author}</span>
                        </div>
                        <div className={styles.itemBody}>{commit.subject}</div>
                      </div>
                    </label>
                  ))}
                </div>
              )}
            </>
          ) : activeCompletedRound ? (
            <>
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <span className={styles.label}>Completed round</span>
                  <select
                    className={styles.select}
                    aria-label="Completed round"
                    value={activeCompletedRound.roundId}
                    onChange={(e) => setSelectedRoundId(e.target.value)}
                  >
                    {completedRounds.map((r) => (
                      <option key={r.roundId} value={r.roundId}>
                        {r.roundId} ({r.reportedShas.length} commits)
                      </option>
                    ))}
                  </select>
                </div>
                <span className={styles.hint}>
                  Uncheck any commits that should be reclassified out of {activeCompletedRound.roundId}.
                </span>
              </div>

              {completedRoundCommits.length === 0 ? (
                <div className={styles.emptyState}>
                  No commits are currently attributed to {activeCompletedRound.roundId}.
                </div>
              ) : (
                <div className={styles.commentList}>
                  {completedRoundCommits.map((commit) => {
                    const meta = commitsBySha.get(commit.sha) ?? commit;
                    return (
                      <label key={commit.sha} className={styles.commentItem}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={keptShas.has(commit.sha)}
                          onChange={() => toggleSha(commit.sha)}
                        />
                        <div className={styles.itemContent}>
                          <div className={styles.itemMeta}>
                            <code>{meta.shortSha}</code>
                            {meta.author ? <span>{meta.author}</span> : null}
                          </div>
                          <div className={styles.itemBody}>{meta.subject}</div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              <div className={styles.section}>
                <span className={styles.label}>Reclassify unchecked commits as</span>
                <div className={styles.radioRow}>
                  <label className={styles.radioLabel}>
                    <input
                      type="radio"
                      name="reclassifyKind"
                      checked={reclassifyKind === 'one-off'}
                      onChange={() => setReclassifyKind('one-off')}
                    />
                    <span>One-off / Unplanned</span>
                  </label>
                  <label className={styles.radioLabel}>
                    <input
                      type="radio"
                      name="reclassifyKind"
                      checked={reclassifyKind === 'plan'}
                      onChange={() => setReclassifyKind('plan')}
                    />
                    <span>Plan</span>
                  </label>
                </div>
              </div>
            </>
          ) : (
            <div className={styles.emptyState}>
              No open or completed review rounds available to manage.
            </div>
          )}
        </div>

        <div className={styles.footer}>
          {mode === 'send' ? (
            <>
              <button
                type="button"
                className={styles.btn}
                disabled={submitting}
                onClick={() => void handleSend('copy')}
              >
                Copy Markdown
              </button>
              <div className={styles.footerGroup}>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={submitting || conversationId === null}
                  title={conversationId === null ? noConversationTooltip : undefined}
                  onClick={() => void handleSend('plan')}
                >
                  Plan Follow-up (/plan)
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={submitting || conversationId === null}
                  title={conversationId === null ? noConversationTooltip : undefined}
                  onClick={() => void handleSend('quick-fix')}
                >
                  Quick Fix (Send to Agent)
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className={styles.btn}
                disabled={submitting}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={
                  submitting ||
                  (reclassifyTab === 'close' ? !openRound : !activeCompletedRound)
                }
                onClick={() => void handleReclassifySubmit()}
              >
                {reclassifyTab === 'close' ? 'Close Round' : 'Apply Reclassification'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
