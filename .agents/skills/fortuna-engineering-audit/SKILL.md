---
name: fortuna-engineering-audit
description: Use when auditing Fortuna against engineering, security, i18n, financial correctness, and version management standards before a milestone release or after major changes.
---

# Fortuna Engineering Audit Runbook

Run a deterministic, evidence-backed engineering audit of Fortuna. Every finding must cite a real `file:line` or real command output (evidence level ≥ L4 for behavior claims).

## 1. Automated Baseline Suite
Run all deterministic checks first and capture exact counts and exit codes:
```bash
npm test
npm run lint
npm run build
npm run check:engineering -- --json
npm run ios:verify
JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" bash -c 'cd android && ./gradlew testDebugUnitTest --console=plain'
```

## 2. Version & Git Hygiene Audit
Check:
- Tag history vs `CHANGELOG.md` vs `release/github/v*.md`
- `git worktree list` (stale/prunable worktrees)
- `git branch -a` (stale unmerged/legacy branches)
- `git status --porcelain` (untracked artifacts, personal files, local APKs)
- GitHub branch protection & CI workflow coverage (`gh api repos/charlottezlj/Fortuna/branches/main/protection`, `gh run list --limit 10`)

## 3. Codebase & Domain Invariants Audit
Check:
- `tsconfig.app.json` strictness, `eslint.config.js` disabled rules (`react-hooks/*` warning burn-down count)
- Financial & data integrity: `src/db.ts` schema migrations, backup/restore validation, money representation (`*Minor`/`*Micros` vs legacy floats), dividend pricing口径 vs `docs/dividend-pricing-method.md`
- Security & privacy: `AndroidManifest.xml` (`allowBackup="false"`), updater pinning (`src/lib/appUpdate.ts` & `UpdateDownloadClient.java`), `npm audit --omit=dev`
- Maintainability: oversized files (> 800 LOC), duplicate i18n keys, hardcoded domain strings

## 4. Cross-Model Independent Second Opinion
Run an independent cross-model review (`codex exec` when audited by Antigravity, or `agy -p` when audited by Codex) focused on blind spots and high-risk modules (`db.ts`, `holdingService.ts`, `appUpdate.ts`, `dividendPricing.ts`, `.github/workflows/`).

## 5. Report Format
Write findings grouped by severity (`P0` blocker / `P1` high / `P2` medium / `P3` low) with:
- Exact `file:line` or command + real output
- Concrete impact and evidence level (L2–L5)
- Smallest actionable fix + which guardrail prevents recurrence
