# PR Review Workspace Vault

This directory is the workspace's local Git-backed Markdown memory.

- `drafts/` — review drafts produced by `agents/reviewer` while the `example-org/example-repo` `post_review` gate is in `shadow` mode.
- Promote or demote write gates through the workspace HTTP API (`POST /api/gates/:scope/:action`) or TUI after reviewing drafts here.
- Keep secrets out of the vault: provider API keys live only in the local model proxy process (via environment variables or local secret files outside Git).
