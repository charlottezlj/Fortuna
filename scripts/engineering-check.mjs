import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { readProjectVersions, verifyWebAssets } from './ios-release.mjs';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Baseline ratchets: existing tech debt is reported as warnings and cannot increase.
export const MAX_LEGACY_DUPLICATE_I18N_KEYS = 0;
export const MAX_LEGACY_TRACKED_LARGE_DOCS_FILES = 16;
export const LARGE_ASSET_THRESHOLD_BYTES = 1_000_000;

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const TAG_RE = /^v(\d+\.\d+\.\d+)$/;

function makeCheck(id, status, severity, message, evidence = []) {
  return { id, status, severity, message, evidence };
}

export function parseAndroidGradleVersions(gradleText) {
  const versionNameMatch = gradleText.match(/^\s*versionName\s+"([^"]+)"/m);
  const versionCodeMatch = gradleText.match(/^\s*versionCode\s+(\d+)/m);
  return {
    versionName: versionNameMatch ? versionNameMatch[1] : null,
    versionCode: versionCodeMatch ? Number(versionCodeMatch[1]) : null,
  };
}

export function checkVersionSync(
  rootDir,
  {
    tag = null,
    previousVersionCode = null,
    previousTag = null,
    requireMonotonic = false,
    monotonicLookupError = null,
  } = {},
) {
  const evidence = [];
  const errors = [];

  const pkgPath = join(rootDir, 'package.json');
  const lockPath = join(rootDir, 'package-lock.json');
  const gradlePath = join(rootDir, 'android/app/build.gradle');
  const pbxprojPath = join(rootDir, 'ios/App/App.xcodeproj/project.pbxproj');

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const pkgVersion = pkg.version;
  evidence.push(`package.json version=${pkgVersion}`);
  if (!SEMVER_RE.test(pkgVersion)) {
    errors.push(`package.json version "${pkgVersion}" is not strict MAJOR.MINOR.PATCH SemVer`);
  }

  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    const lockRootVer = lock.version;
    const lockPkgVer = lock.packages?.['']?.version;
    evidence.push(`package-lock.json version=${lockRootVer} (packages[""]=${lockPkgVer})`);
    if (lockRootVer !== pkgVersion || (lockPkgVer && lockPkgVer !== pkgVersion)) {
      errors.push(`package-lock.json version (${lockRootVer} / ${lockPkgVer}) does not match package.json (${pkgVersion})`);
    }
  }

  const gradle = parseAndroidGradleVersions(readFileSync(gradlePath, 'utf8'));
  evidence.push(`android/app/build.gradle versionName=${gradle.versionName} versionCode=${gradle.versionCode}`);
  if (gradle.versionName !== pkgVersion) {
    errors.push(`Android versionName (${gradle.versionName}) does not match package.json (${pkgVersion})`);
  }
  if (!Number.isInteger(gradle.versionCode) || gradle.versionCode < 1) {
    errors.push(`Android versionCode (${gradle.versionCode}) must be a positive integer`);
  }

  const ios = readProjectVersions(readFileSync(pbxprojPath, 'utf8'));
  evidence.push(`ios project.pbxproj MARKETING_VERSION=[${ios.marketingVersions.join(',')}] CURRENT_PROJECT_VERSION=[${ios.buildNumbers.join(',')}]`);
  if (ios.marketingVersions.length !== 1 || ios.marketingVersions[0] !== pkgVersion) {
    errors.push(`iOS MARKETING_VERSION (${ios.marketingVersions.join(', ') || 'missing'}) does not match package.json (${pkgVersion})`);
  }
  if (ios.buildNumbers.length !== 1 || !/^\d+$/.test(ios.buildNumbers[0])) {
    errors.push(`iOS CURRENT_PROJECT_VERSION (${ios.buildNumbers.join(', ') || 'missing'}) is invalid or inconsistent`);
  } else if (gradle.versionCode !== null && Number(ios.buildNumbers[0]) !== gradle.versionCode) {
    errors.push(`iOS build number (${ios.buildNumbers[0]}) does not match Android versionCode (${gradle.versionCode})`);
  }

  if (tag) {
    const tagMatch = tag.match(TAG_RE);
    evidence.push(`release tag=${tag}`);
    if (!tagMatch) {
      errors.push(`Release tag "${tag}" must match vMAJOR.MINOR.PATCH`);
    } else if (tagMatch[1] !== pkgVersion) {
      errors.push(`Release tag "${tag}" does not match package.json version "${pkgVersion}"`);
    }
  }

  if (requireMonotonic) {
    if (monotonicLookupError) {
      errors.push(`Cannot verify monotonic versionCode: ${monotonicLookupError}`);
      evidence.push(`previous_release_lookup=error (${monotonicLookupError})`);
    } else if (previousVersionCode === null) {
      errors.push('Cannot verify monotonic versionCode: no previous release tag versionCode could be read (fetch full git tags or pass --allow-initial-release)');
      evidence.push('previous_release_lookup=missing');
    } else {
      evidence.push(`previous_release=${previousTag || 'prior'} versionCode=${previousVersionCode}`);
      if (gradle.versionCode !== null && gradle.versionCode !== previousVersionCode + 1) {
        errors.push(`versionCode (${gradle.versionCode}) must increment by exactly +1 from previous release versionCode (${previousVersionCode})`);
      }
    }
  } else if (previousVersionCode !== null && gradle.versionCode !== null && gradle.versionCode !== previousVersionCode + 1) {
    errors.push(`versionCode (${gradle.versionCode}) must increment by exactly +1 from previous release versionCode (${previousVersionCode})`);
  }

  if (errors.length > 0) {
    return makeCheck('version-sync', 'fail', 'error', errors.join('; '), evidence);
  }
  return makeCheck(
    'version-sync',
    'pass',
    'info',
    `Web, Android, and iOS versions are synchronized at ${pkgVersion} (build ${gradle.versionCode})`,
    evidence,
  );
}

