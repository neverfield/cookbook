import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { evaluateBlastRadius } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import {
  ORIGIN_PR_LIST_FIELDS,
  ORIGIN_PR_SEARCH_FIELDS,
  fetchOriginPrs,
  hydrateOriginAgentPrFiles,
  mapOriginPr,
  parseOriginRulesets,
} from "../skill/agent-readiness/scripts/lib/origin.ts";
import type { OriginCmdResult, OriginCmdRunner, OriginMaybeAsyncCmdRunner } from "../skill/agent-readiness/scripts/lib/origin.ts";
import { computeOutcomes } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import type { Filter } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { addDays, today } from "../skill/agent-readiness/scripts/lib/util.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric("2027-01");

function fakeOk(stdout: string): OriginCmdResult {
  return { ok: true, exitCode: 0, stdout, stderr: "", notInstalled: false };
}

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ar-wave7f-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  return dir;
}

describe("Wave 7f: lean Origin PR list, --search fast fallback & --label routing", () => {
  test("ORIGIN_PR_LIST_FIELDS drops heavy N+1 reviews/latestReviews/commits while ORIGIN_PR_SEARCH_FIELDS keeps labels and only search-safe fields", () => {
    const listFields = ORIGIN_PR_LIST_FIELDS.split(",");
    for (const heavyOrInvalid of ["reviews", "latestReviews", "commits", "files", "labels"]) {
      assert.ok(!listFields.includes(heavyOrInvalid), `ORIGIN_PR_LIST_FIELDS must omit ${heavyOrInvalid}`);
    }
    for (const required of ["reviewDecision", "mergeCommitSha", "ciState", "changedFiles"]) {
      assert.ok(listFields.includes(required), `ORIGIN_PR_LIST_FIELDS must keep ${required}`);
    }

    const searchFields = ORIGIN_PR_SEARCH_FIELDS.split(",");
    assert.ok(searchFields.includes("labels"), "ORIGIN_PR_SEARCH_FIELDS must include labels");
    for (const rejected of ["mergedBy", "mergeCommitSha", "reviews", "latestReviews", "commits", "files", "ciState"]) {
      assert.ok(!searchFields.includes(rejected), `ORIGIN_PR_SEARCH_FIELDS must omit search-rejected ${rejected}`);
    }
  });

  test("fetchOriginPrs falls back to fast --search on ETIMEDOUT and preserves reviewDecision + labels", () => {
    const calls: string[][] = [];
    const recentDate = `${addDays(today(), -4)}T12:00:00Z`;
    const runCmd: OriginCmdRunner = (args) => {
      calls.push(args);
      if (!args.includes("--search")) {
        return {
          ok: false,
          exitCode: null,
          stdout: "",
          stderr: "origin command timed out (ETIMEDOUT)",
          notInstalled: false,
        };
      }
      assert.equal(args[args.indexOf("--json") + 1], ORIGIN_PR_SEARCH_FIELDS);
      return fakeOk(
        JSON.stringify([
          {
            number: 201,
            title: "feat: fast search pr",
            headRef: "cursor/fast-path",
            author: { id: "u1", kind: "user", displayName: "alice" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            additions: 20,
            deletions: 5,
            changedFiles: 2,
            reviewDecision: "CHANGES_REQUESTED",
            labels: [{ name: "agent-generated" }],
          },
        ]),
      );
    };

    const res = fetchOriginPrs("/tmp", "acme/app", 30, 500, { reverts: false, runCmd });
    assert.equal(calls.length, 2, "primary timed out and fell back to --search");
    assert.equal(res.usedSearchFallback, true);
    assert.equal(res.prs.length, 1);
    assert.equal(res.prs[0].changesRequested, true, "reviewDecision alone sets changesRequested");
    assert.deepEqual(res.prs[0].labels, ["agent-generated"]);
  });

  test("fetchOriginPrs with useSearch routes directly to --search so --label filters match Origin PRs", () => {
    const calls: string[][] = [];
    const recentDate = `${addDays(today(), -2)}T12:00:00Z`;
    const runCmd: OriginCmdRunner = (args) => {
      calls.push(args);
      assert.ok(args.includes("--search"), "useSearch must query --search directly");
      assert.equal(args[args.indexOf("--json") + 1], ORIGIN_PR_SEARCH_FIELDS);
      return fakeOk(
        JSON.stringify([
          {
            number: 301,
            title: "feat: labeled bot pr",
            headRef: "feature/labeled",
            author: { id: "u1", kind: "user", displayName: "alice" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            changedFiles: 1,
            labels: [{ name: "ai-agent" }],
          },
          {
            number: 302,
            title: "feat: unlabeled pr",
            headRef: "feature/human",
            author: { id: "u2", kind: "user", displayName: "bob" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            changedFiles: 1,
            labels: [],
          },
        ]),
      );
    };

    const res = fetchOriginPrs("/tmp", "acme/app", 30, 500, { reverts: false, useSearch: true, runCmd });
    assert.equal(calls.length, 1);
    const filter: Filter = { branchPrefixes: [], labels: ["ai-agent"], authors: [], coAuthorTrailers: [] };
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.profile!.components[0].path = ".";
    const snap = computeOutcomes(res.prs, audit.profile!.components, rubric, filter, 30, "origin");
    assert.equal(snap.agent.opened, 1, "label filter matches labeled Origin PR via --search");
    assert.equal(snap.control.opened, 1);
    assert.equal(snap.byComponent.app.opened, 1);
  });
});

describe("Wave 7f: bounded concurrency in hydrateOriginAgentPrFiles and Origin ruleset issue label", () => {
  test("hydrateOriginAgentPrFiles runs with bounded concurrency and separates skippedByBudget from failed", async () => {
    const recentDate = `${addDays(today(), -1)}T12:00:00Z`;
    const filter: Filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };
    const prs = Array.from({ length: 10 }, (_, i) =>
      mapOriginPr({
        number: 400 + i,
        headRef: `cursor/pr-${i}`,
        author: { id: "u1", kind: "user", displayName: "alice" },
        status: "merged",
        createdAt: recentDate,
        mergedAt: recentDate,
        changedFiles: 1,
      }),
    );

    let inFlight = 0;
    let peakInFlight = 0;
    const runCmd: OriginMaybeAsyncCmdRunner = async (args) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      const num = Number(args[2]);
      if (num === 405) {
        return { ok: false, exitCode: 1, stdout: "", stderr: "unavailable", notInstalled: false };
      }
      return fakeOk(`packages/pkg-${num % 2}/index.ts\n`);
    };

    const stats = await hydrateOriginAgentPrFiles("/tmp", prs, filter, {
      maxPrs: 7,
      budgetMs: 10_000,
      concurrency: 4,
      runCmd,
    });
    assert.ok(peakInFlight > 1, `expected concurrent hydration, got peak ${peakInFlight}`);
    assert.ok(peakInFlight <= 4, `expected concurrency <= 4, got peak ${peakInFlight}`);
    assert.equal(stats.hydrated, 6);
    assert.equal(stats.failed, 1);
    assert.equal(stats.skippedByBudget, 3);
    assert.equal(stats.skipped, 4);
  });

  test("live Origin ruleset blast-radius issues report file as 'origin rulesets' instead of '.github/rulesets'", () => {
    const dir = makeTree({
      "ORIGIN_CODEOWNERS": "* @org/owners\n",
      "origin.ci.ts": "export default { jobs: [] };\n",
    });
    try {
      const bp = parseOriginRulesets(
        [
          {
            id: "rs-1",
            name: "main-merge",
            enforcement: "active",
            kind: "merge_branch",
            includedRefNames: ["refs/heads/main"],
            rules: [{ ruleType: "pull_request" }],
          },
        ],
        "main",
      );
      assert.equal(bp?.sourceLabel, "origin rulesets");

      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      audit.profile!.ciFiles = ["origin.ci.ts"];
      const br = evaluateBlastRadius(dir, audit.profile!, { branchProtection: bp });
      assert.equal(br.branchProtection.source, "live_snapshot");
      assert.equal(br.branchProtection.sourceFile, null);
      const bpIssue = br.issues.find((i) => i.area === "branch_protection");
      assert.ok(bpIssue, "expected missing required status checks issue");
      assert.equal(bpIssue.file, "origin rulesets");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
