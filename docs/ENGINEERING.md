# Fortuna Engineering Development & Version Management Standard

> Single source of truth for day-to-day development, multi-agent automation, quality gates, and SemVer releases in Fortuna.
> Designed around the principle **"Built for Agents, Controlled by Humans"**: rules that can be enforced by architecture, types, lint, tests, or scripts must be enforced automatically rather than left as prose.

---

## 1. Core Engineering Principles

1. **Deterministic Guardrails Over Prose**
   - When the same mistake happens twice, elevate the fix to the highest enforceable layer (in strict priority order):
     1. **Architecture** — single source of truth, remove dead paths agents might copy.
     2. **Types & Lint** — make invalid states unrepresentable; keep `strict` TypeScript and clean ESLint.
     3. **Automated Scripts & CI** — run the exact same command locally and in GitHub Actions (`npm run check:engineering`).
     4. **Behavior Tests** — verify real user/financial invariants (red-green), not private implementation details.
     5. **Docs** — reserved only for judgment calls that cannot be statically or dynamically verified.
2. **Verify Real Artifacts Before Claiming Done**
   - Never claim "tests pass", "build succeeds", or "fixed" without running the real command against the current tree and citing concrete output.
   - Evidence levels:
     - **L1** Statement only (unacceptable)
     - **L2** `file:line` pointer
     - **L3** Step-by-step path proof
     - **L4** Real command / test / script execution (minimum bar for code changes)
     - **L5** Live app / simulator / signed APK verification (required for release-critical mobile behavior)
3. **Minimal Blast Radius**
   - Every task runs with an explicit file allowlist and forbidden scope. No drive-by refactors, no hidden dependency additions, no silently weakened assertions.
4. **Cross-Model Separation for Non-Trivial Changes**
   - The agent that writes code must not be the sole reviewer of that code. Use a separate session and preferably a different model family (see [`docs/MULTI_AGENT_WORKFLOW.md`](./MULTI_AGENT_WORKFLOW.md)).

---

## 2. Rule ↔ Enforcer Matrix

| Engineering Rule | Enforcement Layer | Exact Enforcer / Command |
| --- | --- | --- |
| TypeScript strictness, no `any`, no `@ts-ignore` / `eslint-disable` | Type + Lint + Script + CI | `npm run build` (`tsc -b`), `npm run lint`, `npm run check:engineering` |
| All business data persisted in Dexie (no `localStorage` in `src/`) | Script + CI | `npm run check:engineering` (`storage-security-guard`) |
| No unsafe dynamic execution (`eval`, `new Function`, `dangerouslySetInnerHTML`, `innerHTML`) | Script + CI | `npm run check:engineering` (`storage-security-guard`) |
| Bilingual `zh`/`en` parity and zero missing static `t()` keys | AST Script + CI | `npm run check:engineering` (`i18n-integrity`) |
| No new duplicate i18n keys shadowing earlier bundles | AST Script + CI (ratchet) | `npm run check:engineering` (`i18n-integrity`, baseline cap enforced) |
| Money precision discipline: new ledger/plan/dividend fields use integer minor units (`*Minor` / `*Micros`); legacy float fields (`Record.amount`, `HoldingTxn.price`/`fee`) stay backward-compatible and tested | Architecture + Unit Tests | `npm test` (1,000+ financial/backup/dividend invariant tests) |
| Theme background `#06080f` & Android `allowBackup="false"` | Script + CI | `npm run check:engineering` (`theme-config-guard`) |
| Version & build number consistency across Web / Android / iOS / lockfile | Script + Release CI | `npm run check:engineering` (`version-sync`), `npm run release:bump` |
| Release tag matches `package.json`, native manifests, `CHANGELOG.md`, and `release/github/vX.Y.Z.md` | Release CI + Script | `node scripts/engineering-check.mjs --tag vX.Y.Z` |
| Native Web assets synced after web builds | Script + CI | `npm run release:web`, `npm run release:ios`, `npm run check:engineering -- --check-native-sync` |
| No tracked APKs, keystores, `.DS_Store`, or local agent scratch files | `.gitignore` + Script + CI | `npm run check:engineering` (`repo-hygiene`) |
| Android updater & download security tests | Gradle + CI | `cd android && ./gradlew testDebugUnitTest` |

---

## 3. Git, Branching, and Worktree Hygiene

### Branch Conventions
- `main` is always releasable and must stay green on Web, Android unit tests, and iOS readiness checks.
- Every feature, fix, or automated agent task runs on an isolated branch in a separate worktree:
  - `feat/<short-slug>` — new user-facing capability
  - `fix/<short-slug>` — bug fix or regression fix
  - `refactor/<short-slug>` — structural cleanup with no behavior change
  - `chore/<short-slug>` — tooling, CI, docs, dependencies
  - `agent/<short-slug>` — autonomous pipeline execution branch
