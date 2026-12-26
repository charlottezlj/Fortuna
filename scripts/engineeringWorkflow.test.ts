import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkI18nIntegrity,
  checkReleaseNotes,
  checkRepoHygiene,
  checkStorageAndSecurity,
  checkThemeAndNativeConfig,
  checkVersionSync,
  getPreviousReleaseVersionCode,
  parseAndroidGradleVersions,
} from './engineering-check.mjs';
import {
  bumpReleaseFiles,
  computeNextVersion,
  insertChangelogSection,
  updateAndroidGradleText,
} from './release-bump.mjs';
import {
  buildReviewPrompt,
  extractJsonObject,
  parseAcceptanceCriteria,
  sanitizeTsvCell,
  validateReviewVerdict,
} from './cross-review.mjs';
import {
  MANDATORY_ACCEPTANCE_COMMANDS,
  checkChangedFilesAgainstPolicy,
  getWorktreeChangedFiles,
  parseCliArgs,
  parseTaskBrief,
} from './auto-task-runner.mjs';

function createFixtureRepo(version = '3.8.1', build = 68) {
  const dir = mkdtempSync(join(tmpdir(), 'fortuna-eng-test-'));
  mkdirSync(join(dir, 'android/app/src/main'), { recursive: true });
  mkdirSync(join(dir, 'ios/App/App.xcodeproj'), { recursive: true });
  mkdirSync(join(dir, 'release/github'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fortuna-wealth-tracker', version }, null, 2));
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({ name: 'fortuna-wealth-tracker', version, packages: { '': { version } } }, null, 2),
  );
  writeFileSync(
    join(dir, 'android/app/build.gradle'),
    `android {\n  defaultConfig {\n    versionCode ${build}\n    versionName "${version}"\n  }\n}\n`,
  );
  writeFileSync(
    join(dir, 'android/app/src/main/AndroidManifest.xml'),
    '<manifest><application android:allowBackup="false"></application></manifest>',
  );
  writeFileSync(
    join(dir, 'ios/App/App.xcodeproj/project.pbxproj'),
    [
      'CURRENT_PROJECT_VERSION = ' + build + ';',
      'MARKETING_VERSION = ' + version + ';',
      'CURRENT_PROJECT_VERSION = ' + build + ';',
      'MARKETING_VERSION = ' + version + ';',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'capacitor.config.ts'),
    `export default { android: { backgroundColor: '#06080f' }, ios: { backgroundColor: '#06080f' } };\n`,
  );
  writeFileSync(
    join(dir, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n## [${version}] - 2026-12-14\n\n- Initial fixture.\n`,
  );
  writeFileSync(join(dir, `release/github/v${version}.md`), `## Fortuna ${version}\n\nNotes.\n`);
  return dir;
}

test('version sync passes on synchronized manifests and fails on drift or non-monotonic build', () => {
  const dir = createFixtureRepo('3.8.1', 68);
  try {
    const ok = checkVersionSync(dir, { tag: 'v3.8.1', previousVersionCode: 67 });
    assert.equal(ok.status, 'pass');

    const badTag = checkVersionSync(dir, { tag: 'v3.8.2', previousVersionCode: 67 });
    assert.equal(badTag.status, 'fail');
    assert.match(badTag.message, /does not match package\.json/);

    const badMonotonic = checkVersionSync(dir, { tag: 'v3.8.1', previousVersionCode: 68, requireMonotonic: true });
    assert.equal(badMonotonic.status, 'fail');
    assert.match(badMonotonic.message, /exactly \+1/);

    // Multi-step build jump (+2) must also fail strict +1 monotonic check.
    const badJump = checkVersionSync(dir, { tag: 'v3.8.1', previousVersionCode: 66, requireMonotonic: true });
    assert.equal(badJump.status, 'fail');
    assert.match(badJump.message, /exactly \+1/);

    // Fail closed when requireMonotonic is enabled and previous release metadata is unavailable.
    const missingPrior = checkVersionSync(dir, { tag: 'v3.8.1', previousVersionCode: null, requireMonotonic: true });
    assert.equal(missingPrior.status, 'fail');
    assert.match(missingPrior.message, /Cannot verify monotonic versionCode/);

    const lookupError = checkVersionSync(dir, {
      tag: 'v3.8.1',
      previousVersionCode: null,
      requireMonotonic: true,
      monotonicLookupError: 'shallow clone missing tags',
    });
    assert.equal(lookupError.status, 'fail');
    assert.match(lookupError.message, /shallow clone missing tags/);

    writeFileSync(
      join(dir, 'android/app/build.gradle'),
      'android {\n  defaultConfig {\n    versionCode 69\n    versionName "3.8.1"\n  }\n}\n',
    );
    const badIosBuild = checkVersionSync(dir);
    assert.equal(badIosBuild.status, 'fail');
    assert.match(badIosBuild.message, /does not match Android versionCode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release notes check warns on dev check and fails strictly when tag is given', () => {
  const dir = createFixtureRepo('3.8.1', 68);
  try {
    assert.equal(checkReleaseNotes(dir, { tag: 'v3.8.1' }).status, 'pass');
    assert.equal(checkReleaseNotes(dir, { tag: 'v3.8.2' }).status, 'fail');
    writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n');
    assert.equal(checkReleaseNotes(dir).status, 'warn');
    assert.equal(checkReleaseNotes(dir, { tag: 'v3.8.1' }).status, 'fail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage, security, and typing guardrail catches forbidden patterns, suppression comments, and same-file duplicate locale keys', () => {
  const dir = createFixtureRepo();
  try {
    writeFileSync(join(dir, 'src/clean.ts'), '// localStorage and eval() in comment only\nexport const x = 1;\n');
    assert.equal(checkStorageAndSecurity(dir).status, 'pass');

    writeFileSync(
      join(dir, 'src/bad.ts'),
      [
        '// eslint-disable-next-line react-hooks/exhaustive-deps',
        '// @ts-ignore',
        '/* eslint-disable */',
        'export function f(v: any) { return localStorage.getItem(v); }',
      ].join('\n') + '\n',
    );
    const bad = checkStorageAndSecurity(dir);
    assert.equal(bad.status, 'fail');
    assert.ok(bad.evidence.some(e => e.includes('[localStorage]')));
    assert.ok(bad.evidence.some(e => e.includes('[ts-any]')));
    assert.ok(bad.evidence.some(e => e.includes('[ts-ignore]')));
    assert.ok(bad.evidence.filter(e => e.includes('[eslint-disable]')).length >= 2);

    // Same-file duplicate JSON keys in src/locales/zh.json must be caught.
    mkdirSync(join(dir, 'src/locales'), { recursive: true });
    writeFileSync(join(dir, 'src/locales/zh.json'), '{\n  "app_name": "甲",\n  "app_name": "乙"\n}\n', 'utf8');
    writeFileSync(join(dir, 'src/locales/en.json'), '{\n  "app_name": "A"\n}\n', 'utf8');
    const dupLocale = checkI18nIntegrity(dir, { maxDuplicates: 0 });
    assert.equal(dupLocale.status, 'fail');
    assert.match(dupLocale.message, /Duplicate i18n key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('theme/native guard and repo hygiene guard catch privacy regressions and non-ASCII forbidden artifacts', () => {
  const dir = createFixtureRepo();
  try {
    assert.equal(checkThemeAndNativeConfig(dir).status, 'pass');
    writeFileSync(
      join(dir, 'android/app/src/main/AndroidManifest.xml'),
      '<manifest><application android:allowBackup="true"></application></manifest>',
    );
    assert.equal(checkThemeAndNativeConfig(dir).status, 'fail');

    const hygieneBad = checkRepoHygiene(dir, {
      trackedFiles: ['src/App.tsx', 'Fortuna-latest-release.apk', '.worktrees/task/file.ts'],
    });
    assert.equal(hygieneBad.status, 'fail');
    assert.match(hygieneBad.message, /Forbidden tracked files/);

    // Real git repo with default core.quotePath=true must still catch non-ASCII APK & keystore files.
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'core.quotePath', 'true'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@fortuna.local'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Fortuna Test'], { cwd: dir, stdio: 'pipe' });
    writeFileSync(join(dir, '签名.jks'), 'secret', 'utf8');
    writeFileSync(join(dir, '测试.apk'), 'apk', 'utf8');
    execFileSync('git', ['add', '签名.jks'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'add non-ascii keystore'], { cwd: dir, stdio: 'pipe' });
    const nonAsciiTracked = checkRepoHygiene(dir);
    assert.equal(nonAsciiTracked.status, 'fail');
    assert.ok(nonAsciiTracked.message.includes('签名.jks [keystore-secret]'));
    const nonAsciiWithUntracked = checkRepoHygiene(dir, { includeUntracked: true });
    assert.equal(nonAsciiWithUntracked.status, 'fail');
    assert.ok(nonAsciiWithUntracked.message.includes('测试.apk [binary-apk]'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release bump atomically advances SemVer, Android/iOS builds, CHANGELOG, and GitHub notes', () => {
  assert.equal(computeNextVersion('3.8.1', 'patch'), '3.8.2');
  assert.equal(computeNextVersion('3.8.1', 'minor'), '3.9.0');
  assert.equal(computeNextVersion('3.8.1', 'major'), '4.0.0');
  assert.throws(() => computeNextVersion('3.8.1', '3.8.1'), /strictly greater/);

  const updatedGradle = updateAndroidGradleText('versionCode 68\nversionName "3.8.1"\n', '3.8.2', 69);
  assert.deepEqual(parseAndroidGradleVersions(updatedGradle), { versionName: '3.8.2', versionCode: 69 });

  const changelog = insertChangelogSection('# Changelog\n\n## [Unreleased]\n\n## [3.8.1] - 2026-12-14\n', '3.8.2', '2026-12-15');
  assert.match(changelog, /## \[Unreleased\]\n\n## \[3\.8\.2\] - 2026-12-15/);

  const dir = createFixtureRepo('3.8.1', 68);
  try {
    // Reject mismatched Android/iOS baseline build numbers (prevents decreasing iOS build).
    const origPbxBaseline = readFileSync(join(dir, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8');
    writeFileSync(
      join(dir, 'ios/App/App.xcodeproj/project.pbxproj'),
      origPbxBaseline.replaceAll('CURRENT_PROJECT_VERSION = 68;', 'CURRENT_PROJECT_VERSION = 70;'),
      'utf8',
    );
    assert.throws(
      () => bumpReleaseFiles(dir, 'patch', { dryRun: true }),
      /out of sync/i,
    );
    writeFileSync(join(dir, 'ios/App/App.xcodeproj/project.pbxproj'), origPbxBaseline, 'utf8');

    // Reject non-+1 explicit build number jump.
    assert.throws(
      () => bumpReleaseFiles(dir, 'patch', { dryRun: true, explicitBuild: 75 }),
      /exactly \+1/,
    );
    const explicitOk = bumpReleaseFiles(dir, 'patch', { dryRun: true, explicitBuild: 69 });
    assert.equal(explicitOk.nextBuild, 69);

    const dry = bumpReleaseFiles(dir, 'minor', { dryRun: true, today: '2026-12-15' });
    assert.equal(dry.nextVersion, '3.9.0');
    assert.equal(dry.nextBuild, 69);
    // Dry run must leave files untouched
    assert.equal(checkVersionSync(dir, { tag: 'v3.8.1' }).status, 'pass');

    // Persistent write EIO from the 3rd write onward (every subsequent write also fails)
    // must fail during staging and leave every live manifest byte-for-byte intact.
    const origPkg = readFileSync(join(dir, 'package.json'), 'utf8');
    const origLock = readFileSync(join(dir, 'package-lock.json'), 'utf8');
    const origGradle = readFileSync(join(dir, 'android/app/build.gradle'), 'utf8');
    const origPbx = readFileSync(join(dir, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8');
    const origChangelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
    let writeCount = 0;
    assert.throws(() => {
      bumpReleaseFiles(dir, 'minor', {
        dryRun: false,
        today: '2026-12-15',
        fsOps: {
          writeFileSync(filePath, content) {
            writeCount += 1;
            if (writeCount >= 3) {
              writeFileSync(filePath, 'PARTIAL_CORRUPT', 'utf8');
              throw new Error('simulated persistent EIO');
            }
            writeFileSync(filePath, content, 'utf8');
          },
        },
      });
    }, /simulated persistent EIO/);
    assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), origPkg);
    assert.equal(readFileSync(join(dir, 'package-lock.json'), 'utf8'), origLock);
    assert.equal(readFileSync(join(dir, 'android/app/build.gradle'), 'utf8'), origGradle);
    assert.equal(readFileSync(join(dir, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8'), origPbx);
    assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), origChangelog);
    assert.equal(existsSync(join(dir, 'release/github/v3.9.0.md')), false);
    assert.equal(readdirSync(dir).some(f => f.includes('.release-bump-')), false);

    // Mid-swap rename failure must restore already-swapped manifests via backup renames
    // and remove any newly swapped release note file.
    let renameCount = 0;
    assert.throws(() => {
      bumpReleaseFiles(dir, 'minor', {
        dryRun: false,
        today: '2026-12-15',
        fsOps: {
          renameSync(from, to) {
            renameCount += 1;
            if (renameCount === 5) throw new Error('simulated mid-swap EACCES');
            renameSync(from, to);
          },
        },
      });
    }, /simulated mid-swap EACCES/);
    assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), origPkg);
    assert.equal(readFileSync(join(dir, 'package-lock.json'), 'utf8'), origLock);
    assert.equal(readFileSync(join(dir, 'android/app/build.gradle'), 'utf8'), origGradle);
    assert.equal(readFileSync(join(dir, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8'), origPbx);
    assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), origChangelog);
    assert.equal(existsSync(join(dir, 'release/github/v3.9.0.md')), false);

    // When rollback itself fails during swap recovery, surface the failure AND keep backup recovery files.
    let doubleFailRenames = 0;
    assert.throws(() => {
      bumpReleaseFiles(dir, 'minor', {
        dryRun: false,
        today: '2026-12-15',
        fsOps: {
          renameSync(from, to) {
            doubleFailRenames += 1;
            if (doubleFailRenames >= 3) throw new Error('simulated double EIO on rename');
            renameSync(from, to);
          },
        },
      });
    }, /rollback failed.*retained recovery backups/i);
    const retainedBackups = readdirSync(dir).filter(f => f.includes('.release-bump-bak-'));
    assert.ok(retainedBackups.length >= 1, 'failed rollback must preserve recovery backup artifacts');
    // Restore package.json manually from the preserved recovery backup before continuing to the real bump test.
    const pkgBak = retainedBackups.find(f => f.startsWith('package.json.release-bump-bak-'));
    assert.ok(pkgBak);
    renameSync(join(dir, pkgBak), join(dir, 'package.json'));
    for (const leftover of readdirSync(dir).filter(f => f.includes('.release-bump-'))) {
      rmSync(join(dir, leftover), { force: true });
    }
    assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), origPkg);

    const real = bumpReleaseFiles(dir, 'minor', { dryRun: false, today: '2026-12-15' });
    assert.equal(real.tag, 'v3.9.0');
    assert.equal(checkVersionSync(dir, { tag: 'v3.9.0', previousVersionCode: 68, requireMonotonic: true }).status, 'pass');
    assert.equal(checkReleaseNotes(dir, { tag: 'v3.9.0' }).status, 'pass');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-review helpers sanitize TSV cells and reject inconsistent PASS verdicts', () => {
  assert.equal(sanitizeTsvCell('=SUM(A1:A2)\tline\nbreak'), "'=SUM(A1:A2) line break");
  assert.equal(sanitizeTsvCell('normal text'), 'normal text');

  const parsed = extractJsonObject('```json\n{"verdict":"PASS","summary":"ok","checked_criteria":[],"findings":[]}\n```');
  assert.throws(() => validateReviewVerdict(parsed), /empty checked_criteria/);
  const checked = [{ criterion: 'Check fees', status: 'PASS', evidence: 'fee test passed' }];
  const valid = { ...parsed, checked_criteria: checked };
  assert.equal(validateReviewVerdict(valid).verdict, 'PASS');
  assert.equal(validateReviewVerdict({ ...parsed, verdict: 'FAIL' }).verdict, 'FAIL');

  // Verify agy ({ status, response }) and droid ({ type, result }) CLI wrapper envelopes unwrap cleanly.
  assert.equal(
    validateReviewVerdict({
      status: 'SUCCESS',
      response: JSON.stringify({ ...valid, summary: 'agy ok' }),
    }).summary,
    'agy ok',
  );
  assert.equal(
    validateReviewVerdict({
      type: 'result',
      is_error: false,
      result: ['```json', JSON.stringify({ ...valid, summary: 'droid ok' }), '```'].join('\n'),
    }).summary,
    'droid ok',
  );
  assert.throws(
    () => validateReviewVerdict({ status: 'ERROR', error: 'quota exceeded' }),
    /Reviewer CLI reported error/,
  );

  assert.throws(
    () => validateReviewVerdict({
      verdict: 'PASS',
      summary: 'Contradictory pass',
      checked_criteria: [],
      findings: [{ severity: 'P1', category: 'correctness', file: 'src/a.ts', line: 1, title: 'Bug', proof: 'x', minimal_fix: 'y' }],
    }),
    /Inconsistent verdict/,
  );

  // PASS with any FAIL or UNVERIFIED criterion must be rejected.
  assert.throws(
    () => validateReviewVerdict({
      verdict: 'PASS',
      summary: 'Contradictory pass with failed criterion',
      checked_criteria: [{ criterion: 'Tests pass', status: 'FAIL', evidence: '1 test failed' }],
      findings: [],
    }),
    /Inconsistent verdict.*FAIL/,
  );
  assert.throws(
    () => validateReviewVerdict({
      verdict: 'PASS',
      summary: 'Contradictory pass with unverified criterion',
      checked_criteria: [{ criterion: 'Build runs', status: 'UNVERIFIED', evidence: 'not run' }],
      findings: [],
    }),
    /Inconsistent verdict.*UNVERIFIED/,
  );
  // Schema violations on criteria and findings must also be rejected.
  assert.throws(
    () => validateReviewVerdict({
      verdict: 'PASS',
      summary: 'Bad extra field',
      checked_criteria: [{ criterion: 'C1', status: 'PASS', evidence: 'ok', extra: 1 }],
      findings: [],
    }),
    /Unexpected checked_criteria field/,
  );
  assert.throws(
    () => validateReviewVerdict({
      verdict: 'FAIL',
      summary: 'Bad finding shape',
      checked_criteria: [],
      findings: [{ severity: 'P1', category: 'invalid-cat', file: 'a.ts', line: 1, title: 't', proof: 'p', minimal_fix: 'm' }],
    }),
    /Invalid finding entry/,
  );
});

test('PASS requires exact coverage of the task brief even through CLI wrappers', () => {
  const rubricText = [
    '# Task: Backup',
    '- Slug: backup',
    '- Allowed Paths: src/db.ts',
    '## Acceptance Criteria',
    '1. Preserve fees.',
    '### Invalid data',
    '- [ ] Reject malformed backups.',
    '## Acceptance Commands',
    '- npm test',
  ].join('\r\n');
  const expected = ['Preserve fees.', 'Reject malformed backups.'];
  assert.deepEqual(parseTaskBrief(rubricText).acceptanceCriteria, expected);
  assert.deepEqual(parseAcceptanceCriteria('## 验收标准\n- 甲\n* 乙'), ['甲', '乙']);
  assert.deepEqual(parseAcceptanceCriteria('1. A\n2. B'), ['A', 'B']);
  assert.throws(() => parseAcceptanceCriteria('## Acceptance Criteria\n## Goal'), /empty/i);
  assert.throws(() => parseAcceptanceCriteria('## Acceptance Criteria\n- A\n- A'), /duplicate/i);
  const prompt = buildReviewPrompt({ scopeLabel: 'fixture', rubricText, schemaText: '{}' });
  assert.ok(prompt.includes(JSON.stringify(expected)));

  const checked = expected.map(criterion => ({ criterion, status: 'PASS', evidence: 'backup test passed' }));
  const valid = { verdict: 'PASS', summary: 'Checked backup', checked_criteria: checked, findings: [] };
  assert.equal(validateReviewVerdict(valid, expected).verdict, 'PASS');
  for (const subset of [
    [checked[0]],
    [checked[0], checked[0]],
    [checked[0], { ...checked[1], criterion: 'Different' }],
    [...checked, checked[0]],
  ]) {
    const partial = { ...valid, checked_criteria: subset };
    assert.throws(() => validateReviewVerdict({ response: JSON.stringify(partial) }, expected), /coverage/);
  }
});

test('auto-task-runner parses Task Brief, enforces mandatory gates, max rounds, and worktree scope', () => {
  const brief = parseTaskBrief([
    '# Task: Improve fee validation',
    '- Slug: fee-validation',
    '- Base: main',
    '- Allowed Paths: src/lib/tradingFee.ts, scripts/*.test.ts',
    '- Forbidden Paths: package.json, android/**',
    '',
    '## Acceptance Commands',
    '- npm test',
    '- npm run lint',
    '- node --test scripts/tradingFee.test.ts',
  ].join('\n'));

  assert.equal(brief.slug, 'fee-validation');
  assert.deepEqual(brief.acceptanceCommands, [
    ...MANDATORY_ACCEPTANCE_COMMANDS,
    'node --test scripts/tradingFee.test.ts',
  ]);

  // Empty Acceptance Commands section still enforces all four mandatory gates.
  const emptyCmdsBrief = parseTaskBrief([
    '# Task: Empty commands',
    '- Slug: empty-cmds',
    '- Allowed Paths: src/a.ts',
    '',
    '## Acceptance Commands',
    '',
  ].join('\n'));
  assert.deepEqual(emptyCmdsBrief.acceptanceCommands, MANDATORY_ACCEPTANCE_COMMANDS);

  // Partial Acceptance Commands section cannot drop mandatory gates.
  const partialBrief = parseTaskBrief([
    '# Task: Partial commands',
    '- Slug: partial-cmds',
    '- Allowed Paths: src/a.ts',
    '',
    '## Acceptance Commands',
    '- npm test',
  ].join('\n'));
  assert.deepEqual(partialBrief.acceptanceCommands, MANDATORY_ACCEPTANCE_COMMANDS);

  // Malformed non-bullet entry in Acceptance Commands must throw.
  assert.throws(
    () => parseTaskBrief([
      '# Task: Bad commands',
      '- Slug: bad-cmds',
      '- Allowed Paths: src/a.ts',
      '',
      '## Acceptance Commands',
      'npm test',
    ].join('\n')),
    /Malformed Acceptance Commands/,
  );

  assert.deepEqual(
    checkChangedFilesAgainstPolicy(['src/lib/tradingFee.ts', 'scripts/tradingFee.test.ts'], brief),
    [],
  );
  const violations = checkChangedFilesAgainstPolicy(
    ['src/lib/tradingFee.ts', 'package.json', 'src/db.ts', 'android/app/build.gradle'],
    brief,
  );
  assert.equal(violations.length, 3);
  assert.ok(violations.some(v => v.includes('Forbidden path modified: package.json')));
  assert.ok(violations.some(v => v.includes('Out-of-whitelist path modified: src/db.ts')));

  // Fail closed when allowlist is empty.
  const emptyPolicyViolations = checkChangedFilesAgainstPolicy(['src/lib/tradingFee.ts'], { allowedPaths: [] });
  assert.equal(emptyPolicyViolations.length, 1);
  assert.match(emptyPolicyViolations[0], /allowlist is empty/);

  // CLI validation enforces --max-rounds between 1 and 3.
  assert.equal(parseCliArgs(['--task-file', 'brief.md', '--max-rounds', '1']).maxRounds, 1);
  assert.equal(parseCliArgs(['--task-file', 'brief.md', '--max-rounds', '3']).maxRounds, 3);
  assert.throws(() => parseCliArgs(['--task-file', 'brief.md', '--max-rounds', '4']), /between 1 and 3/);
  assert.throws(() => parseCliArgs(['--task-file', 'brief.md', '--max-rounds', '5']), /between 1 and 3/);
  assert.throws(() => parseCliArgs(['--task-file', 'brief.md', '--max-rounds', '0']), /between 1 and 3/);
});

test('getPreviousReleaseVersionCode selects highest release strictly lower than target tag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fortuna-tag-history-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@fortuna.local'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Fortuna Test'], { cwd: dir, stdio: 'pipe' });
    mkdirSync(join(dir, 'android/app'), { recursive: true });

    const commitTag = (version, build) => {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fortuna', version }), 'utf8');
      writeFileSync(
        join(dir, 'android/app/build.gradle'),
        `android {\n  defaultConfig {\n    versionCode ${build}\n    versionName "${version}"\n  }\n}\n`,
        'utf8',
      );
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', `release v${version}`], { cwd: dir, stdio: 'pipe' });
      execFileSync('git', ['tag', `v${version}`], { cwd: dir, stdio: 'pipe' });
    };

    commitTag('3.7.1', 66);
    commitTag('3.8.0', 67);
    commitTag('3.8.1', 68);

    // Historical target v3.8.0 must select v3.7.1 (66), never newer v3.8.1 (68).
    assert.deepEqual(getPreviousReleaseVersionCode(dir, 'v3.8.0'), {
      previousTag: 'v3.7.1',
      previousVersionCode: 66,
      error: null,
    });
    assert.deepEqual(getPreviousReleaseVersionCode(dir, 'v3.8.1'), {
      previousTag: 'v3.8.0',
      previousVersionCode: 67,
      error: null,
    });
    assert.deepEqual(getPreviousReleaseVersionCode(dir, 'v3.8.2'), {
      previousTag: 'v3.8.1',
      previousVersionCode: 68,
      error: null,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-task-runner verifies runner node_modules symlink under real ignore rule and catches renames & commits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fortuna-wt-test-'));
  const fakeModules = mkdtempSync(join(tmpdir(), 'fortuna-nm-target-'));
  const otherModules = mkdtempSync(join(tmpdir(), 'fortuna-nm-other-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@fortuna.local'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Fortuna Test'], { cwd: dir, stdio: 'pipe' });
    // Use the exact real .gitignore rule (without trailing slash).
    writeFileSync(join(dir, '.gitignore'), 'node_modules\n', 'utf8');
    writeFileSync(join(dir, 'package.json'), '{"version":"3.8.1"}\n', 'utf8');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/allowed.ts'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    // Verified runner-created node_modules symlink must NOT appear as an out-of-whitelist change.
    symlinkSync(fakeModules, join(dir, 'node_modules'));
    writeFileSync(join(dir, 'src/allowed.ts'), 'export const a = 2;\n', 'utf8');
    assert.deepEqual(
      getWorktreeChangedFiles(dir, { baseCommit, linkedNodeModulesTarget: fakeModules }),
      ['src/allowed.ts'],
    );
    // Retargeted symlink MUST be caught even though .gitignore ignores node_modules.
    rmSync(join(dir, 'node_modules'), { force: true });
    symlinkSync(otherModules, join(dir, 'node_modules'));
    assert.deepEqual(
      getWorktreeChangedFiles(dir, { baseCommit, linkedNodeModulesTarget: fakeModules }),
      ['node_modules', 'src/allowed.ts'],
    );
    // Missing or directory-replaced node_modules MUST also be caught.
    rmSync(join(dir, 'node_modules'), { force: true });
    assert.deepEqual(
      getWorktreeChangedFiles(dir, { baseCommit, linkedNodeModulesTarget: fakeModules }),
      ['node_modules', 'src/allowed.ts'],
    );
    mkdirSync(join(dir, 'node_modules'));
    assert.deepEqual(
      getWorktreeChangedFiles(dir, { baseCommit, linkedNodeModulesTarget: fakeModules }),
      ['node_modules', 'src/allowed.ts'],
    );
    rmSync(join(dir, 'node_modules'), { recursive: true, force: true });
    symlinkSync(fakeModules, join(dir, 'node_modules'));

    // Force-staging the expected runner symlink must STILL be caught in tracked changes.
    execFileSync('git', ['add', '-f', 'node_modules'], { cwd: dir, stdio: 'pipe' });
    const stagedLinkChanged = getWorktreeChangedFiles(dir, { baseCommit, linkedNodeModulesTarget: fakeModules });
    assert.ok(stagedLinkChanged.includes('node_modules'), 'force-staged node_modules symlink must not be hidden');
    execFileSync('git', ['reset', '--hard', baseCommit], { cwd: dir, stdio: 'pipe' });
    symlinkSync(fakeModules, join(dir, 'node_modules'));

    // Staged rename from forbidden package.json into allowed src/ must still surface package.json.
    execFileSync('git', ['mv', 'package.json', 'src/allowed-moved.ts'], { cwd: dir, stdio: 'pipe' });
    const renamedChanged = getWorktreeChangedFiles(dir, { baseCommit, linkedNodeModulesTarget: fakeModules });
    assert.ok(renamedChanged.includes('package.json'), 'forbidden source path must remain visible on staged rename');
    assert.ok(renamedChanged.includes('src/allowed-moved.ts'));
    const renameViolations = checkChangedFilesAgainstPolicy(renamedChanged, {
      allowedPaths: ['src/**'],
      forbiddenPaths: ['package.json'],
    });
    assert.ok(renameViolations.some(v => v.includes('Forbidden path modified: package.json')));
    execFileSync('git', ['reset', '--hard', baseCommit], { cwd: dir, stdio: 'pipe' });

    // An executor commit modifying package.json must remain visible when diffing against baseCommit.
    writeFileSync(join(dir, 'package.json'), '{"version":"9.9.9"}\n', 'utf8');
    execFileSync('git', ['add', 'package.json'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'sneaky commit'], { cwd: dir, stdio: 'pipe' });
    const newHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    assert.notEqual(newHead, baseCommit);
    const changed = getWorktreeChangedFiles(dir, { baseCommit, linkedNodeModulesTarget: fakeModules });
    assert.ok(changed.includes('package.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeModules, { recursive: true, force: true });
    rmSync(otherModules, { recursive: true, force: true });
  }
});
