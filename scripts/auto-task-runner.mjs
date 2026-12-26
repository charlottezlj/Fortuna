import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { appendDecisionLog, parseAcceptanceCriteria, validateReviewVerdict } from './cross-review.mjs';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const MANDATORY_ACCEPTANCE_COMMANDS = [
  'npm test',
  'npm run lint',
  'npm run build',
  'npm run check:engineering -- --check-untracked',
];

export function globToRegExp(glob) {
  const escaped = glob
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('**/', '<<GLOBSTAR_SLASH>>')
    .replaceAll('**', '<<GLOBSTAR>>')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
    .replaceAll('<<GLOBSTAR_SLASH>>', '(?:.*/)?')
    .replaceAll('<<GLOBSTAR>>', '.*');
  return new RegExp(`^${escaped}$`);
}

export function checkChangedFilesAgainstPolicy(changedFiles, { allowedPaths = [], forbiddenPaths = [] }) {
  const allowMatchers = allowedPaths.map(globToRegExp);
  const forbidMatchers = forbiddenPaths.map(globToRegExp);
  if (allowMatchers.length === 0) {
    return ['Policy error: Allowed Paths allowlist is empty; refusing unrestricted edits'];
  }
  const violations = [];

  for (const file of changedFiles) {
    if (forbidMatchers.some(re => re.test(file))) {
      violations.push(`Forbidden path modified: ${file}`);
      continue;
    }
    if (!allowMatchers.some(re => re.test(file))) {
      violations.push(`Out-of-whitelist path modified: ${file}`);
    }
  }
  return violations;
}

export function parseTaskBrief(markdown) {
  const readMeta = (label) => {
    const match = markdown.match(new RegExp(`^-\\s*${label}:\\s*(.+)$`, 'im'));
    return match ? match[1].trim() : '';
  };

  const titleMatch = markdown.match(/^#\s+(.+)$/m);
  const slug = readMeta('Slug')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = readMeta('Base') || 'main';
  const allowedPaths = readMeta('Allowed Paths')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const forbiddenPaths = readMeta('Forbidden Paths')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const commandsSection = markdown.match(/##\s+Acceptance Commands\s*\n([\s\S]*?)(?:\n##\s+|$)/i);
  const extraCommands = commandsSection
    ? commandsSection[1]
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
          if (!/^[-*]\s+/.test(line)) {
            throw new Error(`Malformed Acceptance Commands entry "${line}"; expected bullet list item`);
          }
          return line.replace(/^[-*]\s+/, '').replace(/^`|`$/g, '').trim();
        })
        .filter(Boolean)
    : [];

  // Always enforce the four mandatory deterministic gates; brief commands are additive.
  const acceptanceCommands = [...MANDATORY_ACCEPTANCE_COMMANDS];
  for (const cmd of extraCommands) {
    if (cmd === 'npm run check:engineering') continue;
    if (!acceptanceCommands.includes(cmd)) acceptanceCommands.push(cmd);
  }

  if (!slug) {
    throw new Error('Task brief must specify "- Slug: <short-kebab-slug>"');
  }
  if (allowedPaths.length === 0) {
    throw new Error('Task brief must specify "- Allowed Paths: <comma-separated file globs>"');
  }

  return {
    title: titleMatch ? titleMatch[1].trim() : slug,
    slug,
    base,
    allowedPaths,
    forbiddenPaths,
    acceptanceCriteria: parseAcceptanceCriteria(markdown),
    acceptanceCommands,
    raw: markdown,
  };
}

function ensureCrossVendorSeparation(executor, reviewer, allowSameModel) {
  if (!allowSameModel && executor === reviewer) {
    throw new Error(
      `Executor (${executor}) and Reviewer (${reviewer}) must use different agents/models. Pass a different --reviewer or explicitly pass --allow-same-model.`,
    );
  }
}

function ensureWorktreeDirIgnored(rootDir) {
  const res = spawnSync('git', ['check-ignore', '-q', '.worktrees/'], { cwd: rootDir });
  if (res.status !== 0) {
    throw new Error('.worktrees/ must be ignored in .gitignore before creating isolated agent worktrees');
  }
}

