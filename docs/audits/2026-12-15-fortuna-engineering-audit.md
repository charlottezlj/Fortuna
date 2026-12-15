# Fortuna Engineering & Version Management Audit Report

- **Audit Date**: 2026-12-15
- **Target Baseline**: `main` @ `1b4dbb6` (`v3.8.1`, Android `versionCode 68` / iOS `CURRENT_PROJECT_VERSION 68`)
- **Audit Method**: Deterministic local verification suite + Antigravity (`Gemini 4 Neon`) deep inspection + **independent cross-model audit & 3-round adversarial remediation review by OpenAI Codex (`v0.177.4`, upgraded to flagship `gpt-6.3-astra`, `high` reasoning, read-only sandbox)**
- **Post-Remediation Status**: **All actionable P1 & P2 findings resolved locally** (except remote GitHub Branch Protection on `main`, which must be enabled after pushing `.github/workflows/ci.yml`, and ongoing progressive UI component splitting for oversized pages). All deterministic gates, 1,021 unit tests, ESLint (0 warnings), TypeScript/Vite build (0 `>500 kB` chunks), Capacitor Android/iOS sync, and Android JUnit tests pass.

---

## 1. Deterministic Verification Summary (Post-Remediation Real Outputs)

| Check | Command | Before | After Remediation | Evidence Level |
| --- | --- | --- | --- | --- |
| Web Unit Tests | `npm test` | `1,013 / 1,013` passed | **`1,021 / 1,021` passed, `0` failed** | L4 |
| ESLint | `npm run lint` | `0` errors (3 `react-hooks` rules disabled) | **`0` errors, `0` warnings** (all 3 `react-hooks` rules re-enabled, `0` `eslint-disable`) | L4 |
| Typecheck & Build | `npm run build` | `tsc -b && vite build` (2 chunks `> 500 kB`) | **`0` TS errors, `0` chunks `> 500 kB`** (largest JS chunk `vendor-xlsx` `493.39 kB`, `excelBackupService` `18.94 kB`) | L4 |
| Release Tag Gate | `node scripts/engineering-check.mjs --tag v3.8.1 --check-native-sync --check-untracked` | `FAIL` (missing `CHANGELOG`, 38 dup i18n keys) | **`6 PASS, 1 WARN, 0 FAIL`** (only legacy tracked `docs/` PNG warning remains) | L4 |
| iOS Release Verification | `npm run ios:verify` | `3.8.1 (68)`, `46` assets | **`3.8.1 (68)`, `50` synced web assets** | L4 |
| Android Unit Tests | `./gradlew testDebugUnitTest --console=plain` | `BUILD SUCCESSFUL` | **`BUILD SUCCESSFUL`** | L4 |
| Dependency Security Audit | `npm audit --omit=dev` | `0` prod vulns | **`0` prod vulns** | L4 |

---

## 2. Executive Scorecard (Before -> After)

| Dimension | Before | After | Summary |
| --- | --- | --- | --- |
| **Core Functionality & Tests** | **A** | **A+** | 1,021 passing unit tests including concurrent same-date/cross-date holding sell tests, orphan prevention, JSON backup validation, and engineering tooling fault-injection tests. |
| **Security & Privacy** | **A-** | **A** | `allowBackup="false"`, FileProvider cache-scoped, strict updater URL/package/version/SHA-256 cert pinning, AI API keys isolated, 0 `eval`/`innerHTML`/`localStorage`, NUL-delimited `git ls-files -z` hygiene check catching non-ASCII keystores/APKs. |
| **Version Management & Release** | **B-** | **A** | `CHANGELOG.md` backfilled (`v3.7.1`–`v3.8.1`), exact `+1` monotonic check against strictly lower release tags, atomic staged + backup-rename `release:bump` verifying Android/iOS baseline sync, Ubuntu PR CI workflow added. *(Pending: enable remote Branch Protection on `main` after push.)* |
| **Data & Financial Integrity** | **B+** | **A** | `addHoldingTxn`/`updateHoldingTxn` validate the full chronological timeline atomically with shared comparator & explicit input allowlist; `deleteHolding` removes linked `priceMonitors` transactionally; `importData` validates schemas, foreign keys, FX/metal key direction, numeric fields, and safe timestamps before mutation. |
| **i18n & Typing Discipline** | **B+** | **A** | 3,295 `zh` & 3,295 `en` keys with **0 duplicates** (AST-verified including same-file JSON duplicates), explicit `"strict": true` in both tsconfigs, all 3 `react-hooks` ESLint rules re-enabled with 0 suppressions. |
| **Architecture & Maintainability** | **C+** | **B** | Excel export/import extracted from `src/db.ts` into lazy-loaded `src/services/excelBackupService.ts`; Vite `codeSplitting` eliminates all `> 500 kB` JS chunk warnings. Large UI pages (`PlanPage`, `DividendPage`, `PortfolioPanel`, `SettingsPage`) remain candidates for incremental refactoring. |
| **Repo & Git Hygiene** | **C** | **B+** | Untracked temporary verification screenshots/logs, local APKs, personal analysis files, and 3 prunable worktrees cleaned up locally; `.gitignore` updated to ignore non-directory `node_modules` symlinks. Historical tracked `docs/` verification PNGs remain capped at 16 (`>= 1 MB`). |

