# Replicated Automated Multi-Agent Development Workflow

> Replicating the **"Human Requirement → Agent Task Decomposition → High-Throughput SWE Execution → Independent Cross-Model Code Review"** workflow locally on macOS—model-agnostic, zero vendor lock-in, built on Orca, Git Worktrees, Antigravity, Codex CLI, and Droid CLI.

---

## 1. Architecture Comparison & Role Mapping

Inspired by `monk.party` (`llms.txt` "Built for Agents, Controlled by Humans", tiered Lead/Worker model split, and curated engineering skills such as `persistent-agent-planning`, `delegate-coding-task`, `using-git-worktrees`, `cross-model-review-loop`, `adversarial-proof-review`, `verify-real-artifact`, `repeated-mistake-guardrails`, and `decision-trail-log`):

| Stage | Reference Pattern (Monk Author) | Local Replicated Setup (Live-Verified Today) | Optional Expansion ("High-Volume SWE") |
| --- | --- | --- | --- |
| **0. Requirement** | Human states feature/bug | Human prompt or GitHub Issue (`.github/ISSUE_TEMPLATE/*.yml`) | — |
| **1. Decompose & Plan** | Lead Agent (`monk-opus`) | **Lead Orchestrator**: Antigravity `gemini-4-neon` (high/xhigh) writes `.plan/{plan,findings,progress}.md` and atomic **Task Briefs** | — |
| **2. Isolated SWE Execution** | Devin (free SWE-2 parallel sandboxes) | **Isolated Worktree Worker**: Orca Worker (`orca orchestration worker-start --worktree new-child --agent antigravity --model gemini-4-carbon`) **OR** CLI via `npm run agent:pipeline` (`agy` `gemini-4-carbon`, `droid` `GLM-5.3`, or `codex` `gpt-6.3-astra` / `gpt-6-luna`) in `.worktrees/<slug>` | Plug in any OpenAI-compatible coding CLI (`monk-coding` via `monk.party`, Devin Free SWE-2, etc.) using the same Task Brief + Git Worktree contract |
| **3. Independent Cross-Model Review** | Codex (`gpt-6.x`) | **Cross-Model Reviewer**: **Codex CLI 0.177.4** (`gpt-6.3-astra`, `high` reasoning effort, OpenAI flagship; fast fallback `gpt-6-luna`) **or** **Droid CLI** (`GLM-5.3`) with strict JSON Schema (`scripts/schemas/cross-review.schema.json`) and zero executor self-justification. When Codex executes, swap reviewer to **`agy` (`gemini-4-neon`)** or **`droid`** | Multi-reviewer union (Codex + Droid/Gemini adversarial pass for high-risk PRs) |
| **4. Deterministic Gate & Merge** | CI + Release | `npm test && npm run lint && npm run build && npm run check:engineering` + `.github/workflows/ci.yml` + `npm run release:bump` | GitHub Branch Protection on `main` |

