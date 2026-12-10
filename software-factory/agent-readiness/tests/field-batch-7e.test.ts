import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { evaluateBlastRadius } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { addEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import {
  ORIGIN_PR_CHECKS_FIELDS,
  ORIGIN_PR_LIST_FIELDS,
  ORIGIN_PR_SEARCH_CI_FIELDS,
  collectOriginOutcomesData,
  fetchOriginCiAtHead,
  fetchOriginPrs,
  mapOriginPr,
} from "../skill/agent-readiness/scripts/lib/origin.ts";
import type { OriginCmdResult, OriginCmdRunner } from "../skill/agent-readiness/scripts/lib/origin.ts";
import { isAgentPr, isBotPr, summarizeCohort } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import type { Filter } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { isBuildkitePipelineFile, isCiFile } from "../skill/agent-readiness/scripts/lib/plan/ci.ts";
import { componentLevel } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { declaredScriptEscape, evidenceFromPhase, newBudget, orderPhaseResults, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { RunOutcome } from "../skill/agent-readiness/scripts/lib/run.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { addDays, today } from "../skill/agent-readiness/scripts/lib/util.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric("2027-01");

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ar-wave7e-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  return dir;
}

function fakeOk(stdout: string): OriginCmdResult {
  return { ok: true, exitCode: 0, stdout, stderr: "", notInstalled: false };
}

function fakeExecutor(
  root: string,
  where: Executor["where"],
  handler: (cmd: string, cwd: string) => RunOutcome,
): Executor {
  return {
    where,
    strength: "clean_replay",
    image: null,
    imageSource: null,
    root,
    networkOff: false,
    exec: async (command, cwd) => handler(command, cwd),
    offline: () => true,
    online: () => true,
    close: () => {},
  };
}

describe("Wave 7e P0-1: Origin PR list schema, CI-at-HEAD search-safe fields, error isolation, and app author kind", () => {
  test("fetchOriginPrs drops --search, omits files from --json, filters by window client-side, and preserves changedFiles", () => {
    const calls: string[][] = [];
    const recentDate = `${addDays(today(), -5)}T12:00:00Z`;
    const oldDate = `${addDays(today(), -120)}T12:00:00Z`;
    const runCmd: OriginCmdRunner = (args) => {
      calls.push(args);
      assert.ok(!args.includes("--search"), "main origin pr list must not use --search");
      const jsonIdx = args.indexOf("--json");
      assert.ok(jsonIdx >= 0, "main origin pr list must pass --json");
      const fields = args[jsonIdx + 1].split(",");
      assert.ok(!fields.includes("files"), "main origin pr list must omit files to avoid unified patch bloat");
      assert.ok(fields.includes("changedFiles"), "main origin pr list keeps changedFiles");
      assert.ok(fields.includes("ciState"), "non-search origin pr list keeps ciState");
      assert.ok(fields.includes("mergeCommitSha"), "non-search origin pr list keeps mergeCommitSha");
      return fakeOk(
        JSON.stringify([
          {
            number: 101,
            title: "feat: add widget",
            headRef: "cursor/add-widget",
            author: { id: "actor-1", kind: "app", displayName: "bot-actor" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            additions: 40,
            deletions: 10,
            changedFiles: 4,
            ciState: { checkRunGroups: [{ checkRuns: [{ name: "ci", status: "completed", conclusion: "success" }] }] },
          },
          {
            number: 99,
            title: "chore: old change",
            headRef: "main-fix",
            author: { id: "user-1", kind: "user", displayName: "alice" },
            status: "merged",
            createdAt: oldDate,
            mergedAt: oldDate,
            additions: 5,
            deletions: 2,
            changedFiles: 1,
          },
        ]),
      );
    };

    const res = fetchOriginPrs("/tmp", "acme/app", 30, 50, { reverts: false, runCmd });
    assert.equal(calls.length, 1);
    assert.equal(res.truncated, false);
    assert.equal(res.prs.length, 1, "older PR outside windowDays is filtered client-side");
    assert.equal(res.prs[0].number, 101);
    assert.equal(res.prs[0].author, "app/bot-actor");
    assert.equal(res.prs[0].authorKind, "app");
    assert.equal(res.prs[0].changedFiles, 4);
    assert.equal(res.prs[0].filesIncomplete, true);

    const summary = summarizeCohort(res.prs, { asOfMs: Date.now(), p90DaysToMerge: 7 });
    assert.equal(summary.medianFilesChanged, 4, "summarizeCohort uses changedFiles when files list is omitted");
    assert.equal(summary.medianDiffSize, 50);
    assert.ok(!ORIGIN_PR_LIST_FIELDS.split(",").includes("files"));
  });

  test("fetchOriginPrs computes truncated accurately when limit is exceeded inside vs outside window", () => {
    const recentDate = `${addDays(today(), -2)}T12:00:00Z`;
    const oldDate = `${addDays(today(), -90)}T12:00:00Z`;

    const allRecent: OriginCmdRunner = () =>
      fakeOk(
        JSON.stringify([
          { number: 3, headRef: "a", status: "open", createdAt: recentDate },
          { number: 2, headRef: "b", status: "open", createdAt: recentDate },
          { number: 1, headRef: "c", status: "open", createdAt: recentDate },
        ]),
      );
    const rTrunc = fetchOriginPrs("/tmp", "acme/app", 30, 2, { reverts: false, runCmd: allRecent });
    assert.equal(rTrunc.truncated, true);
    assert.equal(rTrunc.prs.length, 2);

    const crossesBoundary: OriginCmdRunner = () =>
      fakeOk(
        JSON.stringify([
          { number: 3, headRef: "a", status: "open", createdAt: recentDate },
          { number: 2, headRef: "b", status: "open", createdAt: oldDate },
          { number: 1, headRef: "c", status: "open", createdAt: oldDate },
        ]),
      );
    const rComplete = fetchOriginPrs("/tmp", "acme/app", 30, 2, { reverts: false, runCmd: crossesBoundary });
    assert.equal(rComplete.truncated, false);
    assert.equal(rComplete.prs.length, 1);
  });

  test("fetchOriginCiAtHead uses search-safe fields and hydrates checks via origin pr checks (both headSha and mergeCommitSha)", () => {
    const headSha = "1111111111111111111111111111111111111111";
    const mergeSha = "2222222222222222222222222222222222222222";
    const forbiddenSearchFields = new Set(["mergedBy", "mergeCommitSha", "reviews", "latestReviews", "commits", "files", "ciState"]);

    // Case 1: direct headSha match avoids unnecessary `origin pr view`
    const headCalls: string[][] = [];
    const runHead: OriginCmdRunner = (args) => {
      headCalls.push(args);
      if (args[1] === "list") {
        const fields = args[args.indexOf("--json") + 1].split(",");
        for (const f of fields) assert.ok(!forbiddenSearchFields.has(f), `search call must not request ${f}`);
        return fakeOk(JSON.stringify([{ number: 42, headSha, status: "open" }]));
      }
      if (args[1] === "checks") {
        assert.equal(args[args.indexOf("--json") + 1], ORIGIN_PR_CHECKS_FIELDS);
        return fakeOk(
          JSON.stringify([
            { id: "chk-1", name: "unit-tests", headSha, status: "completed", conclusion: "success", detailsUrl: "https://ci.example/1" },
          ]),
        );
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    };

    const headSnap = fetchOriginCiAtHead("/tmp", "acme/app", headSha, { runCmd: runHead });
    assert.equal(headSnap.ciStatus, "pass");
    assert.equal(headSnap.passed, 1);
    assert.equal(headCalls.length, 2, "only pr list --search + pr checks needed on direct headSha match");
    assert.equal(ORIGIN_PR_SEARCH_CI_FIELDS, "number,headSha,status");

    // Case 2: mergeCommitSha match probes `origin pr view` only when headSha doesn't match
    const mergeCalls: string[][] = [];
    const runMerge: OriginCmdRunner = (args) => {
      mergeCalls.push(args);
      if (args[1] === "list") {
        return fakeOk(JSON.stringify([{ number: 55, headSha, status: "merged" }]));
      }
      if (args[1] === "view") {
        return fakeOk(JSON.stringify({ number: 55, headSha, mergeCommitSha: mergeSha, ciState: null }));
      }
      if (args[1] === "checks") {
        return fakeOk(
          JSON.stringify([
            { id: "chk-2", name: "build", headSha, status: "completed", conclusion: "success", detailsUrl: "https://ci.example/2" },
          ]),
        );
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    };

    const mergeSnap = fetchOriginCiAtHead("/tmp", "acme/app", mergeSha, { runCmd: runMerge });
    assert.equal(mergeSnap.ciStatus, "pass");
    assert.equal(mergeSnap.passed, 1);
    assert.deepEqual(
      mergeCalls.map((c) => c[1]),
      ["list", "view", "checks"],
    );
  });

  test("collectOriginOutcomesData isolates fetchOriginPrs, fetchOriginCiAtHead, and fetchOriginBranchProtection failures", () => {
    const commit = "abcdef1234567890abcdef1234567890abcdef12";
    const baseOpts = {
      repoSlug: "acme/app",
      windowDays: 30,
      maxPrs: 100,
      reverts: true,
      commit,
      defaultBranch: "main",
      includeCiAndBp: true,
    };

    // PR fetch fails -> CI-at-HEAD and branch protection still run and succeed
    const res1 = collectOriginOutcomesData("/tmp", baseOpts, {
      fetchPrs: () => {
        throw new Error("transient 502 on pr list");
      },
      fetchCiAtHead: () => ({
        repoSlug: "acme/app",
        commit,
        ciStatus: "pass",
        checks: [],
        passed: 2,
        failed: 0,
        pending: 0,
        cancelled: 0,
        skipped: 0,
        detail: "2 checks passed",
      }),
      fetchBranchProtection: () => ({
        branch: "main",
        requirePullRequest: true,
        requiredStatusChecks: ["ci"],
        allowForcePushes: false,
        allowDeletions: false,
        enforceAdmins: true,
      }),
    });
    assert.equal(res1.prs.ok, false);
    assert.equal(res1.ciAtHead?.ciStatus, "pass");
    assert.equal(res1.branchProtection?.requirePullRequest, true);
    assert.match(res1.errors.prs ?? "", /transient 502/);

    // CI-at-HEAD throws -> PR fetch and branch protection still succeed
    const res2 = collectOriginOutcomesData("/tmp", baseOpts, {
      fetchPrs: () => ({ prs: [], truncated: false }),
      fetchCiAtHead: () => {
        throw new Error("ci timeout");
      },
      fetchBranchProtection: () => ({
        branch: "main",
        requirePullRequest: true,
        requiredStatusChecks: [],
        allowForcePushes: false,
        allowDeletions: false,
        enforceAdmins: true,
      }),
    });
    assert.equal(res2.prs.ok, true);
    assert.equal(res2.ciAtHead?.ciStatus, "unavailable");
    assert.equal(res2.branchProtection?.requirePullRequest, true);
    assert.match(res2.errors.ciAtHead ?? "", /ci timeout/);
  });

  test("author.kind === 'app' maps to app/<name> like service_account and matches raw or prefixed filter.authors", () => {
    const appPr = mapOriginPr({
      number: 7,
      headRef: "feature/auto",
      author: { id: "managed-app-1", kind: "app", displayName: "bot-actor" },
      status: "merged",
      createdAt: "2026-12-01T00:00:00Z",
      mergedAt: "2026-12-01T01:00:00Z",
    });
    assert.equal(appPr.author, "app/bot-actor");
    assert.equal(appPr.authorKind, "app");

    const svcPr = mapOriginPr({
      number: 8,
      headRef: "feature/svc",
      author: { id: "svc-1", kind: "service_account", displayName: "deploy-svc" },
      status: "merged",
      createdAt: "2026-12-01T00:00:00Z",
      mergedAt: "2026-12-01T01:00:00Z",
    });
    assert.equal(svcPr.author, "app/deploy-svc");
    assert.equal(svcPr.authorKind, "service_account");

    const defaultFilter: Filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };
    assert.equal(isBotPr(appPr, defaultFilter), true, "untracked app PR is treated as bot");
    assert.equal(isBotPr(svcPr, defaultFilter), true, "untracked service_account PR is treated as bot");

    const rawAuthorFilter: Filter = { branchPrefixes: [], labels: [], authors: ["bot-actor"], coAuthorTrailers: [] };
    assert.equal(isBotPr(appPr, rawAuthorFilter), false, "explicit raw displayName keeps app PR");
    assert.equal(isAgentPr(appPr, rawAuthorFilter), true);

    const prefixedFilter: Filter = { branchPrefixes: [], labels: [], authors: ["app/bot-actor"], coAuthorTrailers: [] };
    assert.equal(isBotPr(appPr, prefixedFilter), false, "explicit app/<name> keeps app PR");
    assert.equal(isAgentPr(appPr, prefixedFilter), true);
  });
});

describe("Wave 7e P0-2: fallback-install and sibling blocked install scoring inversion", () => {
  test("not_run declared install blocked by declaredScriptEscape is emitted before passing fallback and reaches Level 1", async () => {
    const dir = makeTree({ "package.json": JSON.stringify({ name: "demo", scripts: { test: "node -e 'process.exit(0)'" } }) });
    try {
      const audit = makeAudit({ components: [{ id: "pkg", share: 1 }] });
      audit.evidence = [];
      audit.contract = [
        { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "cd /var/live-checkout && pnpm install", source: ".cursor/environment.json install", reason: "declared install", timeoutSec: 300 },
        { id: "cmd-repo-frozen-install", kind: "install", component: "*", cwd: ".", command: "pnpm install --frozen-lockfile", source: "readiness", reason: "frozen fallback", timeoutSec: 300, fallbackFor: "cmd-repo-install" },
        { id: "cmd-pkg-test", kind: "test", component: "pkg", cwd: ".", command: "pnpm test", source: "package.json scripts.test", reason: "test", timeoutSec: 300 },
      ];
      const ex = fakeExecutor(dir, "fresh_copy", (cmd) => {
        if (cmd.includes("pnpm install --frozen-lockfile")) return { exitCode: 0, output: "Done in 1.2s\n", timedOut: false, durationMs: 20 };
        if (cmd === "pnpm test") return { exitCode: 0, output: "      Tests  12 passed (12)\n", timedOut: false, durationMs: 20 };
        throw new Error(`escaped command should never execute: ${cmd}`);
      });

      const results = await runContract(ex, audit.contract, {
        components: new Set(["pkg"]),
        budget: newBudget(10, 60),
        registryValues: [],
        profile: audit.profile!,
        repo: "/var/live-checkout",
      });
      const ordered = orderPhaseResults(results);
      assert.ok(
        ordered.findIndex((r) => r.cmd.id === "cmd-repo-install") < ordered.findIndex((r) => r.cmd.id === "cmd-repo-frozen-install"),
        "blocked/not_run declared install is emitted before fallback install",
      );

      for (const r of ordered) evidenceFromPhase(audit, ex, r, []);
      const states = componentStates(audit, rubric, "pkg");
      assert.equal(states["clean.install"].state, "met");
      assert.equal(states["clean.test"].state, "met");
      const flat = Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v.state]));
      assert.equal(componentLevel(rubric, flat).level, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("passing repo-wide fallback install is not demoted by a later sibling blocked install on the component", () => {
    const audit = makeAudit({ components: [{ id: "pkg", share: 1 }] });
    audit.evidence = [];
    audit.contract = [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "./init.sh", source: ".cursor/environment.json install", reason: "declared install", timeoutSec: 300 },
      { id: "cmd-repo-frozen-install", kind: "install", component: "*", cwd: ".", command: "pnpm install --frozen-lockfile", source: "readiness", reason: "fallback", timeoutSec: 300, fallbackFor: "cmd-repo-install" },
    ];
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "*",
      contractId: "cmd-repo-frozen-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "pass",
      summary: "pnpm install passed",
      exitCode: 0,
    });
    // Later sibling blocked row scoped to `pkg` (as produced when a blocked `*` install is scoped).
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "pkg",
      contractId: "cmd-repo-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "blocked",
      blocked: "credentials scrubbed",
      summary: "blocked",
    });

    const states = componentStates(audit, rubric, "pkg");
    assert.equal(states["clean.install"].state, "met");
  });
});

