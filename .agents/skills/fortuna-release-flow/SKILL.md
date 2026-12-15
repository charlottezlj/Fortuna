---
name: fortuna-release-flow
description: Use when preparing, verifying, bumping, tagging, or troubleshooting a Fortuna SemVer release across Web, Android, iOS, CHANGELOG.md, and GitHub Releases.
---

# Fortuna Release & Version Management Flow

Follow this runbook for every formal Fortuna release. Never skip version sync or pre-tag verification.

## Version Rules
- Standard SemVer (`MAJOR.MINOR.PATCH`):
  - `MAJOR`: architecture overhaul or milestone breaking migration
  - `MINOR`: new user-facing features or meaningful UX upgrades
  - `PATCH`: bug fixes, stability/security hardening, small refinements
- Android `versionCode` and iOS `CURRENT_PROJECT_VERSION` must stay equal and monotonically increase by `+1` on every formal release. Never reset or decrease.
- Never tag an unverified intermediate commit.

## Step-by-Step Release Checklist

1. **Confirm clean `main` baseline**:
   ```bash
   git status -sb
   git branch --show-current
   ```
   Ensure branch is `main` and no unintended modifications exist.

2. **Preview and execute atomic version bump**:
   ```bash
   npm run release:bump -- <patch|minor|major|X.Y.Z> --dry-run
   npm run release:bump -- <patch|minor|major|X.Y.Z>
   ```
   This updates `package.json`, `package-lock.json`, `android/app/build.gradle`, `ios/App/App.xcodeproj/project.pbxproj`, scaffolds `release/github/vX.Y.Z.md`, and adds a section in `CHANGELOG.md`.

3. **Write accurate bilingual/user-facing release notes**:
   - Complete `CHANGELOG.md` under `## [X.Y.Z] - YYYY-MM-DD`.
   - Complete `release/github/vX.Y.Z.md` (include `versionCode N` and in-place upgrade note).

4. **Run full verification & native sync**:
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

5. **Independent cross-model check on release diff**:
   ```bash
   npm run review:cross -- --uncommitted --reviewer codex
   ```

6. **Commit and tag (only after human confirmation to publish)**:
   ```bash
   git add package.json package-lock.json android/app/build.gradle ios/App/App.xcodeproj/project.pbxproj CHANGELOG.md release/github/vX.Y.Z.md
   git commit -m "chore(release): release X.Y.Z (build N)"
   git tag -a vX.Y.Z -m "Fortuna X.Y.Z"
   ```
   Push `main` and `vX.Y.Z` only when the user asks to release. Verify GitHub Actions `Android APK Release` and `iOS Release Readiness` both finish green.