---

## 3. Findings & Remediation Status

### P1 — High Priority

| ID | Finding | Status | Resolution Summary |
| --- | --- | --- | --- |
| **P1-1** | `CHANGELOG.md` missing `v3.7.1`, `v3.8.0`, `v3.8.1` | **Fixed** | Backfilled `CHANGELOG.md` from `release/github/v3.7.1.md`, `v3.8.0.md`, and `v3.8.1.md`; `engineering-check --tag v3.8.1` passes `release-notes` & `version-sync`. |
| **P1-2** | Missing Ubuntu PR CI & unprotected `main` branch | **Partially Fixed (Local Done)** | Added `.github/workflows/ci.yml` (Web + engineering gate + Android JUnit with Node/build/`cap sync` setup) and hardened `android-apk-release.yml` with `fetch-depth: 0` & `--tag` gate. **Human follow-up**: enable GitHub Branch Protection on `main` after pushing. |
| **P1-3** | Untracked workspace clutter (verification PNGs, stale APKs, personal HTML, dead worktrees) | **Fixed** | Removed untracked verification dumps, local APKs, and personal analysis files from the working tree while preserving `docs/screenshots/` and Play Store assets; pruned 3 dead worktrees via `git worktree prune`. |
| **P1-4** | Stale `.gitignore`d local agent memory (`AGENTS.md` / `CLAUDE.md`) | **Fixed** | Updated local files to reflect `v3.8.1 (build 68)` and point to tracked `docs/ENGINEERING.md` & `docs/MULTI_AGENT_WORKFLOW.md`. |

### P2 — Medium Priority

| ID | Finding | Status | Resolution Summary |
| --- | --- | --- | --- |
| **P2-1** | Non-atomic holding transaction sell check (TOCTOU race) | **Fixed** | Wrapped parent/ownership validation, fee resolution, full chronological timeline validation (shared `compareHoldingTxnsChronologically`), write, and price touch inside one Dexie `rw` transaction in `src/services/holdingService.ts`; allowlisted editable fields, rejected `balanceSnapshot` on unit holdings, and guarded timestamp overflow. |
| **P2-2** | `deleteHolding` left orphan `priceMonitors` | **Fixed** | Included `db.priceMonitors` cleanup (`monitor.holdingId === id`) inside `deleteHolding`'s transaction and ensured portable snapshot notification for both portfolio and non-portfolio holdings. |
| **P2-3** | `importData` JSON restore lacked full schema & foreign-key validation | **Fixed** | Added pre-mutation validation in `src/db.ts` covering array types, unique IDs, ISO calendar dates, finite financial numbers (allowing valid negative `cashBalance`), safe `createdAt` timestamps, holding `mode` & required valuation fields, snapshot-mode compatibility, `planTargets -> planItems`, `priceMonitors -> accounts/holdings`, and `exchangeRates` FX/metal key-direction parity. |
| **P2-4** | Three `react-hooks` ESLint rules disabled globally | **Fixed** | Resolved all 23 occurrences across 12 files (`ChartPage.tsx`, `App.tsx`, `Dividend*`, `PlanPage.tsx`, `AccountDetail.tsx`, `ProductsPage.tsx`, `RecordPage.tsx`, `SettingsPage.tsx`, `useDividendQuotes.ts`) and re-enabled `exhaustive-deps`, `set-state-in-effect`, and `static-components` in `eslint.config.js` with 0 `eslint-disable` comments. |
| **P2-5** | 38 duplicate i18n key overrides | **Fixed** | Deduplicated all 38 keys across `src/locales/{zh,en}.json` and `src/i18n/*.ts` with byte-identical runtime bundle verification (`3,295` symmetric keys per language), lowered `MAX_LEGACY_DUPLICATE_I18N_KEYS` to `0`, and added same-file JSON duplicate detection via `ts.parseJsonText`. |
| **P2-6** | Oversized `db.ts` monolith & Vite `> 500 kB` chunks | **Fixed (Bundle & DB)** | Extracted `exportToExcel`/`importFromExcel` into lazy-loaded `src/services/excelBackupService.ts` and added Vite `rolldownOptions.output.codeSplitting` (`vendor-xlsx`, `vendor-pdfjs`, `vendor-recharts`, `vendor-dexie`, `i18n-locales`, `dividend-engine`), eliminating all `> 500 kB` chunk warnings. *(Large UI pages remain optional incremental refactor targets.)* |
| **P2-7** | Spec vs code drift on money precision representation | **Fixed** | Documented dual precision accurately in `docs/ENGINEERING.md` (integer minor/micro units for all new monetary fields while keeping backward compatibility with legacy float fields). |

