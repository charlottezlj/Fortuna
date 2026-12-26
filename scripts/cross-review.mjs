import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_SCHEMA_PATH = resolve(DEFAULT_ROOT, 'scripts/schemas/cross-review.schema.json');
const TSV_HEADER = 'ts\tphase\tdecision\twhy\tevidence\tresult\n';

export function sanitizeTsvCell(value) {
  const singleLine = String(value ?? '')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
    .replaceAll('\t', ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Neutralize spreadsheet formula prefixes (=, +, -, @) per decision-trail-log discipline.
  if (/^[=+\-@]/.test(singleLine)) {
    return `'${singleLine}`;
  }
  return singleLine;
}

export function appendDecisionLog(logPath, { phase, decision, why, evidence, result, ts = new Date().toISOString() }) {
  mkdirSync(dirname(logPath), { recursive: true });
  if (!existsSync(logPath)) {
    writeFileSync(logPath, TSV_HEADER, 'utf8');
  }
  const row = [ts, phase, decision, why, evidence, result].map(sanitizeTsvCell).join('\t');
  appendFileSync(logPath, `${row}\n`, 'utf8');
}

export function extractJsonObject(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) throw new Error('Reviewer returned empty output');
  try {
    return JSON.parse(trimmed);
  } catch {
    // Handle fenced JSON or CLI wrapper envelopes (e.g., agy/droid JSON output).
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) return JSON.parse(fenced[1].trim());
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('Could not parse JSON verdict from reviewer output');
  }
}

const VALID_CRITERION_STATUSES = new Set(['PASS', 'FAIL', 'UNVERIFIED']);
const VALID_SEVERITIES = new Set(['P0', 'P1', 'P2', 'P3']);
const VALID_CATEGORIES = new Set([
  'correctness',
  'security',
  'data-integrity',
  'versioning',
  'i18n',
  'testing',
  'maintainability',
  'scope-violation',
]);