### Why Cross-Model Review Matters
Single-model self-review systematically rationalizes its own assumptions. Separating:
1. **Context** (reviewer gets only the diff, acceptance criteria, and real test outputs—never the executor's chain-of-thought or excuses), and
2. **Model Family** (e.g., Google Gemini / Anthropic Claude writes code → OpenAI Codex reviews code, or vice versa)

catches real edge-case bugs, scope creep, and broken invariants at near-zero extra effort.

---

## 2. The 4-Stage Pipeline in Detail

```mermaid
flowchart LR
  A["0. Human Requirement / Issue"] --> B["1. Lead Agent<br/>.plan/plan.md + Task Brief"]
  B --> C["2. Isolated Worktree<br/>.worktrees/slug + Executor"]
  C --> D["3. Deterministic Gate<br/>whitelist + test + lint + build + engineering-check"]
  D -- "Fail" --> C
  D -- "Pass" --> E["4. Cross-Model Reviewer<br/>codex exec review / agy -p<br/>JSON Verdict (PASS/FAIL)"]
  E -- "FAIL (round < 3)" --> C
  E -- "FAIL (round == 3)" --> H["Escalate to Human<br/>with .audit/decisions.tsv"]
  E -- "PASS" --> F["5. Human Integration Menu<br/>Merge / Open PR / Keep Worktree"]
```

### Hard Invariants (Never Violate)
1. **Worktree Isolation**: Never run autonomous executors directly on `main`. Always run inside `.worktrees/<slug>` (or an Orca child worktree).
2. **File Allowlist Enforcement**: Every Task Brief declares allowed file globs and forbidden paths. Any out-of-scope diff fails before review.
3. **Deterministic Gate Before LLM Review**: Never waste review tokens on code that fails `npm test`, `npm run lint`, `npm run build`, or `npm run check:engineering`.
4. **Structured Review Verdict**: Reviewer outputs strict JSON matching `scripts/schemas/cross-review.schema.json`. A `PASS` needs evidence for at least one criterion, all required criteria checked exactly once, all checks passing and no P0/P1 findings. Missing evidence means `UNVERIFIED` and a `FAIL` verdict.
5. **Loop Cap (`max_rounds = 3`)**: Prevents runaway token spend. If round 3 still fails, stop cleanly and hand the human `.audit/<slug>.decisions.tsv` + latest verdict JSON.
6. **Append-Only Decision Trail**: Every stage appends one sanitized TSV row to `.audit/<slug>.decisions.tsv` (`ts`, `phase`, `decision`, `why`, `evidence`, `result`).
7. **Never Auto-Delete Uncommitted Files**: Worktree cleanup checks `git status --porcelain` first; uncommitted files require human sign-off.

---

## 3. Daily Usage Recipes

### Mode A: One-Command Automated CLI Pipeline (Headless / Overnight)

1. Write a Task Brief (e.g., `.plan/task-fix-fee.md`):
```markdown
# Task: Support custom ETF minimum commission in backup restore

- Slug: fix-etf-fee-restore
- Base: main
- Allowed Paths: src/db.ts, src/lib/tradingFee.ts, scripts/tradingFee.test.ts
- Forbidden Paths: package.json, android/**, ios/**, .github/**

## Goal
Ensure ETF minimum commission fields round-trip cleanly through both JSON and Excel backups.

## Acceptance Criteria
1. Restoring a JSON or Excel backup preserves `etfMinCommission`.
2. Negative or non-finite values are rejected with an explicit validation error.
3. All existing tests, lint, build, and engineering checks pass.

## Acceptance Commands
- npm test
- npm run lint
- npm run build
- npm run check:engineering
```

2. Run the automated pipeline (Antigravity executes, Codex reviews, max 3 rounds):
```bash
npm run agent:pipeline -- --task-file .plan/task-fix-fee.md --executor agy --reviewer codex --max-rounds 3
```

3. Dry-run first to inspect plan & commands without executing models:
```bash
npm run agent:pipeline -- --task-file .plan/task-fix-fee.md --dry-run
```

4. Swap roles anytime (e.g., Codex executes, Antigravity reviews):
```bash
npm run agent:pipeline -- --task-file .plan/task-fix-fee.md --executor codex --reviewer agy --max-rounds 3
```

### Mode B: Standalone Cross-Model Code Review (For Any Manual or Agent Branch)

Use `--rubric FILE` to check every item in a Task Brief or PR template. Put one criterion per line under `## Acceptance Criteria` or `## 验收标准`. A standalone list also works. The reviewer must copy the exact text of each criterion after removing list numbers, bullets and checkboxes. The pipeline passes the Task Brief automatically and checks coverage again against the original brief.

Review uncommitted changes with Codex (`gpt-6.3-astra`, `high` reasoning effort, auto-resolves bundled Codex CLI 0.177+):
```bash
npm run review:cross -- --uncommitted --reviewer codex
```

Review with Droid (`GLM-5.3`) as an alternative cross-vendor reviewer:
```bash
npm run review:cross -- --uncommitted --reviewer droid
```

Review a feature branch against `main` with Codex (`gpt-6.3-astra` or faster `gpt-6-luna`):
```bash
npm run review:cross -- --base main --reviewer codex --model gpt-6.3-astra --out .audit/review.json
```

Review with Antigravity (`gemini-4-neon`, when Codex or Droid was the executor):
```bash
npm run review:cross -- --base main --reviewer agy --model gemini-4-neon
```

### Mode C: Interactive Multi-Agent Orchestration Inside Orca

When working inside Orca chat, invoke the global `auto-dev-pipeline` skill (`~/.agents/skills/auto-dev-pipeline/SKILL.md`):
1. Tell the Lead Agent your requirement (or paste a GitHub Issue number).
2. Lead Agent creates `.plan/plan.md` + atomic Task Briefs and fans out independent tasks via:
   ```bash
   orca orchestration worker-start \
     --environment local \
     --worktree new-child --name <task-slug> \
     --agent antigravity --model gemini-4-carbon --effort medium \
     --spec-file .plan/brief-<task-slug>.md
   ```
3. After each worker reports `worker_done`, Lead runs deterministic checks in that worktree and invokes `npm run review:cross -- --base main --reviewer codex` (cross-vendor review).
4. If Codex returns `FAIL`, Lead sends only the structured findings back to the worker (`orca orchestration send`) for a minimal patch (up to 3 rounds).
5. Once `PASS`, Lead presents the 3-option branch finish menu (Merge locally / Push & Open PR / Keep worktree).

> **Tip**: If you also want Codex to appear directly as an Orca tab/worker (`--agent codex`), enable Codex in Orca Settings → Agents on this host. Even while disabled in Orca UI, `codex exec` / `codex exec review` works out-of-the-box via CLI because Codex CLI is already signed in locally.

---

## 4. Optional High-Throughput Model Pool (`monk.party` / Devin)

The pipeline is intentionally decoupled from any single model vendor:
- **Zero-extra-cost default**: Antigravity (`gemini-4-neon` / `gemini-4-carbon` / `claude-opus-5-5` / `claude-sonnet-5-5`) + Codex CLI (`gpt-6.3-astra`) + Droid CLI.
- **Adding `monk.party` (`monk-coding`)**: Follow `monk.party/learn/codex-cli-custom-provider/` to define a named profile in `~/.codex/config.toml` (e.g., `[profiles.monk]` with `wire_api = "responses"`), then pass `--executor-model` / profile flags without changing a single line of workflow code.
- **Adding Devin Free SWE-2**: Paste the exact same Task Brief from `.plan/brief-<slug>.md` into a Devin session pointing at `charlottezlj/Fortuna`, pull the resulting PR branch locally, and run `npm run review:cross -- --base main --reviewer codex` + `npm run check:engineering`.
