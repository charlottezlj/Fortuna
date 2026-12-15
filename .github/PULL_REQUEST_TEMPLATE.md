## Intent
<!-- 1-2 sentences describing what this change does and why. -->

## Acceptance Criteria
- [ ] Criterion 1
- [ ] Criterion 2

## Blast Radius & Safety Premise
- **What could this break outside the diff?** (Dexie schema/backup, i18n, quotes, dividend math, native sync)
- **Single safety premise & evidence level (L1–L5):**

## Deterministic Verification Evidence
<!-- Paste real command outcomes from this branch/worktree. -->
- [ ] `npm test` — `___/___ pass`
- [ ] `npm run lint` — `0 errors`
- [ ] `npm run build` — `exit 0`
- [ ] `npm run check:engineering` — `0 failures`
- [ ] Android JUnit / iOS verify (if native/release touched)

## Cross-Model Review
- **Executor agent/model:**
- **Independent reviewer agent/model:**
- **Verdict:** `PASS` / `N/A (trivial single-file change)`
- **Deferred non-blocking items (if any):**