// Read the documented task/PR checklist or a standalone list, independently of the model.
export function parseAcceptanceCriteria(markdown) {
  const lines = markdown.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const title = /^#{1,6}\s+(?:Acceptance Criteria|验收标准|验收条件)[:：]?$/i;
  const first = lines.findIndex(line => title.test(line));
  let entries = lines;
  if (first !== -1) {
    entries = lines.slice(first + 1);
    if (entries.some(line => title.test(line))) throw new Error('Duplicate Acceptance Criteria section');
    const depth = lines[first].search(/\s/);
    const next = entries.findIndex(line => {
      const heading = line.match(/^(#{1,6})\s/);
      return heading && heading[1].length <= depth;
    });
    if (next !== -1) entries = entries.slice(0, next);
    entries = entries.filter(line => !/^#{1,6}\s/.test(line));
  }
  const criteria = entries.map(line => line
    .replace(/^(?:[-*+]|\d+[.)])(?:\s+|$)/, '')
    .replace(/^\[[ xX]\](?:\s+|$)/, '').trim());
  if (!criteria.length || criteria.includes('')) throw new Error('Empty Acceptance Criteria');
  if (new Set(criteria).size !== criteria.length) throw new Error('Duplicate Acceptance Criteria entry');
  return criteria;
}

export function validateReviewVerdict(raw, expectedCriteria = []) {
  const obj = typeof raw === 'string' ? extractJsonObject(raw) : raw;
  if (obj && typeof obj === 'object') {
    if (obj.status === 'ERROR' || obj.is_error === true) {
      throw new Error(`Reviewer CLI reported error: ${obj.error || obj.result || 'unknown error'}`);
    }
  }
  // Unwrap CLI wrapper envelopes: agy uses { status, response }, droid uses { type, result }.
  let candidate = obj;
  if (obj && typeof obj === 'object' && !('verdict' in obj)) {
    if (typeof obj.response === 'string') candidate = extractJsonObject(obj.response);
    else if (obj.response && typeof obj.response === 'object') candidate = obj.response;
    else if (typeof obj.result === 'string') candidate = extractJsonObject(obj.result);
    else if (obj.result && typeof obj.result === 'object') candidate = obj.result;
  }

  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('Review verdict must be a JSON object');
  }
  const allowedTopKeys = new Set(['verdict', 'summary', 'checked_criteria', 'findings']);
  for (const key of Object.keys(candidate)) {
    if (!allowedTopKeys.has(key)) throw new Error(`Unexpected top-level verdict field "${key}"`);
  }
  if (candidate.verdict !== 'PASS' && candidate.verdict !== 'FAIL') {
    throw new Error(`Invalid verdict "${candidate.verdict}"; expected PASS or FAIL`);
  }
  if (typeof candidate.summary !== 'string' || !candidate.summary.trim()) {
    throw new Error('Review verdict requires a non-empty summary');
  }
  if (!Array.isArray(candidate.checked_criteria) || !Array.isArray(candidate.findings)) {
    throw new Error('Review verdict requires checked_criteria[] and findings[]');
  }

  const allowedCriterionKeys = new Set(['criterion', 'status', 'evidence']);
  for (const item of candidate.checked_criteria) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each checked_criteria entry must be an object');
    }
    for (const key of Object.keys(item)) {
      if (!allowedCriterionKeys.has(key)) throw new Error(`Unexpected checked_criteria field "${key}"`);
    }
    if (typeof item.criterion !== 'string' || !item.criterion.trim()
      || !VALID_CRITERION_STATUSES.has(item.status)
      || typeof item.evidence !== 'string' || !item.evidence.trim()) {
      throw new Error('Invalid checked_criteria entry: requires non-empty criterion, valid status, and evidence');
    }
  }

  const allowedFindingKeys = new Set(['severity', 'category', 'file', 'line', 'title', 'proof', 'minimal_fix']);
  for (const f of candidate.findings) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      throw new Error('Each finding entry must be an object');
    }
    for (const key of Object.keys(f)) {
      if (!allowedFindingKeys.has(key)) throw new Error(`Unexpected finding field "${key}"`);
    }
    if (!VALID_SEVERITIES.has(f.severity)
      || !VALID_CATEGORIES.has(f.category)
      || typeof f.file !== 'string' || !f.file.trim()
      || !Number.isInteger(f.line) || f.line < 0
      || typeof f.title !== 'string' || !f.title.trim()
      || typeof f.proof !== 'string' || !f.proof.trim()
      || typeof f.minimal_fix !== 'string' || !f.minimal_fix.trim()) {
      throw new Error('Invalid finding entry: missing required severity, category, file, line, title, proof, or minimal_fix');
    }
  }

  const blocking = candidate.findings.filter(f => f.severity === 'P0' || f.severity === 'P1');
  if (candidate.verdict === 'PASS' && blocking.length > 0) {
    throw new Error(`Inconsistent verdict: PASS reported with ${blocking.length} P0/P1 finding(s)`);
  }
  const nonPassingCriteria = candidate.checked_criteria.filter(item => item.status !== 'PASS');
  if (candidate.verdict === 'PASS' && nonPassingCriteria.length > 0) {
    throw new Error(
      `Inconsistent verdict: PASS reported with ${nonPassingCriteria.length} non-PASS checked_criteria (${nonPassingCriteria.map(c => c.status).join(', ')})`,
    );
  }
  if (candidate.verdict === 'PASS') {
    const checked = candidate.checked_criteria.map(item => item.criterion.trim());
    if (!checked.length) throw new Error('Inconsistent verdict: PASS with empty checked_criteria');
    const unique = new Set(checked);
    const matches = expectedCriteria.length === 0 ||
      (unique.size === expectedCriteria.length && expectedCriteria.every(text => unique.has(text)));
    if (unique.size !== checked.length || !matches) {
      throw new Error('Inconsistent verdict: PASS requires exact acceptance criteria coverage without duplicates');
    }
  }
  return candidate;
}

function gitOutput(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }).trim();
}

export function collectReviewTarget(cwd, { mode, base = 'main', commit = 'HEAD', maxDiffChars = 60_000 }) {
  let scopeLabel;
  let stat;
  let diff;

  if (mode === 'uncommitted') {
    scopeLabel = 'uncommitted working-tree changes against HEAD';
    stat = gitOutput(cwd, ['status', '--short']);
    const trackedDiff = gitOutput(cwd, ['diff', 'HEAD']);
    const untracked = gitOutput(cwd, ['ls-files', '--others', '--exclude-standard'])
      .split('\n')
      .filter(Boolean)
      .filter(f => !f.startsWith('docs/dividend-') && !f.startsWith('docs/release-'));
    diff = trackedDiff;
    if (untracked.length > 0) {
      diff += `\n\n# Untracked files (${untracked.length}):\n${untracked.slice(0, 40).join('\n')}`;
    }
  } else if (mode === 'commit') {
    scopeLabel = `commit ${commit}`;
    stat = gitOutput(cwd, ['show', '--stat', '--format=medium', commit]);
    diff = gitOutput(cwd, ['show', '--format=', commit]);
  } else {
    scopeLabel = `branch diff against ${base}`;
    const mergeBase = gitOutput(cwd, ['merge-base', base, 'HEAD']);
    stat = gitOutput(cwd, ['diff', '--stat', `${mergeBase}...HEAD`]);
    diff = gitOutput(cwd, ['diff', `${mergeBase}...HEAD`]);
  }

  const truncated = diff.length > maxDiffChars;
  const boundedDiff = truncated
    ? `${diff.slice(0, maxDiffChars)}\n\n[DIFF TRUNCATED at ${maxDiffChars} chars; inspect full files directly in the repository]`
    : diff;

  return { scopeLabel, stat, diff: boundedDiff, truncated };
}

