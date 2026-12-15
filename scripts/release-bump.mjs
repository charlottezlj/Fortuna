import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { readProjectVersions, syncProjectVersions, validateMarketingVersion } from './ios-release.mjs';
import { parseAndroidGradleVersions } from './engineering-check.mjs';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export function computeNextVersion(currentVersion, bumpOrVersion) {
  validateMarketingVersion(currentVersion);
  const [major, minor, patch] = currentVersion.split('.').map(Number);

  if (bumpOrVersion === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (bumpOrVersion === 'minor') return `${major}.${minor + 1}.0`;
  if (bumpOrVersion === 'major') return `${major + 1}.0.0`;

  validateMarketingVersion(bumpOrVersion);
  const [nMaj, nMin, nPat] = bumpOrVersion.split('.').map(Number);
  const isGreater = nMaj > major
    || (nMaj === major && nMin > minor)
    || (nMaj === major && nMin === minor && nPat > patch);
  if (!isGreater) {
    throw new Error(`Target version ${bumpOrVersion} must be strictly greater than current version ${currentVersion}`);
  }
  return bumpOrVersion;
}

export function updateAndroidGradleText(gradleText, nextVersion, nextBuildNumber) {
  validateMarketingVersion(nextVersion);
  if (!Number.isInteger(nextBuildNumber) || nextBuildNumber < 1) {
    throw new Error(`Android versionCode must be a positive integer; received ${nextBuildNumber}`);
  }
  const current = parseAndroidGradleVersions(gradleText);
  if (current.versionName === null || current.versionCode === null) {
    throw new Error('Could not locate versionName and versionCode in android/app/build.gradle');
  }
  return gradleText
    .replace(/^(\s*versionCode\s+)\d+/m, `$1${nextBuildNumber}`)
    .replace(/^(\s*versionName\s+)"[^"]+"/m, `$1"${nextVersion}"`);
}

export function insertChangelogSection(changelogText, nextVersion, dateIso) {
  const headerRe = new RegExp(`^## \\[${nextVersion.replaceAll('.', '\\.')}\\]`, 'm');
  if (headerRe.test(changelogText)) return changelogText;

  const section = `## [${nextVersion}] - ${dateIso}\n\n- TODO: 总结本版本面向用户的核心变更。\n\n`;
  const unreleasedMatch = changelogText.match(/^## \[Unreleased\]\s*\n+/m);
  if (unreleasedMatch && unreleasedMatch.index !== undefined) {
    const insertAt = unreleasedMatch.index + unreleasedMatch[0].length;
    return `${changelogText.slice(0, insertAt)}${section}${changelogText.slice(insertAt)}`;
  }
  return `${changelogText.trimEnd()}\n\n${section}`;
}

export function buildGitHubReleaseNoteTemplate(nextVersion, nextBuildNumber) {
  return [
    `## Fortuna ${nextVersion}`,
    '',
    'TODO: 一句话概括本次正式发布的核心变更。',
    '',
    '### 更新内容',
    '- **TODO**：补充用户可感知的新增功能或修复内容。',
    '',
    '### 安装说明',
    `- 沿用既有正式签名证书与包名（\`versionCode ${nextBuildNumber}\`），可直接覆盖更新，保留全部本地数据。`,
    '',
  ].join('\n');
}

export function bumpReleaseFiles(rootDir, bumpOrVersion, options = {}) {
  const {
    dryRun = false,
    explicitBuild = null,
    skipNotes = false,
    today = new Date().toISOString().slice(0, 10),
    writeFileFn = null,
    fsOps = {},
  } = options;

  const fsImpl = {
    existsSync: fsOps.existsSync ?? existsSync,
    mkdirSync: fsOps.mkdirSync ?? mkdirSync,
    readFileSync: fsOps.readFileSync ?? readFileSync,
    writeFileSync: fsOps.writeFileSync ?? writeFileFn ?? ((filePath, content) => writeFileSync(filePath, content, 'utf8')),
    renameSync: fsOps.renameSync ?? renameSync,
    rmSync: fsOps.rmSync ?? rmSync,
  };

  const pkgPath = join(rootDir, 'package.json');
  const lockPath = join(rootDir, 'package-lock.json');
  const gradlePath = join(rootDir, 'android/app/build.gradle');
  const pbxprojPath = join(rootDir, 'ios/App/App.xcodeproj/project.pbxproj');
  const changelogPath = join(rootDir, 'CHANGELOG.md');

  const pkgRaw = fsImpl.readFileSync(pkgPath, 'utf8');
  const pkg = JSON.parse(pkgRaw);
  const currentVersion = pkg.version;
  const nextVersion = computeNextVersion(currentVersion, bumpOrVersion);

  const gradleRaw = fsImpl.readFileSync(gradlePath, 'utf8');
  const currentGradle = parseAndroidGradleVersions(gradleRaw);
  if (currentGradle.versionCode === null) {
    throw new Error('Could not read current versionCode from android/app/build.gradle');
  }

  const pbxRaw = fsImpl.readFileSync(pbxprojPath, 'utf8');
  const currentIos = readProjectVersions(pbxRaw);
  if (currentIos.buildNumbers.length !== 1 || !/^\d+$/.test(currentIos.buildNumbers[0])) {
    throw new Error(
      `iOS CURRENT_PROJECT_VERSION (${currentIos.buildNumbers.join(', ') || 'missing'}) is missing or inconsistent`,
    );
  }
  const currentIosBuild = Number(currentIos.buildNumbers[0]);
  if (currentIosBuild !== currentGradle.versionCode) {
    throw new Error(
      `Android versionCode (${currentGradle.versionCode}) and iOS CURRENT_PROJECT_VERSION (${currentIosBuild}) are out of sync; reconcile them before bumping`,
    );
  }

  const expectedBuild = currentGradle.versionCode + 1;
  const nextBuild = explicitBuild !== null ? Number(explicitBuild) : expectedBuild;
  if (!Number.isInteger(nextBuild) || nextBuild !== expectedBuild) {
    throw new Error(
      `Next build number (${nextBuild}) must increment by exactly +1 from current (${currentGradle.versionCode} -> ${expectedBuild})`,
    );
  }

  const plannedWrites = [];

  const nextPkg = `${JSON.stringify({ ...pkg, version: nextVersion }, null, 2)}\n`;
  plannedWrites.push({ path: 'package.json', content: nextPkg });

  if (fsImpl.existsSync(lockPath)) {
    const lock = JSON.parse(fsImpl.readFileSync(lockPath, 'utf8'));
    lock.version = nextVersion;
    if (lock.packages?.['']) lock.packages[''].version = nextVersion;
    plannedWrites.push({ path: 'package-lock.json', content: `${JSON.stringify(lock, null, 2)}\n` });
  }

  const nextGradle = updateAndroidGradleText(gradleRaw, nextVersion, nextBuild);
  plannedWrites.push({ path: 'android/app/build.gradle', content: nextGradle });

  const nextPbx = syncProjectVersions(pbxRaw, nextVersion, nextBuild);
  plannedWrites.push({ path: 'ios/App/App.xcodeproj/project.pbxproj', content: nextPbx });

  if (!skipNotes) {
    const releaseNoteRel = `release/github/v${nextVersion}.md`;
    if (!fsImpl.existsSync(join(rootDir, releaseNoteRel))) {
      plannedWrites.push({
        path: releaseNoteRel,
        content: buildGitHubReleaseNoteTemplate(nextVersion, nextBuild),
      });
    }
    if (fsImpl.existsSync(changelogPath)) {
      const currentChangelog = fsImpl.readFileSync(changelogPath, 'utf8');
      const nextChangelog = insertChangelogSection(currentChangelog, nextVersion, today);
      if (nextChangelog !== currentChangelog) {
        plannedWrites.push({ path: 'CHANGELOG.md', content: nextChangelog });
      }
    }
  }

  if (!dryRun) {
    const txId = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const entries = plannedWrites.map((item, idx) => {
      const abs = join(rootDir, item.path);
      return {
        path: item.path,
        abs,
        content: item.content,
        existed: fsImpl.existsSync(abs),
        stagedPath: `${abs}.release-bump-stage-${txId}-${idx}.tmp`,
        backupPath: `${abs}.release-bump-bak-${txId}-${idx}`,
        staged: false,
        backedUp: false,
        liveReplaced: false,
      };
    });

    // Phase 1: Write all complete replacement contents to same-directory temp files
    // before touching any live manifest. Persistent write failures leave live files untouched.
    try {
      for (const entry of entries) {
        fsImpl.mkdirSync(resolve(entry.abs, '..'), { recursive: true });
        entry.staged = true;
        fsImpl.writeFileSync(entry.stagedPath, entry.content, 'utf8');
      }
    } catch (stageError) {
      const cleanupErrors = [];
      for (const entry of entries) {
        if (!entry.staged) continue;
        try {
          fsImpl.rmSync(entry.stagedPath, { force: true });
        } catch (cleanupErr) {
          cleanupErrors.push(`${entry.stagedPath}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
        }
      }
      if (cleanupErrors.length > 0) {
        throw new Error(
          `Release staging failed (${stageError instanceof Error ? stageError.message : String(stageError)}); staging cleanup errors: ${cleanupErrors.join('; ')}`,
          { cause: stageError },
        );
      }
      throw stageError;
    }

    // Phase 2: Preserve originals via same-filesystem backup renames and swap staged files live.
    const swapped = [];
    try {
      for (const entry of entries) {
        swapped.push(entry);
        if (entry.existed) {
          fsImpl.renameSync(entry.abs, entry.backupPath);
          entry.backedUp = true;
        }
        fsImpl.renameSync(entry.stagedPath, entry.abs);
        entry.staged = false;
        entry.liveReplaced = true;
      }
    } catch (swapError) {
      const rollbackErrors = [];
      const retainedBackups = [];
      for (const entry of [...swapped].reverse()) {
        try {
          if (entry.liveReplaced) {
            if (entry.existed && entry.backedUp) {
              fsImpl.renameSync(entry.backupPath, entry.abs);
              entry.backedUp = false;
            } else {
              fsImpl.rmSync(entry.abs, { force: true });
            }
            entry.liveReplaced = false;
          } else if (entry.existed && entry.backedUp) {
            fsImpl.renameSync(entry.backupPath, entry.abs);
            entry.backedUp = false;
          }
        } catch (rbErr) {
          if (entry.backedUp) retainedBackups.push(entry.backupPath);
          rollbackErrors.push(`${entry.path}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
        }
      }
      // Clean up any staged files not yet renamed live; never delete backups that failed restoration.
      for (const entry of entries) {
        if (!entry.staged) continue;
        try {
          fsImpl.rmSync(entry.stagedPath, { force: true });
        } catch (cleanupErr) {
          rollbackErrors.push(`cleanup ${entry.stagedPath}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new Error(
          `Release commit failed (${swapError instanceof Error ? swapError.message : String(swapError)}); `
          + `rollback failed (${rollbackErrors.join('; ')}); `
          + `retained recovery backups: ${retainedBackups.join(', ') || 'none'}`,
          { cause: swapError },
        );
      }
      throw swapError;
    }

    // Phase 3: Remove backup files only after every manifest has been swapped live.
    for (const entry of entries) {
      if (entry.backedUp) {
        fsImpl.rmSync(entry.backupPath, { force: true });
      }
    }
  }

  return {
    previousVersion: currentVersion,
    nextVersion,
    previousBuild: currentGradle.versionCode,
    nextBuild,
    tag: `v${nextVersion}`,
    dryRun,
    updatedFiles: plannedWrites.map(w => w.path),
  };
}

function parseCliArgs(argv) {
  let target = null;
  let dryRun = false;
  let explicitBuild = null;
  let skipNotes = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--skip-notes') skipNotes = true;
    else if (arg === '--build') {
      explicitBuild = Number(argv[++i]);
      if (!Number.isInteger(explicitBuild) || explicitBuild < 1) {
        throw new Error('--build requires a positive integer');
      }
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/release-bump.mjs <patch|minor|major|X.Y.Z> [--build N] [--dry-run] [--skip-notes]\n',
      );
      process.exit(0);
    } else if (!arg.startsWith('-') && !target) {
      target = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!target) {
    throw new Error('Missing release target: pass patch, minor, major, or an explicit X.Y.Z version');
  }
  return { target, dryRun, explicitBuild, skipNotes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = bumpReleaseFiles(DEFAULT_ROOT, opts.target, opts);
  process.stdout.write(
    `${result.dryRun ? '[DRY RUN] ' : ''}Fortuna ${result.previousVersion} (build ${result.previousBuild}) -> ${result.nextVersion} (build ${result.nextBuild})\n`,
  );
  for (const f of result.updatedFiles) {
    process.stdout.write(`  - ${f}\n`);
  }
  if (!result.dryRun) {
    process.stdout.write(
      `\nNext steps:\n  1. Edit CHANGELOG.md and release/github/${result.tag}.md\n  2. Run npm test && npm run lint && npm run build && npx cap sync android && npx cap sync ios\n  3. Verify with: node scripts/engineering-check.mjs --tag ${result.tag} --check-native-sync\n`,
    );
  }
}
