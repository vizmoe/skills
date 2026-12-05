# Contributing

## Skill admission

Accept a skill only when it solves a repeatable, verifiable workflow with clear scope boundaries, explicit safety invariants, and automated tests in `tests/skills/<name>/`.

- Bundle third-party notices in `tools/<name>/third-party/` and keep `skills/<name>/LICENSE` identical to root [LICENSE](LICENSE).
- Keep installed skills self-contained; runtimes live in `tools/<name>/` and preserve their existing release gates.

## 本地验证

Run catalog validation and unit suites before opening a PR:

```sh
.venv/bin/python -B scripts/validate_skills.py
.venv/bin/python -B -m unittest discover -s tests -v
pnpm --dir tools/quillbind test
```
