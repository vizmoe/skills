# Quillbind Skill Maintenance

- Focused skill tests: `pnpm --dir tools/quillbind test:skill` and `pnpm --dir tools/quillbind skill:eval`.
- Two delivery paths: standalone Node.js helpers in `skills/quillbind/scripts/` (machine rules in [rules.ts](../../../skills/quillbind/scripts/rules.ts), taxonomy in [tag-vocabulary.json](../../../skills/quillbind/references/tag-vocabulary.json), schemas in [schemas.ts](../../../skills/quillbind/scripts/schemas.ts)) and the runtime CLI via [quillbind.ts](../../../skills/quillbind/scripts/quillbind.ts) into [tools/quillbind](../../../tools/quillbind/AGENTS.md).
- For blinded skill evaluations, keep fixtures outside Git, isolate `HOME`/`CODEX_HOME`, audit transcripts for leaks, and grade blinded artifacts with an independent judge model plus automated probe checks.