### P3 — Low Priority / Ongoing Notes

1. **Explicit `"strict": true` in `tsconfig.app.json` & `tsconfig.node.json`**: **Fixed** (added explicitly for editor/tooling clarity).
2. **Tracked legacy verification PNGs in `docs/` (`16` files `>= 1 MB`)**: Capped by `engineering-check.mjs` so bloat cannot grow; optional dedicated cleanup PR later.
3. **Stale legacy branches**: Confirm whether any historical `codex/release-*` remote branches hold unmerged work before pruning.
4. **Commit history hygiene**: Follow Conventional Commits documented in `docs/ENGINEERING.md`.

---

## 4. Attention (Cross-Model Verification Trail)

All cross-model runs are logged append-only in `.audit/decisions.tsv` (gitignored).

### Phase A — Initial Tooling & Core Baseline (`gpt-6-luna`, read-only sandbox)
- **Tooling Self-Review (3 rounds)**: Caught silent failure on shallow-clone monotonic `versionCode` check (fixed fail-closed + `fetch-depth: 0`), empty-allowlist fail-open in `auto-task-runner.mjs` (fixed fail-closed), and added `--check-untracked` for isolated worktrees.
- **Core Audit**: Caught `P2-1` non-atomic sell-check race in `holdingService.ts` and confirmed `P2-4` ESLint hooks rules & Android updater security.

### Phase B — Upgraded Flagship Review (`gpt-6.3-astra`, `high` reasoning, read-only sandbox)
After upgrading default Codex review model to `gpt-6.3-astra` (`high`), three independent adversarial rounds with live read-only `fake-indexeddb` & git reproductions surfaced and eliminated deep edge-case defects:

- **Round 1** (`.audit/p1p2-codex-astra-r1.json` — `FAIL`, 4 P0 + 9 P1):
  - Caught cross-date concurrent sell overselling, concurrent `deleteHolding`/`addHoldingTxn` orphan creation, incomplete `importData` validation (dates/holdings/txns/`planTargets`), missing Node/build/`cap sync` in Android CI job, `.gitignore` `node_modules/` missing symlink, `validateReviewVerdict` accepting `PASS` with `FAIL`/`UNVERIFIED` criteria, `parseTaskBrief` allowing omission of mandatory gates, executor commits bypassing `getWorktreeChangedFiles`, `--max-rounds` cap of 5 vs 3, non-atomic `release-bump` writes, and non-`+1` explicit build jumps.
  - **All 13 items fixed and covered by unit tests.**
- **Round 2** (`.audit/p1p2-codex-astra-r2.json` — `FAIL`, 4 P0 + 5 P1; 7/12 criteria passed):
  - Caught same-day comparator divergence between `assertHoldingTimelineValid` and `analyzeHoldingPosition`, input spreading overwriting validated `accountId`/`holdingId`/`id`/`createdAt`, `balanceSnapshot` bypassing unit holding validation, nonnumeric `cashBalance`/`pricePerGram`/`deltaGrams`/`deltaAmount` producing `NaN`, contradictory `exchangeRates` ID vs `base`/`quote` direction, `.gitignore` hiding tampered `node_modules` symlinks from `ls-files`, git rename detection hiding forbidden source deletions, `getPreviousReleaseVersionCode` selecting newer tags on historical checks, and persistent I/O failures truncating manifests during `release-bump`.
  - **All 9 items fixed (including shared `compareHoldingTxnsChronologically`, POSIX staging + backup-rename `release-bump`, `--no-renames -z` diffing, and independent symlink verification) and covered by unit tests.**
- **Round 3** (`.audit/p1p2-codex-astra-r3.json` — `FAIL`, **0 P0**, 6 edge-case P1 + 2 P2; 7/11 criteria passed):
  - Caught unrecognized `holding.mode` bypassing snapshot mode validation, orphan/cross-account `priceMonitors` in JSON restore, `Number.MAX_SAFE_INTEGER` `createdAt` collision, force-staged `node_modules` symlink filtered out of tracked diff, Git `core.quotePath` hiding non-ASCII `.apk`/`.jks` filenames in `checkRepoHygiene`, Android/iOS baseline build mismatch in `release-bump`, comment-skip masking `// eslint-disable` / `// @ts-ignore` in `checkStorageAndSecurity`, and same-file duplicate JSON keys in `checkI18nIntegrity`.
  - **All 8 items (6 P1 + 2 P2) fixed directly after Round 3 and locked down with explicit regression tests across `scripts/auditFixesP2.test.ts` and `scripts/engineeringWorkflow.test.ts`, followed by a complete clean run of all deterministic web, engineering, iOS, and Android checks.**
