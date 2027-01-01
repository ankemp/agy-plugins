---
name: review-board
description: Push findings to or resolve approved comments in AGY Review Board (agy-review-board). Use ONLY when the user invokes /review-board or explicitly asks to send findings to Review Board, reply to, or resolve Review Board comments.
---

# AGY Review Board (`/review-board`)

Route Review Board operations through the `review` MCP server tools (`import_findings`, `list_comments`, `reply_to_comment`, `resolve_comment`). Keep triage human-owned: findings enter as `proposed`, and only the user approves, edits, or dismisses them in the Review Board UI.

## Branch 1: Push findings to Review Board

1. Collect every verified finding from the active review (e.g., `/software-review`, `/code-review`, `/blast-radius`, or ad-hoc audit) and map it into one batched `import_findings` call:
   - `repoPath`: active git repository root path (or `file://` URI).
   - `source`: short label identifying the originating review or skill (e.g., `"software-review"`, `"code-review"`, `"blast-radius"`).
   - `findings[]`: `{ filePath, lineNumber, endLineNumber?, side?, severity?, category?, body }`. Quotes, 2-line anchors, and dedup fingerprints are extracted server-side.
   - Leave `replaceProposedForSource` and `forceReopenDismissed` at `false` unless the user explicitly asks to replace prior proposals for that source or reopen dismissed findings.
2. Report the returned `imported`, `skippedDuplicate`, `skippedDismissed`, `replaced`, and any `warnings`, then direct the user to Review Board to triage the `proposed` findings.

*Completion criterion:* One batched `import_findings` call succeeded, every count and warning from the response is reported, and the user is pointed to Review Board for triage.

## Branch 2: Address approved Review Board comments

1. Read the assigned `round-N.md` file (or call `list_comments` with `triageStatus: "approved"` / `triageStatus: "human"` and `resolved: false`).
2. Apply and verify the fix for each targeted top-level `[id: ...]`. Leave `proposed`, `dismissed`, and child reply IDs untouched.
3. For each addressed top-level `commentId`, call `reply_to_comment` with a brief fix/verification note, then call `resolve_comment` (with optional `resolutionNote`). If a comment is blocked, leave it unresolved and note the blocker via `reply_to_comment`.

*Completion criterion:* Every addressed top-level `[id: ...]` has its verified fix applied, a linked reply via `reply_to_comment`, and `resolve_comment` recorded (or an explicit blocker noted in its reply).
