---
name: todo
description: Save markdown files, todos, links, or notes to the AGY Todo (agy-todo) scratchpad panel. Use ONLY when the user explicitly names AGY Todo, agy-todo, the Todo/scratchpad panel, or invokes /todo.
---

# AGY Todo (`/todo`)

Route requests for AGY Todo through the `agy-todo` MCP tools so files and scratchpad items stay isolated in AGY Todo sidecar storage without writing into the project repository.

## Tool Mapping

- **Save or append a markdown doc / note file:** `save_file` (`filename` defaults to `.md`; `overwrite: false` auto-suffixes collisions `-2`, `-3`; use `append: true` to append verbatim or create if missing; set `overwrite: true` only when replacing the full file).
- **Edit an existing text file in place:** `edit_file` (exact verbatim `target` → `replacement` on the exact filename; replaces every occurrence).
- **List or read saved files:** `list_files`, `read_file` (supports optional `startLine`, `endLine`, `byteOffset` for UTF-8 paging).
- **Manage todos / Kanban cards:** `add_todo` (supports optional `description` and `lane`), `toggle_todo`, `update_todo` (updates `text`, `description`, and/or `lane`; omitted fields stay unchanged), `move_todo` (moves to `lane` with optional zero-based post-removal `index`), and `delete_todo`.
- **Configure board mode or lanes:** `configure_board` (switches `mode` between `"list"` and `"kanban"`, or manages lanes via `addLane`, `renameLane`, `setDoneLane`, `reorderLanes`, `deleteLane`, or full `lanes` replacement).
- **Append or replace scratchpad notes:** `append_notes` (`mode: "append"` or `"replace"`).
- **Save a URL / inspect current state:** `add_link`, `get_scratchpad`.

## Scope & Reporting

1. Pass the active project workspace root path as `workspaceUri` (`scope: "project"` by default; use `scope: "global"` only when the user asks for global/cross-project storage).
2. Call `configure_board` **only** when the user explicitly asks to switch List/Kanban view mode or customize lanes. Do not switch modes or alter lane definitions automatically during routine todo edits.
3. Confirm the saved `savedFile.name` (noting if auto-renamed) and `scope` in your reply.
