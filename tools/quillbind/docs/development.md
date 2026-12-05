# Development Gotchas

- **Node pin**: Use Node `26.8.1` (`mise exec node@26.8.1 -- ...`). Lock alignment is enforced by `scripts/check-locks.ts`.
- **TypeScript 7 / 6 split**: Build and `typecheck` use native `tsc` (`@typescript/native` 7.0.2); ESLint `projectService` uses `@typescript/typescript6` (6.0.3 API). Remove the split once `typescript-eslint` natively supports TS 7 project service.
- **Noto CJK zero-advance gotcha**: Never install variable Noto CJK fonts into the QA container where Chromium HarfBuzz can measure zero glyph advance on vertical/CJK runs; use `scripts/install-qa-fonts.ts`.
- **macOS Chromium headless**: `qa-environment.ts` prefers sibling pinned `chrome-headless-shell` on macOS to avoid 30s `browser.close()` hangs and Seatbelt overhead while leaving Linux QA pixel-identical.
- **Visual baselines**: Update Playwright snapshots ONLY inside the pinned Linux arm64 QA container (`Dockerfile.qa`) via `pnpm baseline:candidate`, never from macOS.
- **Lock bump order**: Update `standards/tools.lock.json` → `package.json` / `Dockerfile.qa` → `pnpm install` → `standards/dependencies.lock.json` → `node scripts/check-locks.ts`.