export function buildReviewPrompt({
  scopeLabel, stat, diff, rubricText = '', schemaText,
  expectedCriteria = rubricText ? parseAcceptanceCriteria(rubricText) : [],
}) {
  return [
    'You are an independent cross-model code reviewer for the Fortuna repository.',
    'Do NOT modify any files. You are strictly read-only.',
    'Evaluate ONLY real defects grounded in inspected files, diff, or verifiable logic.',
    'Do NOT praise, speculate, or raise pure style nitpicks as blocking issues.',
    '',
    '## Severity Rules',
    '- P0 (blocking): security vulnerability, data loss/corruption, broken build/tests, wrong financial math.',
    '- P1 (blocking): unmet acceptance criterion, edge-case bug, broken version/release sync, i18n/scope violation.',
    '- P2 (non-blocking): maintainability debt, missing edge test, minor UX issue.',
    '- P3 (non-blocking): low-impact cleanup note.',
    '- PASS requires at least one checked criterion, all criteria passing with evidence, and zero P0/P1 findings.',
    expectedCriteria.length
      ? `- Copy each of these strings verbatim into checked_criteria[].criterion exactly once, with no extras: ${JSON.stringify(expectedCriteria)}`
      : '- Identify and verify concrete acceptance criteria for this diff.',
    '- If evidence is missing, mark the criterion UNVERIFIED and return FAIL.',
    '- Every finding MUST include concrete file, line number, proof, and minimal_fix.',
    '',
    `## Review Scope: ${scopeLabel}`,
    '```text',
    stat || '(empty stat)',
    '```',
    '',
    rubricText ? `## Acceptance Criteria / Custom Rubric\n${rubricText}\n` : '',
    '## Diff Preview',
    '```diff',
    diff || '(empty diff — inspect target files directly if reviewing repo state)',
    '```',
    '',
    '## Output Format',
    'Return ONLY a single valid JSON object conforming strictly to this JSON Schema:',
    '```json',
    schemaText.trim(),
    '```',
  ].filter(Boolean).join('\n');
}

function resolveCodexBinary() {
  if (process.env.FORTUNA_CODEX_BIN) return process.env.FORTUNA_CODEX_BIN;
  const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
  return existsSync(bundled) ? bundled : 'codex';
}