export function checkReleaseNotes(rootDir, { tag = null } = {}) {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const targetVersion = tag ? tag.replace(/^v/, '') : pkg.version;
  const targetTag = tag || `v${pkg.version}`;
  const evidence = [];
  const missing = [];

  const notePath = join(rootDir, 'release/github', `${targetTag}.md`);
  const hasNote = existsSync(notePath) && readFileSync(notePath, 'utf8').trim().length > 0;
  evidence.push(`release/github/${targetTag}.md=${hasNote ? 'present' : 'missing'}`);
  if (!hasNote) {
    missing.push(`Missing release/github/${targetTag}.md`);
  }

  const changelogPath = join(rootDir, 'CHANGELOG.md');
  const changelog = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8') : '';
  const hasChangelogSection = new RegExp(`^## \\[${targetVersion.replaceAll('.', '\\.')}\\]`, 'm').test(changelog);
  evidence.push(`CHANGELOG.md ## [${targetVersion}]=${hasChangelogSection ? 'present' : 'missing'}`);
  if (!hasChangelogSection) {
    missing.push(`CHANGELOG.md is missing section "## [${targetVersion}]"`);
  }

  if (missing.length === 0) {
    return makeCheck('release-notes', 'pass', 'info', `Release notes and CHANGELOG entry present for ${targetTag}`, evidence);
  }

  // Strict failure during tag/release gating; warning during regular development commits.
  if (tag) {
    return makeCheck('release-notes', 'fail', 'error', missing.join('; '), evidence);
  }
  return makeCheck('release-notes', 'warn', 'warning', `${missing.join('; ')} (required before tagging ${targetTag})`, evidence);
}

function walkSourceFiles(dir, extensions = new Set(['.ts', '.tsx'])) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full, extensions));
    } else if (extensions.has(extname(entry.name))) {
      results.push(full);
    }
  }
  return results.sort();
}

