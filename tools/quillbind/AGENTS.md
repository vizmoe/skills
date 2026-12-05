# Quillbind Runtime Rules

- Produce a single canonical reflowable EPUB 3.4 publication validated by EPUBCheck 5.4.0 and Chromium QA; never bypass release gates or downgrade `ENVIRONMENT_ERROR` to pass.
- Report validation, accessibility (`Ace`), visual/rendered QA, and platform compatibility lint as four separate states; never claim store acceptance or WCAG conformance.
- Repair and metadata commands preserve original input files, untouched archive bytes, and unknown metadata unless explicitly scoped.
- Read [docs/decisions.md](docs/decisions.md) for architectural trade-offs and [docs/development.md](docs/development.md) for toolchain gotchas.
