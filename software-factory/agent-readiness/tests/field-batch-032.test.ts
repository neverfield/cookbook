import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { runCheck } from "../skill/agent-readiness/scripts/lib/check.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { suppressionWarnings, weakening, weakeningFlags, weakeningText } from "../skill/agent-readiness/scripts/lib/diff.ts";
import { activeComponents } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { findInlineSuppressions } from "../skill/agent-readiness/scripts/lib/patterns.ts";
import { componentPolicy, loadPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { checkBootSmoke } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { hasConcreteDriveSection, instructionContextBudgetSignal, scoreDriveApp, staticSignals, suppressionHygieneSignal } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { renderVerifySkill } from "../skill/agent-readiness/scripts/lib/skill.ts";
import { readiness } from "../support/tools/fixture.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric("2027-01");

function gitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ar-032-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const env = { ...process.env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "init"], { cwd: dir, env });
  return dir;
}

function commitAll(dir: string, message: string): string {
  const env = { ...process.env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", message], { cwd: dir, env });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function serviceClassification(component = "api"): ArchetypeClassification {
  return {
    component,
    path: ".",
    archetype: "service",
    source: "structural",
    exempt: null,
    requiresServiceGates: true,
    signals: ["http server"],
    backingStores: [],
    externalApis: [],
    settleBy: null,
  };
}

describe("0.3.2: service.boot_smoke /healthz-only fallback warning", () => {
  test("warns when smoke falls back to the readiness HTTP probe URL while keeping 2027-01 pass semantics", async () => {
    const port = await freePort();
    const dir = mkdtempSync(join(tmpdir(), "ar-032-boot-"));
    writeFileSync(
      join(dir, "server.mjs"),
      [
        'import { createServer } from "node:http";',
        `const srv = createServer((req, res) => {`,
        '  if (req.url === "/healthz" || req.url === "/healthz/") { res.writeHead(200); res.end("ok"); return; }',
        '  if (req.url === "/api/items") { res.writeHead(200); res.end(JSON.stringify({ items: ["alpha"] })); return; }',
        '  res.writeHead(404); res.end("not found");',
        `});`,
        `srv.listen(${port}, "127.0.0.1");`,
        'process.on("SIGTERM", () => srv.close(() => process.exit(0)));',
      ].join("\n"),
    );
    const policy = componentPolicy(null, "api");
    try {
      const fallbackImplicit = await checkBootSmoke({
        classification: serviceClassification(),
        policy,
        cwd: dir,
        startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
        probe: { kind: "http", url: `http://127.0.0.1:${port}/healthz`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: null,
        networkOff: true,
      });
      assert.equal(fallbackImplicit.outcome, "pass", fallbackImplicit.summary);
      assert.equal(fallbackImplicit.details.smokeFallbackToReadiness, true);
      assert.match(String(fallbackImplicit.details.warning ?? ""), /readiness probe URL.*\/healthz/i);
      assert.match(fallbackImplicit.summary, /warning: smoke check fell back to readiness probe URL.*\/healthz/i);

      const fallbackExplicitSameUrl = await checkBootSmoke({
        classification: serviceClassification(),
        policy,
        cwd: dir,
        startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
        probe: { kind: "http", url: `http://127.0.0.1:${port}/healthz`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: { kind: "http", url: `http://127.0.0.1:${port}/healthz/`, expectedStatus: 200 },
        networkOff: true,
      });
      assert.equal(fallbackExplicitSameUrl.outcome, "pass", fallbackExplicitSameUrl.summary);
      assert.equal(fallbackExplicitSameUrl.details.smokeFallbackToReadiness, true);
      assert.match(fallbackExplicitSameUrl.summary, /warning: smoke check fell back to readiness probe URL/i);

      const distinctSmoke = await checkBootSmoke({
        classification: serviceClassification(),
        policy,
        cwd: dir,
        startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
        probe: { kind: "http", url: `http://127.0.0.1:${port}/healthz`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: { kind: "http", url: `http://127.0.0.1:${port}/api/items`, expectedStatus: 200, bodyContains: "alpha" },
        networkOff: true,
      });
      assert.equal(distinctSmoke.outcome, "pass", distinctSmoke.summary);
      assert.equal(distinctSmoke.details.smokeFallbackToReadiness, false);
      assert.equal(distinctSmoke.details.warning, undefined);
      assert.doesNotMatch(distinctSmoke.summary, /warning:/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("0.3.2: upgraded drive_app signal, policy driveCommand, and draft-skill ## Drive", () => {
  test("recognizes anydev-style unified driver CLI, control-ui/control-cli harnesses, policy driveCommand, offline capture readiness, and weak bare deps", () => {
    const anydevRepo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", start: "node server.js" } }),
      "package-lock.json": "{}",
      "server.js": "export const start = () => {};\n",
      "bin/anydev": "#!/usr/bin/env bash\n# Usage: anydev --help | start | status | smoke | screenshot\necho 'anydev --help'\n",
    });
    const controlRepo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", dev: "vite" } }),
      "package-lock.json": "{}",
      "src/app.js": "export const x = 1;\n",
      "scripts/control-ui-harness.mjs": "// control-ui harness capturing aria-snapshot and screenshot\n",
    });
    const policyDriveRepo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", dev: "vite" } }),
      "package-lock.json": "{}",
      "src/app.js": "export const x = 1;\n",
      ".agent-readiness/policy.json": JSON.stringify({
        schema: "agent-readiness/policy@1",
        components: { web: { archetype: "app", driveCommand: "node scripts/my-runner.mjs --snapshot" } },
      }),
    });
    const bareDepRepo = gitRepo({
      "package.json": JSON.stringify({
        name: "web",
        scripts: { test: "node --test", dev: "vite" },
        devDependencies: { "@playwright/test": "^1.50.0" },
      }),
      "package-lock.json": "{}",
      "src/app.js": "export const x = 1;\n",
    });
    const cliRepo = gitRepo({
      "package.json": JSON.stringify({ name: "my-cli", bin: { "my-cli": "./bin/cli.js" }, scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "bin/cli.js": "#!/usr/bin/env node\nconsole.log('hi');\n",
    });
    try {
      const anydevProfile = buildProfile(anydevRepo, anydevRepo, rubric);
      const anydevScore = scoreDriveApp(anydevRepo, anydevProfile, discoverContract(anydevProfile, anydevRepo, rubric, []));
      assert.equal(anydevScore.signal.found, true);
      assert.match(anydevScore.signal.detail, /anydev-style unified driver CLI, offline capture ready \(bin\/anydev\)/);
      assert.equal(anydevScore.drivers[0].tier, "strong");
      assert.equal(anydevScore.drivers[0].offlineCapture, true);

      const controlProfile = buildProfile(controlRepo, controlRepo, rubric);
      const controlScore = scoreDriveApp(controlRepo, controlProfile, discoverContract(controlProfile, controlRepo, rubric, []));
      assert.equal(controlScore.signal.found, true);
      assert.match(controlScore.signal.detail, /control-ui harness, offline capture ready \(scripts\/control-ui-harness\.mjs\)/);

      const polProfile = buildProfile(policyDriveRepo, policyDriveRepo, rubric);
      const loadedPol = loadPolicy(policyDriveRepo, polProfile);
      assert.ok(loadedPol?.policy, `policy failed to load: ${JSON.stringify(loadedPol?.rejected)}`);
      assert.equal(componentPolicy(loadedPol, "web").driveCommand, "node scripts/my-runner.mjs --snapshot");
      const polScore = scoreDriveApp(policyDriveRepo, polProfile, discoverContract(polProfile, policyDriveRepo, rubric, []), loadedPol);
      assert.equal(polScore.signal.found, true);
      assert.match(polScore.signal.detail, /declared driveCommand \(`node scripts\/my-runner\.mjs --snapshot`\), offline capture ready/);

      const bareProfile = buildProfile(bareDepRepo, bareDepRepo, rubric);
      const bareScore = scoreDriveApp(bareDepRepo, bareProfile, discoverContract(bareProfile, bareDepRepo, rubric, []));
      assert.equal(bareScore.signal.found, true);
      assert.match(bareScore.signal.detail, /bare dependency only — weak/i);
      assert.equal(bareScore.drivers[0].tier, "weak");

      const cliProfile = buildProfile(cliRepo, cliRepo, rubric);
      const cliScore = scoreDriveApp(cliRepo, cliProfile, discoverContract(cliProfile, cliRepo, rubric, []));
      assert.equal(cliScore.signal.found, null);
      assert.match(cliScore.signal.detail, /every assessed component is a CLI.*control-cli/i);
    } finally {
      for (const d of [anydevRepo, controlRepo, policyDriveRepo, bareDepRepo, cliRepo]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("draft-skill renders a structured ## Drive template pointing to non-health flows, feature maps, and companion proof skills", () => {
    const audit = makeAudit({ components: [{ id: "web", share: 1, faults: "pass" }] });
    audit.signals = [
      { id: "drive_app", label: "A scripted way to drive the app", found: true, detail: "anydev-style unified driver CLI, offline capture ready (bin/anydev)" },
    ];
    const rendered = renderVerifySkill(audit, rubric);
    assert.match(rendered.text, /^## Drive$/m);
    assert.match(rendered.text, /anydev-style unified driver CLI/);
    assert.match(rendered.text, /not only answering `\/healthz`/);
    assert.match(rendered.text, /features\/\*\.md/);
    assert.match(rendered.text, /control-ui.*control-cli.*walkthrough-artifacts/);
    assert.equal(hasConcreteDriveSection(rendered.text), true);

    const stubAudit = makeAudit({ components: [{ id: "web", share: 1, faults: "pass" }] });
    stubAudit.signals = [
      { id: "drive_app", label: "A scripted way to drive the app", found: false, detail: "none", undriven: [{ id: "web", surface: "a `dev` script" }] },
    ];
    const stubRendered = renderVerifySkill(stubAudit, rubric);
    assert.match(stubRendered.text, /^## Drive$/m);
    assert.match(stubRendered.text, /unified driver CLI/);
    assert.equal(hasConcreteDriveSection(stubRendered.text), false);
  });
});

describe("0.3.2: suppression_hygiene signal and readiness diff suppression regression warning", () => {
  test("counts inline suppressions across supported languages in non-test product code only and ignores string literals", () => {
    assert.equal(findInlineSuppressions('const msg = "// eslint-disable-next-line";', "src/a.ts").length, 0);
    assert.equal(findInlineSuppressions("// eslint-disable-next-line no-console", "src/a.ts")[0]?.kind, "eslint-disable");
    assert.equal(findInlineSuppressions("const x = 1; // @ts-ignore", "src/a.ts")[0]?.kind, "@ts-ignore");
    assert.equal(findInlineSuppressions("x = foo()  # type: ignore[arg-type]", "src/a.py")[0]?.kind, "# type: ignore");
    assert.equal(findInlineSuppressions("#[allow(dead_code)]", "src/lib.rs")[0]?.kind, "#[allow]");
    assert.equal(findInlineSuppressions("func f() {} //nolint:errcheck", "pkg/a.go")[0]?.kind, "//nolint");

    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "src/service.ts": [
        "// eslint-disable-next-line @typescript-eslint/no-explicit-any",
        "export function parse(v: any) {",
        "  // @ts-ignore",
        "  return v.toString();",
        "}",
      ].join("\n"),
      "src/worker.py": [
        "def run(x):",
        "    return x  # type: ignore",
        "    # noqa: E501",
      ].join("\n"),
      "src/lib.rs": "#[allow(clippy::unwrap_used)]\npub fn f() {}\n",
      "src/handler.go": "package h\nfunc H() {} //nolint:errcheck\n",
      // Test files and string literals must NOT be counted
      "test/service.test.ts": "// eslint-disable-next-line no-console\n// @ts-ignore\nexport const t = 1;\n",
      "src/docs_str.ts": 'export const note = "// eslint-disable-next-line @ts-ignore";\n',
    });
    try {
      const profile = buildProfile(repo, repo, rubric);
      const sig = suppressionHygieneSignal(repo, ["package.json", "package-lock.json", "src/service.ts", "src/worker.py", "src/lib.rs", "src/handler.go", "test/service.test.ts", "src/docs_str.ts"], profile);
      assert.equal(sig.id, "suppression_hygiene");
      assert.equal(sig.found, false);
      assert.match(sig.detail, /^6 inline lint\/type suppressions across 4 files \(.*\/1k lines — high density/);

      const report = reportFor(makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] }));
      const auditWithSup = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
      auditWithSup.signals = [sig];
      const reportWithSup = reportFor(auditWithSup);
      assert.deepEqual(validateAgainst("report", reportWithSup), []);
      assert.equal(reportWithSup.maturity.level, 2, "suppression_hygiene is purely informational and never lowers a level");
      assert.ok(reportWithSup.details.engineeringGaps?.some((g) => g.kind === "suppression_hygiene"));
      assert.ok(report);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("readiness diff emits a non-gating suppression regression warning when net-new product suppressions are added", () => {
    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "src/app.ts": "export function add(a: number, b: number) {\n  return a + b;\n}\n",
      "test/app.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("add", () => assert.equal(1 + 1, 2));\n',
    });
    try {
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      const firstAudit = readiness(repo, ["audit", "--tier", "read-only"]);
      assert.equal(firstAudit.code, 0, firstAudit.out);

      // Add suppressions in product code and test code
      writeFileSync(
        join(repo, "src/app.ts"),
        "// eslint-disable-next-line @typescript-eslint/no-explicit-any\nexport function add(a: any, b: any) {\n  // @ts-ignore\n  return a + b;\n}\n",
      );
      writeFileSync(
        join(repo, "test/app.test.ts"),
        '// eslint-disable-next-line no-console\nimport test from "node:test";\nimport assert from "node:assert/strict";\ntest("add", () => assert.equal(1 + 1, 2));\n',
      );
      const nextSha = commitAll(repo, "add inline suppressions");

      const w = weakening(repo, baseSha, nextSha, ["ts"]);
      assert.equal(w.newSuppressions.length, 2, "only product-code suppressions count");
      assert.deepEqual(weakeningFlags(w), [], "inline suppressions never trip hard test-weakening flags");
      const warnings = suppressionWarnings(w);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /suppression regression: 2 new inline lint\/type suppressions.*src\/app\.ts/);
      assert.match(weakeningText(w), /Warning: 2 new inline lint\/type suppressions/);

      // Re-audit and run live `readiness diff`
      const secondAudit = readiness(repo, ["audit", "--tier", "read-only"]);
      assert.equal(secondAudit.code, 0, secondAudit.out);
      const diffRes = readiness(repo, ["diff"]);
      assert.equal(diffRes.code, 0, `suppression regression warning must stay non-gating (exit 0): ${diffRes.out}`);
      assert.match(diffRes.out, /Warning: suppression regression: 2 new inline lint\/type suppressions/);

      // Moving the exact same suppression within the same file must not report a regression
      writeFileSync(
        join(repo, "src/app.ts"),
        "export const header = true;\n// eslint-disable-next-line @typescript-eslint/no-explicit-any\nexport function add(a: any, b: any) {\n  // @ts-ignore\n  return a + b;\n}\n",
      );
      const movedSha = commitAll(repo, "move existing suppressions without adding new ones");
      const movedW = weakening(repo, nextSha, movedSha, ["ts"]);
      assert.equal(movedW.newSuppressions.length, 0);
      assert.deepEqual(suppressionWarnings(movedW), []);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("0.3.2: instruction_context_budget signal", () => {
  test("counts root instruction files plus always-applied .cursor/rules while excluding conditional rules, and surfaces bloat tips", async () => {
    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "src/index.js": "export const ok = true;\n",
      "AGENTS.md": "word ".repeat(400),
      "CLAUDE.md": "guide ".repeat(300),
      ".cursor/rules/always-one.mdc": "---\ndescription: Global style\nalwaysApply: true\n---\n\n" + "rule ".repeat(900),
      ".cursor/rules/always-two.mdc": "---\ndescription: Global safety\nalwaysApply: true\n---\n\n" + "check ".repeat(700),
      ".cursor/rules/scoped.mdc": "---\ndescription: SQL only\nglobs: **/*.sql\nalwaysApply: false\n---\n\n" + "sql ".repeat(1500),
    });
    try {
      const files = [
        "package.json",
        "package-lock.json",
        "src/index.js",
        "AGENTS.md",
        "CLAUDE.md",
        ".cursor/rules/always-one.mdc",
        ".cursor/rules/always-two.mdc",
        ".cursor/rules/scoped.mdc",
      ];
      const sig = instructionContextBudgetSignal(repo, files);
      assert.equal(sig.id, "instruction_context_budget");
      assert.equal(sig.found, false);
      assert.match(sig.detail, /^2300 always-loaded words across 4 files \(over 2000-word budget/);
      assert.match(sig.detail, /AGENTS\.md: 400 words/);
      assert.match(sig.detail, /CLAUDE\.md: 300 words/);
      assert.match(sig.detail, /2 always-applied \.cursor\/rules\/ files: 1600 words/);
      assert.match(sig.detail, /1 scoped\/conditional rule file excluded/);

      const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
      audit.signals = [sig];
      const r = reportFor(audit);
      assert.deepEqual(validateAgainst("report", r), []);
      assert.equal(r.maturity.level, 2, "instruction_context_budget is informational only");
      assert.ok(r.details.engineeringGaps?.some((g) => g.kind === "instruction_context_budget"));

      const checkRes = await runCheck({ repo, layer: "0", budgetSec: 30 });
      assert.ok(checkRes.findings.some((f) => f.id === "signal.instruction_context_budget"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("0.3.2: L4 review-capacity roadmap pointer", () => {
  test("adds Level 4 roadmap rollout item and engineering gap pointing to reviewer proof skills when latency or backlog exceeds 1.5x, and closes on recovery", () => {
    const audit = makeAudit({
      rubric: "2027-01",
      components: [{ id: "app", share: 1, faults: "pass" }],
    });
    audit.level4Outcomes = {
      app: {
        verdict: "not_met",
        teamTargetsApplyToLevel: 4,
        agent: { opened: 25, merged: 22 },
        control: { opened: 25, merged: 22 },
        reviewCapacity: {
          met: false,
          latencyRatio: 2.1,
          maxLatencyRatio: 1.5,
          backlogRatio: 1.8,
          maxBacklogRatio: 1.5,
          reasons: [
            "agent median merge latency (4.2d) is 2.1x control (2d), above the 1.5x review-capacity limit",
            "open PR backlog (18) grew 1.8x over baseline (10), above the 1.5x capacity guard",
          ],
        },
        reasons: ["agent median merge latency (4.2d) is 2.1x control (2d), above the 1.5x review-capacity limit"],
      },
    };

    const comps = audit.profile!.components;
    const states = new Map(comps.map((c) => [c.id, componentStates(audit, rubric, c.id)]));
    const active = activeComponents(rubric, comps, []);
    const res = updateRoadmap(null, { audit, rubric, components: comps, states, active, outcomes: null });
    const item = res.roadmap.items.find((i) => i.id === "review_capacity:repo");
    assert.ok(item, "expected review_capacity:repo roadmap step");
    assert.equal(item.kind, "rollout");
    assert.equal(item.template, "review_capacity");
    assert.match(item.why, /2\.1x/);
    assert.match(item.unlocks, /walkthrough-artifacts.*control-ui.*control-cli/);
    assert.ok(item.steps.some((s) => /walkthrough-artifacts/.test(s.detail) && /control-ui/.test(s.detail) && /control-cli/.test(s.detail)));
    assert.deepEqual(validateAgainst("roadmap", res.roadmap), []);

    const report = reportFor(audit);
    assert.deepEqual(validateAgainst("report", report), []);
    assert.equal(report.roadmap.items.find((i) => i.id === "review_capacity:repo")?.level, 4);
    assert.ok(report.details.engineeringGaps?.some((g) => g.kind === "review_capacity" && /walkthrough-artifacts/.test(g.action)));
    const md = renderMarkdown(report, rubric);
    assert.match(md, /Adopt reviewer proof artifacts to relieve Level 4 review bottlenecks/);

    // Recovery closes the roadmap step cleanly
    const recoveredAudit = makeAudit({
      id: "aud-2026-12-01-abc1234-0002",
      rubric: "2027-01",
      components: [{ id: "app", share: 1, faults: "pass" }],
    });
    recoveredAudit.level4Outcomes = {
      app: {
        verdict: "met",
        teamTargetsApplyToLevel: 4,
        agent: { opened: 25, merged: 23 },
        control: { opened: 25, merged: 23 },
        reviewCapacity: { met: true, latencyRatio: 1.1, maxLatencyRatio: 1.5, backlogRatio: 1.1, maxBacklogRatio: 1.5, reasons: [] },
        reasons: [],
      },
    };
    const r2 = updateRoadmap(res.roadmap, {
      audit: recoveredAudit,
      rubric,
      components: recoveredAudit.profile!.components,
      states: new Map(recoveredAudit.profile!.components.map((c) => [c.id, componentStates(recoveredAudit, rubric, c.id)])),
      active: activeComponents(rubric, recoveredAudit.profile!.components, []),
      outcomes: null,
    });
    assert.equal(r2.roadmap.items.find((i) => i.id === "review_capacity:repo")?.status, "done");
  });
});