export function checkI18nIntegrity(rootDir, { maxDuplicates = MAX_LEGACY_DUPLICATE_I18N_KEYS, strict = false } = {}) {
  const zhJsonPath = join(rootDir, 'src/locales/zh.json');
  const enJsonPath = join(rootDir, 'src/locales/en.json');
  const i18nDir = join(rootDir, 'src/i18n');

  const zhMap = new Map();
  const enMap = new Map();
  const dupZh = [];
  const dupEn = [];

  const collectJsonFile = (filePath, relLabel, map, dups) => {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const jsonSf = ts.parseJsonText(filePath, raw);
    const rootExpr = jsonSf.statements[0]?.expression;
    if (rootExpr && ts.isObjectLiteralExpression(rootExpr)) {
      for (const prop of rootExpr.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name)) continue;
        const key = prop.name.text;
        if (map.has(key)) {
          dups.push(`${key} (${map.get(key).file} -> ${relLabel})`);
        }
        map.set(key, { file: relLabel, val: parsed[key] });
      }
    }
  };

  if (existsSync(zhJsonPath)) {
    collectJsonFile(zhJsonPath, 'src/locales/zh.json', zhMap, dupZh);
  }
  if (existsSync(enJsonPath)) {
    collectJsonFile(enJsonPath, 'src/locales/en.json', enMap, dupEn);
  }

  const i18nFiles = existsSync(i18nDir)
    ? readdirSync(i18nDir).filter(f => f.endsWith('.ts')).sort()
    : [];

  for (const file of i18nFiles) {
    const fullPath = join(i18nDir, file);
    const sf = ts.createSourceFile(fullPath, readFileSync(fullPath, 'utf8'), ts.ScriptTarget.Latest, true);
    const collect = (obj, map, dups) => {
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = ts.isIdentifier(prop.name)
          ? prop.name.text
          : ts.isStringLiteral(prop.name)
            ? prop.name.text
            : null;
        if (!key) continue;
        if (map.has(key)) {
          dups.push(`${key} (${map.get(key).file} -> src/i18n/${file})`);
        }
        map.set(key, { file: `src/i18n/${file}` });
      }
    };
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        let init = node.initializer;
        if (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
        if (ts.isObjectLiteralExpression(init)) {
          if (/Zh$/.test(node.name.text)) collect(init, zhMap, dupZh);
          else if (/En$/.test(node.name.text)) collect(init, enMap, dupEn);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const onlyZh = [...zhMap.keys()].filter(k => !enMap.has(k));
  const onlyEn = [...enMap.keys()].filter(k => !zhMap.has(k));

  const missingRefs = [];
  for (const fullPath of walkSourceFiles(join(rootDir, 'src'))) {
    const rel = relative(rootDir, fullPath);
    const sf = ts.createSourceFile(fullPath, readFileSync(fullPath, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        const isT = (ts.isIdentifier(expr) && expr.text === 't')
          || (ts.isPropertyAccessExpression(expr) && expr.name.text === 't');
        if (isT && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
          const key = node.arguments[0].text;
          if (!zhMap.has(key) || !enMap.has(key)) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
            missingRefs.push(`${rel}:${line + 1} -> "${key}"`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const evidence = [
    `zh_keys=${zhMap.size}, en_keys=${enMap.size}`,
    `only_zh=${onlyZh.length}, only_en=${onlyEn.length}, missing_static_refs=${missingRefs.length}`,
    `duplicate_overrides zh=${dupZh.length} en=${dupEn.length} (baseline_cap=${maxDuplicates})`,
  ];

  const errors = [];
  if (onlyZh.length > 0) errors.push(`Keys only in zh (${onlyZh.length}): ${onlyZh.slice(0, 10).join(', ')}`);
  if (onlyEn.length > 0) errors.push(`Keys only in en (${onlyEn.length}): ${onlyEn.slice(0, 10).join(', ')}`);
  if (missingRefs.length > 0) errors.push(`Missing static t() keys (${missingRefs.length}): ${missingRefs.slice(0, 10).join(', ')}`);

  const dupCount = Math.max(dupZh.length, dupEn.length);
  if (dupCount > maxDuplicates || (strict && dupCount > 0)) {
    errors.push(`Duplicate i18n key overrides (${dupCount}) exceeded limit (${strict ? 0 : maxDuplicates}): ${dupZh.slice(0, 5).join('; ')}`);
  }

  if (errors.length > 0) {
    return makeCheck('i18n-integrity', 'fail', 'error', errors.join('; '), evidence);
  }
  if (dupCount > 0) {
    return makeCheck(
      'i18n-integrity',
      'warn',
      'warning',
      `zh/en parity clean (${zhMap.size} keys, 0 missing refs), but ${dupCount} legacy duplicate overrides remain (capped at ${maxDuplicates})`,
      [...evidence, ...dupZh.slice(0, 5)],
    );
  }
  return makeCheck('i18n-integrity', 'pass', 'info', `i18n clean: ${zhMap.size} zh/en keys, 0 missing refs, 0 duplicates`, evidence);
}

const FORBIDDEN_CODE_PATTERNS = [
  { id: 'localStorage', regex: /\blocalStorage\b/, reason: 'Business persistence must use Dexie instead of localStorage' },
  { id: 'eval', regex: /\beval\s*\(/, reason: 'Dynamic eval() is forbidden' },
  { id: 'new-Function', regex: /\bnew\s+Function\s*\(/, reason: 'Dynamic new Function() is forbidden' },
  { id: 'dangerouslySetInnerHTML', regex: /\bdangerouslySetInnerHTML\b/, reason: 'Raw HTML injection is forbidden without explicit review' },
  { id: 'innerHTML', regex: /\.innerHTML\s*=/, reason: 'Direct innerHTML assignment is forbidden' },
  { id: 'ts-any', regex: /(?::\s*any\b|\bas\s+any\b)/, reason: 'Explicit any weakens TypeScript strictness' },
];

const FORBIDDEN_SUPPRESSION_PATTERNS = [
  { id: 'ts-ignore', regex: /@ts-(?:ignore|expect-error)\b/, reason: 'Suppressing TypeScript diagnostics is forbidden' },
  { id: 'eslint-disable', regex: /\beslint-disable(?:-next-line|-line)?\b/, reason: 'Inline eslint-disable comments are forbidden' },
];

export function checkStorageAndSecurity(rootDir) {
  const hits = [];
  for (const fullPath of walkSourceFiles(join(rootDir, 'src'))) {
    const rel = relative(rootDir, fullPath);
    const source = readFileSync(fullPath, 'utf8');
    const sf = ts.createSourceFile(fullPath, source, ts.ScriptTarget.Latest, true);
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.JSX, source);
    let token = scanner.scan();
    while (token !== ts.SyntaxKind.EndOfFileToken) {
      if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
        const commentText = scanner.getTokenText();
        const lineNum = sf.getLineAndCharacterOfPosition(scanner.getTokenPos()).line + 1;
        for (const rule of FORBIDDEN_SUPPRESSION_PATTERNS) {
          if (rule.regex.test(commentText)) {
            hits.push(`${rel}:${lineNum} [${rule.id}] ${rule.reason}`);
          }
        }
      }
      token = scanner.scan();
    }

    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      for (const rule of FORBIDDEN_CODE_PATTERNS) {
        if (rule.regex.test(line)) {
          hits.push(`${rel}:${i + 1} [${rule.id}] ${rule.reason}`);
        }
      }
    }
  }

  if (hits.length > 0) {
    return makeCheck(
      'storage-security-guard',
      'fail',
      'error',
      `Found ${hits.length} forbidden storage/security/typing pattern(s) in src/`,
      hits.slice(0, 20),
    );
  }
  return makeCheck(
    'storage-security-guard',
    'pass',
    'info',
    'Zero localStorage, eval/innerHTML, explicit any, @ts-ignore, or eslint-disable found in src/',
  );
}

export function checkThemeAndNativeConfig(rootDir) {
  const errors = [];
  const evidence = [];

  const capPath = join(rootDir, 'capacitor.config.ts');
  if (existsSync(capPath)) {
    const cap = readFileSync(capPath, 'utf8');
    const bgMatches = cap.match(/backgroundColor:\s*'#06080f'/g) ?? [];
    evidence.push(`capacitor.config.ts #06080f count=${bgMatches.length}`);
    if (bgMatches.length < 2) {
      errors.push('capacitor.config.ts must declare backgroundColor "#06080f" for both Android and iOS');
    }
  }

  const manifestPath = join(rootDir, 'android/app/src/main/AndroidManifest.xml');
  if (existsSync(manifestPath)) {
    const manifest = readFileSync(manifestPath, 'utf8');
    const backupDisabled = /android:allowBackup="false"/.test(manifest);
    evidence.push(`AndroidManifest.xml allowBackup=false -> ${backupDisabled}`);
    if (!backupDisabled) {
      errors.push('AndroidManifest.xml must keep android:allowBackup="false" to protect local financial data');
    }
  }

  if (errors.length > 0) {
    return makeCheck('theme-config-guard', 'fail', 'error', errors.join('; '), evidence);
  }
  return makeCheck('theme-config-guard', 'pass', 'info', 'Theme (#06080f) and Android backup privacy guards verified', evidence);
}

const FORBIDDEN_TRACKED_PATTERNS = [
  { name: 'binary-apk', test: f => f.endsWith('.apk') },
  { name: 'keystore-secret', test: f => /\.(jks|keystore|p12|pem)$/i.test(f) },
  { name: 'ds-store', test: f => f.endsWith('.DS_Store') },
  { name: 'local-agent-memory', test: f => f === 'AGENTS.md' || f === 'CLAUDE.md' },
  { name: 'agent-scratch', test: f => f.startsWith('.worktrees/') || f.startsWith('.plan/') || f.startsWith('.audit/') },
  { name: 'pycache', test: f => f.includes('__pycache__/') },
];

export function checkRepoHygiene(
  rootDir,
  {
    trackedFiles = null,
    includeUntracked = false,
    maxLegacyLargeDocs = MAX_LEGACY_TRACKED_LARGE_DOCS_FILES,
    strict = false,
  } = {},
) {
  let files = trackedFiles;
  if (!files) {
    try {
      const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: rootDir, encoding: 'utf8' })
        .split('\0')
        .filter(Boolean);
      if (includeUntracked) {
        const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: rootDir, encoding: 'utf8' })
          .split('\0')
          .filter(Boolean);
        files = [...new Set([...tracked, ...untracked])].sort();
      } else {
        files = tracked;
      }
    } catch {
      return makeCheck('repo-hygiene', 'warn', 'warning', 'Skipped git tracked-file check (not a git repository)');
    }
  }

  const forbiddenHits = [];
  const largeDocAssets = [];

  for (const file of files) {
    for (const rule of FORBIDDEN_TRACKED_PATTERNS) {
      if (rule.test(file)) {
        forbiddenHits.push(`${file} [${rule.name}]`);
      }
    }
    if (file.startsWith('docs/') && !file.startsWith('docs/screenshots/')) {
      const abs = join(rootDir, file);
      if (existsSync(abs)) {
        const size = statSync(abs).size;
        if (size >= LARGE_ASSET_THRESHOLD_BYTES) {
          largeDocAssets.push(`${file} (${(size / 1024 / 1024).toFixed(2)} MB)`);
        }
      }
    }
  }

  const evidence = [
    `tracked_files=${files.length}`,
    `forbidden_tracked=${forbiddenHits.length}`,
    `large_non_screenshot_docs_files=${largeDocAssets.length} (cap=${maxLegacyLargeDocs})`,
  ];

  const errors = [];
  if (forbiddenHits.length > 0) {
    errors.push(`Forbidden tracked files (${forbiddenHits.length}): ${forbiddenHits.slice(0, 10).join(', ')}`);
  }
  if (largeDocAssets.length > maxLegacyLargeDocs || (strict && largeDocAssets.length > 0)) {
    errors.push(`Tracked >=1MB docs artifacts (${largeDocAssets.length}) exceeded cap (${strict ? 0 : maxLegacyLargeDocs})`);
  }

  if (errors.length > 0) {
    return makeCheck('repo-hygiene', 'fail', 'error', errors.join('; '), [...evidence, ...largeDocAssets.slice(0, 5)]);
  }
  if (largeDocAssets.length > 0) {
    return makeCheck(
      'repo-hygiene',
      'warn',
      'warning',
      `No forbidden files tracked, but ${largeDocAssets.length} legacy >=1MB verification PNGs remain under docs/ (capped at ${maxLegacyLargeDocs})`,
      [...evidence, ...largeDocAssets.slice(0, 5)],
    );
  }
  return makeCheck('repo-hygiene', 'pass', 'info', `Repo hygiene clean across ${files.length} tracked files`, evidence);
}

export async function checkNativeSync(rootDir) {
  const distDir = join(rootDir, 'dist');
  if (!existsSync(distDir)) {
    return makeCheck('native-assets-sync', 'fail', 'error', 'dist/ does not exist; run "npm run build" first');
  }
  const errors = [];
  const evidence = [];
  for (const [platform, nativeRel] of [
    ['android', 'android/app/src/main/assets/public'],
    ['ios', 'ios/App/App/public'],
  ]) {
    try {
      const count = await verifyWebAssets(distDir, join(rootDir, nativeRel));
      evidence.push(`${platform}: ${count} files synced`);
    } catch (err) {
      errors.push(`${platform}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (errors.length > 0) {
    return makeCheck('native-assets-sync', 'fail', 'error', errors.join('; '), evidence);
  }
  return makeCheck('native-assets-sync', 'pass', 'info', 'Android and iOS native web assets match dist/', evidence);
}

export async function runEngineeringChecks(rootDir = DEFAULT_ROOT, options = {}) {
  const {
    tag = null,
    strict = false,
    checkNative = false,
    includeUntracked = false,
    previousVersionCode = null,
    previousTag = null,
    requireMonotonic = false,
    monotonicLookupError = null,
  } = options;
  const checks = [
    checkVersionSync(rootDir, { tag, previousVersionCode, previousTag, requireMonotonic, monotonicLookupError }),
    checkReleaseNotes(rootDir, { tag }),
    checkI18nIntegrity(rootDir, { strict }),
    checkStorageAndSecurity(rootDir),
    checkThemeAndNativeConfig(rootDir),
    checkRepoHygiene(rootDir, { strict, includeUntracked }),
  ];

  if (checkNative) {
    checks.push(await checkNativeSync(rootDir));
  }

  const failed = checks.filter(c => c.status === 'fail');
  const warned = checks.filter(c => c.status === 'warn');
  const passed = checks.filter(c => c.status === 'pass');

  return {
    ok: failed.length === 0,
    timestamp: new Date().toISOString(),
    summary: {
      total: checks.length,
      passed: passed.length,
      warned: warned.length,
      failed: failed.length,
    },
    checks,
  };
}

function parseSemVerTuple(tagOrVersion) {
  const clean = String(tagOrVersion ?? '').replace(/^v/, '');
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemVer(a, b) {
  const pa = parseSemVerTuple(a);
  const pb = parseSemVerTuple(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function getPreviousReleaseVersionCode(rootDir, currentTag) {
  try {
    let targetVersion = currentTag;
    if (!targetVersion) {
      const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
      targetVersion = `v${pkg.version}`;
    }
    if (!parseSemVerTuple(targetVersion)) {
      return { previousTag: null, previousVersionCode: null, error: `invalid target release version "${targetVersion}"` };
    }
    const tags = execFileSync('git', ['tag'], { cwd: rootDir, encoding: 'utf8' })
      .split('\n')
      .map(t => t.trim())
      .filter(t => TAG_RE.test(t) && compareSemVer(t, targetVersion) < 0)
      .sort((a, b) => compareSemVer(b, a));
    if (tags.length === 0) {
      return { previousTag: null, previousVersionCode: null, error: `no prior vX.Y.Z git tags lower than ${targetVersion} found in local clone` };
    }
    const previousTag = tags[0];
    const prevGradle = execFileSync('git', ['show', `${previousTag}:android/app/build.gradle`], { cwd: rootDir, encoding: 'utf8' });
    const parsed = parseAndroidGradleVersions(prevGradle);
    if (!Number.isInteger(parsed.versionCode)) {
      return { previousTag, previousVersionCode: null, error: `could not parse versionCode from ${previousTag}:android/app/build.gradle` };
    }
    return { previousTag, previousVersionCode: parsed.versionCode, error: null };
  } catch (err) {
    return {
      previousTag: null,
      previousVersionCode: null,
      error: err instanceof Error ? err.message.split('\n')[0] : String(err),
    };
  }
}

function parseCliArgs(argv) {
  const opts = { json: false, strict: false, checkNative: false, includeUntracked: false, tag: null, checkMonotonic: false, allowInitialRelease: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--check-native-sync') opts.checkNative = true;
    else if (arg === '--check-untracked') opts.includeUntracked = true;
    else if (arg === '--check-monotonic') opts.checkMonotonic = true;
    else if (arg === '--allow-initial-release') opts.allowInitialRelease = true;
    else if (arg === '--tag') {
      opts.tag = argv[++i] ?? null;
      if (!opts.tag) throw new Error('--tag requires a value like v3.8.2');
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/engineering-check.mjs [--json] [--strict] [--tag vX.Y.Z] [--check-monotonic] [--allow-initial-release] [--check-native-sync] [--check-untracked]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const requireMonotonic = Boolean((opts.checkMonotonic || opts.tag) && !opts.allowInitialRelease);
  const prev = requireMonotonic
    ? getPreviousReleaseVersionCode(DEFAULT_ROOT, opts.tag)
    : { previousTag: null, previousVersionCode: null, error: null };
  const report = await runEngineeringChecks(DEFAULT_ROOT, {
    tag: opts.tag,
    strict: opts.strict,
    checkNative: opts.checkNative,
    includeUntracked: opts.includeUntracked,
    previousVersionCode: prev.previousVersionCode,
    previousTag: prev.previousTag,
    requireMonotonic,
    monotonicLookupError: prev.error,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const icon = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };
    for (const c of report.checks) {
      process.stdout.write(`[${icon[c.status]}] ${c.id}: ${c.message}\n`);
      for (const e of c.evidence) process.stdout.write(`       - ${e}\n`);
    }
    process.stdout.write(
      `\nSummary: ${report.summary.passed} passed, ${report.summary.warned} warned, ${report.summary.failed} failed\n`,
    );
  }
  process.exit(report.ok ? 0 : 1);
}
