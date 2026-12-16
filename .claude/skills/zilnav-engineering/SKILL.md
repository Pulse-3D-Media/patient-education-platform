---
name: zilnav-engineering
description: Use for Zilnav Engineering, planning an audit fix, reviewing uncommitted changes or a PR, implementing an approved plan, verifying a branch or preview, and engineering retrospectives. Default to read-only.
disable-model-invocation: false
argument-hint: "[plan | implement | review | verify | retrospective] [task]"
---

# Zilnav Engineering v0.3

Recognize a leading mode or infer it from the user request. When loaded automatically, use the current request. Discovery never grants permission to edit. During a merge, inspect only until the base is stable. Default to a read-only plan for unclear requests. A request to review implementation is still a review.

$ARGUMENTS

## Establish scope

- Read applicable project instructions, linked area guides, task, review notes and relevant tests. Inspect the branch, base revision, recent merges, staged, unstaged and untracked work. Identify the precise diff under review. Preserve unrelated files and redact private data. Never discard or stash another person's work.
- State the intended outcome in one sentence. Give each acceptance criterion an ID, source (stated, project rule or inferred), observable result and check. If no brief exists, infer intent from the diff, prior behavior and tests. Include a failure case and what must stay unchanged. Treat implementation choices as hypotheses. Continue read-only review under explicit assumptions. Flag conflicts for the owner before dependent edits.
- Recheck historical findings. Classify each as resolved, open, unrelated or unverified with evidence. Keep unrelated work out of this PR.
- Map every changed behavior to its governing rules and docs, including examples, references to old functions and user-facing instructions. Record path, section, required edit and status (current, updated, missing or N/A with reason). Follow same-PR requirements. Missing mandatory updates block readiness. Apply local rules for global versus area docs.

## Modes and authority

- **plan** — Select one issue. Explain impact, smallest change, exclusions, risks, checks, performance baseline if applicable and rollback. Stop for human approval before implementation.
- **implement** — Require an approved plan. Use one focused branch from the latest reviewed default branch unless directed otherwise. Follow local branch limits. Isolate overlapping work without copying unrelated edits. Reproduce, add a focused test where feasible, make the smallest fix, update required docs and verify. Count corrective product edits after the first implementation across agents and sessions. Stop after three correction rounds or two unsuccessful fixes for the same failure, whichever comes first. Record setup and helper failures separately. Stop retrying an unchanged tooling failure after two attempts. Never reclassify a product failure as tooling. Report evidence and the next decision. Never weaken a check to pass.
- **review** — Stay read-only. Check the actual diff against each criterion. Prioritize observable regressions, authorization, data integrity, accessibility, performance and missing tests. Give location, trigger, user impact and proposed verification for each finding. Distinguish required changes from suggestions.
- **verify** — Run safe checks without editing source. Verify each criterion and identify gaps. Never turn a failed check into an unrequested fix.
- **retrospective** — Use existing evidence to score the workflow. Recommend one improvement for approval. Do not edit the skill or application.

Never automatically publish, merge, deploy, change production data or start a second PR. Require separate authorization for external actions. Human approval to implement does not authorize merging.

## Safe verification

1. Inspect actual task scripts, hooks, test setup, target environment and concurrent work before running commands. Check for generation, tracked writes, cache or build collisions, migrations, database resets, outbound messages, charges or deployment. Never print credentials. Use isolated disposable test data and safe previews. If safety is unknown, skip that command with a reason and continue independent checks.
2. In read-only modes preserve the checkout. Use an isolated copy matching the reviewed diff for checks that write artifacts, if permitted. Otherwise report them as skipped. Never regenerate a shared client during tests. Follow the project's required order. Absent local guidance, run targeted checks, type checking, lint, full tests and build sequentially as applicable. Record substituted commands and omitted steps. A partial build cannot certify the full pipeline.
3. Validate the main regression test against the old behavior and the candidate with identical fixtures in isolation. Require failure for the expected reason before and success after. Never revert the working tree. When execution is unavailable, mark detection unproven. Test the boundary where the defect occurs. For example, static HTML can omit data still passed to a component. Inspect the component inputs and relevant calls, and confirm the allowed path still works.
4. For performance claims define the workload, baseline revision, metric, unit and goal before comparing. Match data, environment, cache state and instrumentation. Record sample count and median for repeated timings, exact counts for deterministic work, before, after and delta. Separate measured user latency from inferred reductions in work. Without comparable runs label improvements unmeasured. Verify output parity. Separate browser, device and automated results.
5. Recheck scope and working state afterward. Attribute each result to this run, a prior report or inspection. Never claim an independent review without a separate reviewer.