- Worktrees live in `.worktrees/<slug>` (gitignored) or are managed by Orca (`orca worktree create`).
- **Never** force-push `main`. **Never** delete uncommitted/untracked files without explicit human approval.
- Prune stale worktrees (`git worktree prune`) and delete merged feature branches after integration.

### Commit Message Convention (Conventional Commits)
Format: `<type>(<scope>): <concise imperative summary>`
- Allowed types: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `ci`, `chore`, `build`.
- Examples:
  - `feat(fees): separate stock and ETF commission rates and minimum commissions`
  - `fix(dividend-ai): handle SSE disconnects and classify network errors`
  - `chore(release): release 3.8.2 (build 69)`
- Avoid embedding version numbers inside ordinary feature commits (e.g., avoid `... in 3.7.0`); version ownership belongs to release commits and tags.

### Artifact & Repo Bloat Policy
- **Do not commit** `.apk` binaries, keystores, `.DS_Store`, temporary screenshots, emulator dumps, or `release-verification.json` files into `docs/` or `release/`.
- Only intentional store/README documentation assets belong in `docs/screenshots/` and `release/play-store/assets/`.
- Ephemeral verification logs, review journals, and plans live in `.plan/` and `.audit/` (both gitignored) or CI workflow artifacts.

---

## 4. Version Management & Release Pipeline

### Semantic Versioning (`MAJOR.MINOR.PATCH`)
- **MAJOR (`X.0.0`)**: Architecture-level overhaul, breaking backup/data migration, or milestone release.
- **MINOR (`x.Y.0`)**: Backward-compatible new features or meaningful UX upgrades.
- **PATCH (`x.y.Z`)**: Bug fixes, stability/security hardening, small refinements.
- **Monotonic Native Build Numbers**: Android `versionCode` (`android/app/build.gradle`) and iOS `CURRENT_PROJECT_VERSION` (`ios/App/App.xcodeproj/project.pbxproj`) **must stay equal and strictly increase by +1 on every formal release**. Never reset or decrease build numbers.
- **No Unverified Tags**: Never tag an unverified intermediate commit. Tags must match `^v[0-9]+\.[0-9]+\.[0-9]+$`.

### Standard Release Procedure (Single-Command Bump + Preflight)
1. Ensure working tree is clean on `main` and all PRs are merged.
2. Bump versions atomically across all manifests and scaffold release notes:
   ```bash
   npm run release:bump -- patch --dry-run   # preview changes first
   npm run release:bump -- patch             # or minor | major | X.Y.Z
   ```
3. Fill in the user-facing summary in both:
   - `CHANGELOG.md` under `## [X.Y.Z] - YYYY-MM-DD`
   - `release/github/vX.Y.Z.md`
4. Run full local verification & native sync:
   ```bash
   npm test
   npm run lint
   npm run build
   npx cap sync android
   npx cap sync ios
   npm run ios:verify
   node scripts/engineering-check.mjs --tag vX.Y.Z --check-native-sync
   JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" bash -c 'cd android && ./gradlew testDebugUnitTest --console=plain'
   ```
5. Commit the release prep (`chore(release): release X.Y.Z (build N)`), create annotated tag `git tag -a vX.Y.Z -m "Fortuna X.Y.Z"`, push `main` and tag `vX.Y.Z`.
6. GitHub Actions `Android APK Release` automatically re-verifies `--tag vX.Y.Z`, runs tests, signs the APK with the permanent release keystore, verifies the SHA-256 signing certificate, and publishes the GitHub Release using `release/github/vX.Y.Z.md`.

---

## 5. Quality & Maintainability Thresholds

- **Tests**: Every bug fix includes a regression test proving the bug fails before the fix and passes after. All tests run under `npm test` (`node --test scripts/*.test.ts`).
- **Component & Module Size**: Keep new files under ~400 lines; when touching oversized legacy files (e.g., `PlanPage.tsx`, `DividendPage.tsx`, `PortfolioPanel.tsx`, `SettingsPage.tsx`, `db.ts`), extract cohesive hooks/subcomponents/pure helpers rather than adding more lines inline.
- **React Hooks Hygiene**: Do not add new `react-hooks/exhaustive-deps`, `react-hooks/set-state-in-effect`, or `react-hooks/static-components` violations; gradually burn down legacy occurrences so those ESLint rules can be re-enabled as errors.
- **Privacy & Security**:
  - Financial records remain local-first (IndexedDB/Dexie).
  - External quote/AI calls must send minimum required public identifiers or explicitly user-authorized data; never log secrets or API keys.
  - Android `allowBackup="false"`, FileProvider scoped to cache only, updater strictly validates repository owner, HTTPS host, package ID, version, and SHA-256 signing cert.