describe("Wave 7e P2-1: Buildkite test/fixture subdirectories excluded under .buildkite/", () => {
  test("nested tests/testdata/fixtures/__fixtures__/__tests__ under .buildkite/ do not downgrade CI permissions check", () => {
    const dir = makeTree({
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push, pull_request]",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: npm test",
      ].join("\n"),
      ".buildkite/pipelines/release/tests/testdata/sample.pipeline.yaml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/pipelines/release/fixtures/sample.yml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/__fixtures__/sample.yaml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/__tests__/sample.yml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/testdata/sample.yaml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/test/sample.yaml": "steps:\n  - label: fixture\n    command: echo hi\n",
    });
    try {
      const fixturePaths = [
        ".buildkite/pipelines/release/tests/testdata/sample.pipeline.yaml",
        ".buildkite/pipelines/release/fixtures/sample.yml",
        ".buildkite/__fixtures__/sample.yaml",
        ".buildkite/__tests__/sample.yml",
        ".buildkite/testdata/sample.yaml",
        ".buildkite/test/sample.yaml",
      ];
      for (const rel of fixturePaths) {
        assert.equal(isBuildkitePipelineFile(dir, rel), false, `${rel} must be excluded from Buildkite pipelines`);
        assert.equal(isCiFile(rel, dir), false, `${rel} must not be classified as a CI file`);
      }

      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      audit.profile!.ciFiles = [".github/workflows/ci.yml", ...fixturePaths];
      const br = evaluateBlastRadius(dir, audit.profile!);
      assert.equal(br.ciPermissions.outcome, "pass", "Buildkite testdata fixtures must not downgrade ciPermissions to unknown");
      assert.equal(br.ciPermissions.workflows.length, 1, "only the real GitHub Actions workflow is audited");

      // Positive control: a real non-test Buildkite pipeline IS still detected.
      const realPath = ".buildkite/pipelines/release/pipeline.yaml";
      mkdirSync(dirname(join(dir, realPath)), { recursive: true });
      writeFileSync(join(dir, realPath), "steps:\n  - label: deploy\n    command: make deploy\n", "utf8");
      assert.equal(isBuildkitePipelineFile(dir, realPath), true);
      assert.equal(isCiFile(realPath, dir), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Wave 7e P2-2: declaredScriptEscape preserves shell-fed heredoc bodies", () => {
  test("catches escape commands inside bash/sh/zsh and piped-to-shell heredocs while stripping non-shell heredocs", () => {
    const dir = makeTree({
      "scripts/bash-heredoc.sh": [
        "#!/usr/bin/env bash",
        "bash <<EOF",
        "cd /var/live-repo && npm ci",
        "EOF",
      ].join("\n"),
      "scripts/sh-quoted-heredoc.sh": [
        "#!/bin/sh",
        "sh -eu <<'END'",
        "cd /var/live-repo && npm ci",
        "END",
      ].join("\n"),
      "scripts/piped-heredoc.sh": [
        "#!/usr/bin/env bash",
        "cat <<EOF | bash",
        "cd /var/live-repo && npm ci",
        "EOF",
      ].join("\n"),
      "scripts/env-zsh-heredoc.sh": [
        "#!/usr/bin/env bash",
        "env FOO=1 /bin/zsh <<-EOF",
        "\tcd /var/live-repo && npm ci",
        "\tEOF",
      ].join("\n"),
      "scripts/cat-doc-heredoc.sh": [
        "#!/usr/bin/env bash",
        "cat > notes.txt <<EOF",
        "cd /var/live-repo && npm ci",
        "EOF",
      ].join("\n"),
      "scripts/python-heredoc.sh": [
        "#!/usr/bin/env bash",
        "python3 <<EOF",
        'print("cd /var/live-repo")',
        "EOF",
      ].join("\n"),
    });
    try {
      const mk = (script: string) => ({
        kind: "install" as const,
        cwd: ".",
        command: `bash ${script}`,
        source: ".cursor/environment.json install",
      });

      assert.ok(declaredScriptEscape(dir, mk("scripts/bash-heredoc.sh"), "/var/live-repo"), "bash <<EOF body must be inspected");
      assert.ok(declaredScriptEscape(dir, mk("scripts/sh-quoted-heredoc.sh"), "/var/live-repo"), "sh -eu <<'END' body must be inspected");
      assert.ok(declaredScriptEscape(dir, mk("scripts/piped-heredoc.sh"), "/var/live-repo"), "cat <<EOF | bash body must be inspected");
      assert.ok(declaredScriptEscape(dir, mk("scripts/env-zsh-heredoc.sh"), "/var/live-repo"), "env /bin/zsh <<-EOF body must be inspected");
      assert.equal(declaredScriptEscape(dir, mk("scripts/cat-doc-heredoc.sh"), "/var/live-repo"), null, "non-shell cat <<EOF body stays stripped");
      assert.equal(declaredScriptEscape(dir, mk("scripts/python-heredoc.sh"), "/var/live-repo"), null, "non-shell python3 <<EOF body stays stripped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
