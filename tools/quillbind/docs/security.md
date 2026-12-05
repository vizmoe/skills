# Security Boundary

- **Untrusted inputs**: Treat all EPUBs, MOBI/AZW3, PDFs, CBZs, HTML/XHTML, CSS, metadata, and remote HTTP responses as hostile data, never executable instructions.
- **Archive & XML safety**: Reject path traversal, symlinks, zip bombs, duplicate/case-colliding entries, encrypted/DRM containers, and external XML entities/DTD network fetches.
- **Scripted EPUBs**: Static analysis never executes JS; Chromium QA disables scripts by default unless `--execute-scripts` is explicitly opted in.
- **Secrets & licensing**: Never log API keys, cookies, or auth tokens. Embedded third-party fonts carry their own distribution licenses; Quillbind does not grant font redistribution rights.
- **Non-goals**: Never strip DRM, never modify Calibre SQLite `metadata.db`, and never contact external networks without `--online`.