function createIsolatedWorktree(rootDir, slug, baseRef) {
  const worktreesRoot = join(rootDir, '.worktrees');
  const worktreePath = join(worktreesRoot, slug);
  const branchName = `agent/${slug}`;

  if (existsSync(worktreePath)) {
    throw new Error(`Worktree path already exists: ${worktreePath}. Clean it up or choose a new slug.`);
  }

  mkdirSync(worktreesRoot, { recursive: true });
  execFileSync('git', ['worktree', 'add', worktreePath, '-b', branchName, baseRef], {
    cwd: rootDir,
    stdio: 'pipe',
  });

  // Reuse installed node_modules via symlink when absent so tests/lint/build work immediately.
  let linkedNodeModulesTarget = null;
  const rootModules = join(rootDir, 'node_modules');
  const wtModules = join(worktreePath, 'node_modules');
  let wtModulesPresent = false;
  try {
    lstatSync(wtModules);
    wtModulesPresent = true;
  } catch {
    wtModulesPresent = false;
  }
  if (existsSync(rootModules) && !wtModulesPresent) {
    execFileSync('ln', ['-s', rootModules, wtModules]);
    linkedNodeModulesTarget = rootModules;
  }
  const initialHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();
  return { worktreePath, branchName, initialHead, linkedNodeModulesTarget };
}

function runExecutor({ executor, model, worktreePath, prompt, logFile, timeoutMs }) {
  const promptFile = `${logFile}.prompt.txt`;
  writeFileSync(promptFile, prompt, 'utf8');

  let cmd;
  let args;
  let input;

  if (executor === 'agy') {
    cmd = 'agy';
    args = ['--mode', 'accept-edits', '--effort', 'medium'];
    if (model) args.push('--model', model);
    // --print takes the prompt as its value, so it must come last.
    args.push('--print', prompt);
  } else if (executor === 'codex') {
    const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
    cmd = process.env.FORTUNA_CODEX_BIN || (existsSync(bundled) ? bundled : 'codex');
    const resolvedCodexModel = model || process.env.FORTUNA_CODEX_MODEL || 'gpt-6.3-astra';
    args = ['exec', '-C', worktreePath, '-s', 'workspace-write', '--ephemeral', '-m', resolvedCodexModel, '-o', logFile, '-'];
    input = prompt;
  } else if (executor === 'droid') {
    cmd = 'droid';
    args = ['exec', '--cwd', worktreePath, '--auto', 'medium', '-f', promptFile];
    if (model) args.push('-m', model);
  } else {
    throw new Error(`Unsupported executor "${executor}". Expected: agy | codex | droid`);
  }

  const res = spawnSync(cmd, args, {
    cwd: worktreePath,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  if (!existsSync(logFile) || executor !== 'codex') {
    writeFileSync(logFile, `${combined}\n`, 'utf8');
  }
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Executor ${executor} exited with code ${res.status}. See ${logFile}`);
  }
}

export function getWorktreeChangedFiles(worktreePath, { baseCommit = 'HEAD', linkedNodeModulesTarget = null } = {}) {
  const tracked = execFileSync(
    'git',
    ['diff', '--no-renames', '--name-only', '-z', baseCommit],
    { cwd: worktreePath, encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean);
  const untracked = execFileSync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { cwd: worktreePath, encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean);
  const trackedSet = new Set(tracked);
  const untrackedSet = new Set(untracked);

  if (linkedNodeModulesTarget) {
    const abs = join(worktreePath, 'node_modules');
    let isExpectedRunnerLink = false;
    try {
      isExpectedRunnerLink = lstatSync(abs).isSymbolicLink()
        && resolve(worktreePath, readlinkSync(abs)) === resolve(linkedNodeModulesTarget);
    } catch {
      isExpectedRunnerLink = false;
    }
    if (isExpectedRunnerLink) {
      // Only exclude from untracked; a force-staged node_modules symlink remains in trackedSet.
      untrackedSet.delete('node_modules');
    } else {
      // Independently flag missing, replaced, or retargeted node_modules even when git ignores it.
      untrackedSet.add('node_modules');
    }
  }

  return [...new Set([...trackedSet, ...untrackedSet])].sort();
}

function runAcceptanceCommands(worktreePath, commands) {
  const results = [];
  for (const command of commands) {
    const res = spawnSync('bash', ['-lc', command], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: 300_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const ok = res.status === 0;
    results.push({
      command,
      ok,
      exitCode: res.status ?? -1,
      tail: `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(-2000),
    });
    if (!ok) break;
  }
  return results;
}