function invokeReviewer({ reviewer, model, cwd, prompt, schemaPath, outFile, timeoutMs }) {
  mkdirSync(dirname(outFile), { recursive: true });
  const promptFile = `${outFile}.prompt.txt`;
  writeFileSync(promptFile, prompt, 'utf8');

  if (reviewer === 'codex') {
    const codexBin = resolveCodexBinary();
    const resolvedModel = model || process.env.FORTUNA_CODEX_MODEL || 'gpt-6.3-astra';
    const resolvedEffort = process.env.FORTUNA_CODEX_REVIEW_EFFORT || 'high';
    const args = [
      'exec',
      '-C', cwd,
      '-s', 'read-only',
      '--ephemeral',
      '--output-schema', schemaPath,
      '-o', outFile,
      '-m', resolvedModel,
      '-c', `model_reasoning_effort="${resolvedEffort}"`,
      '-',
    ];
    const res = spawnSync(codexBin, args, {
      cwd,
      input: prompt,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (res.error) throw res.error;
    const output = `${res.stderr || ''}\n${res.stdout || ''}`;
    if (res.status !== 0 || !existsSync(outFile) || !readFileSync(outFile, 'utf8').trim()) {
      const hint = output.includes('model_not_in_accessible_catalog') || output.includes('is not supported when using Codex')
        ? '\nHint: Pass an accessible Codex model via --model <slug>, or switch reviewer with --reviewer droid / --reviewer agy.'
        : '';
      throw new Error(`codex exec failed (exit ${res.status}): ${output.slice(-1200)}${hint}`);
    }
    return readFileSync(outFile, 'utf8');
  }

  if (reviewer === 'agy') {
    const args = [
      '--sandbox',
      '--output-format', 'json',
      '--json-schema', schemaPath,
      '--effort', 'high',
    ];
    if (model) args.push('--model', model);
    // --print takes the prompt as its argument, so it must come last.
    args.push('--print', prompt);
    const res = spawnSync('agy', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`agy --print failed (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(-1200)}`);
    }
    writeFileSync(outFile, res.stdout, 'utf8');
    return res.stdout;
  }

  if (reviewer === 'droid') {
    const args = ['exec', '--cwd', cwd, '--auto', 'low', '-o', 'json', '-f', promptFile];
    if (model) args.push('-m', model);
    const res = spawnSync('droid', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`droid exec failed (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(-1200)}`);
    }
    writeFileSync(outFile, res.stdout, 'utf8');
    return res.stdout;
  }

  throw new Error(`Unsupported reviewer "${reviewer}". Expected: codex | agy | droid`);
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'base',
    base: 'main',
    commit: 'HEAD',
    reviewer: 'codex',
    model: null,
    cwd: DEFAULT_ROOT,
    rubric: null,
    out: null,
    log: null,
    timeoutMs: 300_000,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--uncommitted') opts.mode = 'uncommitted';
    else if (arg === '--base') { opts.mode = 'base'; opts.base = argv[++i]; }
    else if (arg === '--commit') { opts.mode = 'commit'; opts.commit = argv[++i]; }
    else if (arg === '--reviewer') opts.reviewer = argv[++i];
    else if (arg === '--model') opts.model = argv[++i];
    else if (arg === '--cwd') opts.cwd = resolve(argv[++i]);
    else if (arg === '--rubric') opts.rubric = resolve(argv[++i]);
    else if (arg === '--out') opts.out = resolve(argv[++i]);
    else if (arg === '--log') opts.log = resolve(argv[++i]);
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/cross-review.mjs [--base main | --uncommitted | --commit SHA] [--reviewer codex|agy|droid] [--model ID] [--rubric FILE] [--out FILE] [--log TSV] [--dry-run]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const stamp = new Date().toISOString().replaceAll(':', '-').slice(0, 19);
  opts.out ||= join(opts.cwd, '.audit', `cross-review-${opts.reviewer}-${stamp}.json`);
  opts.log ||= join(opts.cwd, '.audit', 'decisions.tsv');
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const schemaText = readFileSync(DEFAULT_SCHEMA_PATH, 'utf8');
  const rubricText = opts.rubric ? readFileSync(opts.rubric, 'utf8') : '';
  const expectedCriteria = opts.rubric ? parseAcceptanceCriteria(rubricText) : [];
  const target = collectReviewTarget(opts.cwd, opts);
  const prompt = buildReviewPrompt({ ...target, rubricText, schemaText, expectedCriteria });

  if (opts.dryRun) {
    process.stdout.write(JSON.stringify({
      dryRun: true,
      reviewer: opts.reviewer,
      model: opts.model || '(default)',
      scope: target.scopeLabel,
      promptChars: prompt.length,
      criteriaCount: expectedCriteria.length,
      diffTruncated: target.truncated,
      out: opts.out,
      log: opts.log,
    }, null, 2) + '\n');
    process.exit(0);
  }

  const raw = invokeReviewer({
    reviewer: opts.reviewer,
    model: opts.model,
    cwd: opts.cwd,
    prompt,
    schemaPath: DEFAULT_SCHEMA_PATH,
    outFile: opts.out,
    timeoutMs: opts.timeoutMs,
  });

  const verdict = validateReviewVerdict(raw, expectedCriteria);
  writeFileSync(opts.out, `${JSON.stringify(verdict, null, 2)}\n`, 'utf8');

  const blockingCount = verdict.findings.filter(f => f.severity === 'P0' || f.severity === 'P1').length;
  appendDecisionLog(opts.log, {
    phase: `cross-review:${opts.reviewer}`,
    decision: `${verdict.verdict} (${verdict.findings.length} findings, ${blockingCount} blocking)`,
    why: verdict.summary,
    evidence: opts.out,
    result: verdict.verdict,
  });

  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  process.exit(verdict.verdict === 'PASS' ? 0 : 2);
}
