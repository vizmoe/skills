# Repository Rules

- Keep installable skill resources (`skills/<name>/`) and runtime/domain delivery (`tools/<name>/`) as separate contracts; keep development files and runtime state outside `skills/<name>/`.
- Keep machine rules in one authoritative store (`policies.json`, `tag-vocabulary.json`, `rules.ts`, `standards/registry.json`); delete prose duplicates once enforced by validators or tests.
- Never operate on real user ebook or music libraries during maintenance; use isolated synthetic fixtures.
- Before editing a skill or runtime workspace, read its `docs/skills/<name>/development.md` or `tools/<name>/AGENTS.md`.