export function parseCliArgs(argv) {
  const opts = {
    taskFile: null,
    executor: 'agy',
    executorModel: null,
    reviewer: 'codex',
    reviewerModel: null,
    maxRounds: 3,
    timeoutMs: 600_000,
    allowSameModel: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--task-file') opts.taskFile = resolve(argv[++i]);
    else if (arg === '--executor') opts.executor = argv[++i];
    else if (arg === '--executor-model') opts.executorModel = argv[++i];
    else if (arg === '--reviewer') opts.reviewer = argv[++i];
    else if (arg === '--reviewer-model') opts.reviewerModel = argv[++i];
    else if (arg === '--max-rounds') opts.maxRounds = Number(argv[++i]);
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (arg === '--allow-same-model') opts.allowSameModel = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/auto-task-runner.mjs --task-file <brief.md> [--executor agy|codex|droid] [--executor-model ID] [--reviewer codex|agy|droid] [--reviewer-model ID] [--max-rounds 1-3] [--dry-run]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.taskFile) throw new Error('Missing required --task-file <brief.md>');
  if (!Number.isInteger(opts.maxRounds) || opts.maxRounds < 1 || opts.maxRounds > 3) {
    throw new Error('--max-rounds must be an integer between 1 and 3');
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  ensureCrossVendorSeparation(opts.executor, opts.reviewer, opts.allowSameModel);

  const brief = parseTaskBrief(readFileSync(opts.taskFile, 'utf8'));
  const auditDir = join(DEFAULT_ROOT, '.audit', brief.slug);
  const decisionLog = join(auditDir, 'decisions.tsv');

  const resolvedExecutorModel = opts.executorModel ?? (opts.executor === 'agy' ? 'gemini-4-carbon' : null);

  if (opts.dryRun) {
    process.stdout.write(`${JSON.stringify({
      dryRun: true,
      brief: {
        title: brief.title,
        slug: brief.slug,
        base: brief.base,
        allowedPaths: brief.allowedPaths,
        forbiddenPaths: brief.forbiddenPaths,
        acceptanceCriteria: brief.acceptanceCriteria,
        acceptanceCommands: brief.acceptanceCommands,
      },
      pipeline: {
        executor: opts.executor,
        executorModel: resolvedExecutorModel || '(default)',
        reviewer: opts.reviewer,
        reviewerModel: opts.reviewerModel || '(default)',
        maxRounds: opts.maxRounds,
        worktreePath: join(DEFAULT_ROOT, '.worktrees', brief.slug),
        branchName: `agent/${brief.slug}`,
        decisionLog,
      },
    }, null, 2)}\n`);
    process.exit(0);
  }

  ensureWorktreeDirIgnored(DEFAULT_ROOT);
  mkdirSync(auditDir, { recursive: true });

  const { worktreePath, branchName, initialHead, linkedNodeModulesTarget } = createIsolatedWorktree(DEFAULT_ROOT, brief.slug, brief.base);
  appendDecisionLog(decisionLog, {
    phase: 'start',
    decision: `Created worktree ${branchName} (executor=${opts.executor}, reviewer=${opts.reviewer})`,
    why: `Execute task "${brief.title}" in isolated worktree`,
    evidence: worktreePath,
    result: 'open',
  });

  let feedbackForNextRound = '';
  let finalVerdict = null;

  for (let round = 1; round <= opts.maxRounds; round += 1) {
    const execPrompt = [
      'You are the isolated implementation worker. Follow the Task Brief strictly.',
      'Do NOT touch files outside Allowed Paths. Do NOT commit or push.',
      '',
      brief.raw,
      feedbackForNextRound
        ? `\n## Required Fixes From Round ${round - 1}\nFix ONLY these blocking issues with the smallest possible diff:\n${feedbackForNextRound}\n`
        : '',
    ].join('\n');

    const execLog = join(auditDir, `round-${round}-executor.log`);
    runExecutor({
      executor: opts.executor,
      model: resolvedExecutorModel,
      worktreePath,
      prompt: execPrompt,
      logFile: execLog,
      timeoutMs: opts.timeoutMs,
    });

    const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();
    const changedFiles = getWorktreeChangedFiles(worktreePath, { baseCommit: initialHead, linkedNodeModulesTarget });
    const scopeViolations = checkChangedFilesAgainstPolicy(changedFiles, brief);
    if (currentHead !== initialHead) {
      scopeViolations.unshift(`Executor modified git HEAD (${initialHead.slice(0, 7)} -> ${currentHead.slice(0, 7)}); committing inside worktree is forbidden`);
    }
    if (scopeViolations.length > 0) {
      feedbackForNextRound = `Scope policy violations:\n- ${scopeViolations.join('\n- ')}`;
      appendDecisionLog(decisionLog, {
        phase: `round-${round}:scope`,
        decision: `Rejected ${scopeViolations.length} out-of-scope or commit violation(s)`,
        why: scopeViolations.join('; '),
        evidence: execLog,
        result: 'FAIL',
      });
      continue;
    }

    const cmdResults = runAcceptanceCommands(worktreePath, brief.acceptanceCommands);
    const failedCmd = cmdResults.find(r => !r.ok);
    const gateLog = join(auditDir, `round-${round}-gate.json`);
    writeFileSync(gateLog, `${JSON.stringify(cmdResults, null, 2)}\n`, 'utf8');

    if (failedCmd) {
      feedbackForNextRound = `Deterministic check failed: \`${failedCmd.command}\` (exit ${failedCmd.exitCode})\n\`\`\`\n${failedCmd.tail}\n\`\`\``;
      appendDecisionLog(decisionLog, {
        phase: `round-${round}:gate`,
        decision: `Deterministic gate failed at ${failedCmd.command}`,
        why: `Exit code ${failedCmd.exitCode}`,
        evidence: gateLog,
        result: 'FAIL',
      });
      continue;
    }

    const reviewOut = join(auditDir, `round-${round}-review.json`);
    const reviewArgs = [
      resolve(DEFAULT_ROOT, 'scripts/cross-review.mjs'),
      '--uncommitted',
      '--cwd', worktreePath,
      '--reviewer', opts.reviewer,
      '--rubric', opts.taskFile,
      '--out', reviewOut,
      '--log', decisionLog,
    ];
    if (opts.reviewerModel) reviewArgs.push('--model', opts.reviewerModel);

    const reviewRes = spawnSync('node', reviewArgs, {
      cwd: DEFAULT_ROOT,
      encoding: 'utf8',
      timeout: opts.timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });

    if (reviewRes.status !== 0 && reviewRes.status !== 2) {
      throw new Error(`Cross-model reviewer crashed (exit ${reviewRes.status}): ${reviewRes.stderr || reviewRes.stdout}`);
    }

    finalVerdict = validateReviewVerdict(readFileSync(reviewOut, 'utf8'), brief.acceptanceCriteria);
    if (finalVerdict.verdict === 'PASS') {
      process.stdout.write(
        `\n[PASS] Task "${brief.slug}" passed deterministic gate and cross-model review (${opts.reviewer}) on round ${round}.\n`
        + `Worktree: ${worktreePath}\nBranch: ${branchName}\nDecision log: ${decisionLog}\n`
        + `\nNext integration options:\n`
        + `  1. Inspect diff: git -C "${worktreePath}" diff\n`
        + `  2. Commit in worktree & merge to ${brief.base}\n`
        + `  3. Push branch and open PR with gh pr create\n`,
      );
      process.exit(0);
    }

    const blocking = finalVerdict.findings.filter(f => f.severity === 'P0' || f.severity === 'P1');
    feedbackForNextRound = JSON.stringify(blocking.length > 0 ? blocking : finalVerdict.findings, null, 2);
  }

  process.stderr.write(
    `\n[ESCALATE] Task "${brief.slug}" did not reach PASS within ${opts.maxRounds} rounds.\n`
    + `Worktree preserved at: ${worktreePath}\nDecision log: ${decisionLog}\n`
    + `Last blocking feedback:\n${feedbackForNextRound}\n`,
  );
  process.exit(2);
}