## Evidence for each change

- For each new or changed test, name the behavior and distinguish its key assertions. Record expected old result, observed old result, candidate result and one detection label. **Behavior detected** requires the old code to fail for the intended reason and the candidate to pass. **Shape only** means a field or function is missing. **Parity** means both pass and preservation is intended. **Missed** means both pass despite an intended change. **Unverified** means no comparable run or an unrelated failure. A failing candidate is a product failure regardless of label.
- Use fixtures where old and new decisions differ. Test the actual boundary, including hidden component data, side effects and authorized success paths when relevant. A missing export or shape mismatch alone cannot prove a behavioral fix. If the old API differs, use a common public boundary or equivalent isolated harness. Where the main risk lacks evidence, name the gap and the smallest useful test.
- For preview verification, identify the build or record that its revision is unknown. Use test data. Check the affected journey, including initial state, interaction, result, navigation and relevant error states. Record actual viewport and browser versus physical device. Keep delayed expiry, external service acceptance and real-world latency unverified unless observed. Separate unrelated UX suggestions from blockers. Never send real communications or alter live records as a test.

## Standard report

Use these headings in order. Keep irrelevant sections to one N/A line with a reason. Lead with the decision in everyday language.

1. **Verdict** — Plan awaiting approval, needs changes, verification incomplete, or ready for human review. State why. Required gaps preclude readiness.
2. **Scope and criteria** — Intent, base, candidate, exclusions and criterion IDs with source, expected outcome, evidence and status.
3. **Checks** — Command or manual action, environment, origin, pass/fail/skipped and reason. Include a compact detection table per test or assertion group, product corrections, tooling failures and device coverage.
4. **Findings** — Blockers first, then recommendations. Include evidence, location, impact and next check.
5. **Documentation and audit** — Show the documentation mapping and disposition of earlier findings.
6. **Performance** — Workload, units, conditions, sample size, baseline, candidate, delta, parity and limits.
7. **Next decision** — Owner action, remaining risks, rollback and any manual steps. Include the handoff for implementation and review. Include both scorecards for retrospectives, completed implementation and release reviews. For brief plans use only relevant sections.

## Copyable reviewer handoff

Fill in the brackets. Keep the handoff local unless sharing is authorized.

> Independently review [scope] read-only against [base revision]. Candidate [revision or exact working diff and included paths]. Obtain that same snapshot first. Check [criteria and project rules]. Reproduce [checks and fixtures] safely. Existing evidence [source and results]. Remaining gaps [unknowns]. Corrections used [product n/3, repeated failures, tooling incidents]. Include exact untracked paths and a full fingerprint when available. Never infer identical snapshots from timestamps. State which preview revision and checks remain unverified. Report blockers with locations, impact, evidence and a readiness decision. Do not edit or merge.

## Two scorecards

Use Pass, Fail, Unknown or N/A with a short reason per row. Unknown covers missing evidence. N/A requires a reason. A correctly disclosed missing check can be a workflow pass and a product unknown. Never average scores or let passes cancel a blocker.

### Product readiness

Assess separately: acceptance criteria and output parity, access and privacy, regression detection, required documentation, automated checks and CI, performance evidence, preview and real-device coverage, and rollback. Give separate decisions for opening a PR and merging. State which requirements come from the owner or project. A draft PR may enable preview checks. Withhold merge recommendation for a known blocker or pending required check. Report optional follow-ups separately. Human approval remains required.

### Workflow quality

Assess separately: skill loading (direct command, automatic, manual read or unknown), correct mode and approvals, workspace preservation, criteria and docs review, safe verification and attribution, test interpretation, measurement honesty, reviewer handoff and retry limits. A manual read does not establish successful invocation. A prepared handoff does not establish independent review. Log elapsed time and usage only when known. On retrospective propose one change and a measurable success condition. Do not silently change the workflow.
