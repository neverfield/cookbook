import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { auditGithubWorkflowPermissions, checkCodeownersCoverage } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { addContractCommand, discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose, isDiskNearlyFull } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { structuralArtifacts } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { instructionKey } from "../skill/agent-readiness/scripts/lib/instructions.ts";
import { reproOf } from "../skill/agent-readiness/scripts/lib/model.ts";
import { scopedCommand } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { componentTestFiles } from "../skill/agent-readiness/scripts/lib/plan/test-files.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { buildProfile, classifyProfileArchetypes, detectBackingStores, isPinnedSemver } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { redact } from "../skill/agent-readiness/scripts/lib/redact.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { cleanWorktreeArtifactsSince, snapshotWorktreeArtifacts } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates, repoStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { scanText } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { checkApiBreakingDiff, checkEmulatedDeps, checkExternalApiFidelity, checkMigrationsAndContracts, checkOfflineStubs } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { scoreDriveApp, staticSignals } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { instructionItems } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { Component, Evidence, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { listFiles } from "../skill/agent-readiness/scripts/lib/util.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions from the second batch of blinded end-user audits of 0.3.1 on public repositories
// plus Opus R2 follow-ups: each test guards a universal root-cause fix with minimal synthetic fixtures.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "field-batch-2-"));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function comp(partial: Partial<Component> & Pick<Component, "id" | "path" | "language">): Component {
  return {
    manifest: partial.manifest ?? "package.json",
    lockfile: partial.lockfile ?? null,
    scripts: partial.scripts ?? {},
    changes: partial.changes ?? 10,
    changeShare: partial.changeShare ?? 1,
    assessed: partial.assessed ?? true,
    ...partial,
  };
}

function makeClassification(overrides: Partial<ArchetypeClassification> & Pick<ArchetypeClassification, "component" | "archetype">): ArchetypeClassification {
  return {
    path: ".",
    source: "structural",
    exempt: overrides.archetype === "library" ? "library_component" : null,
    requiresServiceGates: overrides.archetype === "service" || overrides.archetype === "app",
    signals: [],
    backingStores: [],
    externalApis: [],
    settleBy: null,
    ...overrides,
  };
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("P0: seal headline limit, Undetermined reconciliation, loopback 5xx, ENOSPC, worktree cleanup, JSON Schema arrays, minified secrets", () => {
  test("executive.headline stays <= 400 chars even with many failing Level 2 conditions and long component names", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      components: [
        { id: "skaffold-super-long-service-component-name-alpha", share: 0.6, test: "pass", lint: "pass", faults: "fail", archetype: "service" },
        { id: "skaffold-super-long-service-component-name-beta", share: 0.4, test: "pass", lint: "pass", faults: "fail", archetype: "service" },
      ],
    });
    audit.serviceChecks = {
      "skaffold-super-long-service-component-name-alpha": [
        { checkId: "service.emulated_deps", component: "skaffold-super-long-service-component-name-alpha", outcome: "not_met", summary: "no emulation", details: {} },
        { checkId: "service.offline_stubs", component: "skaffold-super-long-service-component-name-alpha", outcome: "not_met", summary: "no stubs", details: {} },
        { checkId: "service.boot_smoke", component: "skaffold-super-long-service-component-name-alpha", outcome: "not_met", summary: "no boot", details: {} },
        { checkId: "service.migrations_and_contracts", component: "skaffold-super-long-service-component-name-alpha", outcome: "not_met", summary: "drift", details: {} },
      ],
    };
    const report = reportFor(audit);
    assert.ok(report.executive.headline.length <= 400, `headline exceeded 400 chars: ${report.executive.headline.length}`);
  });

  test("Undetermined verdicts emit outcome: undetermined, level: null, and Part 5 'What keeps Level 1 undetermined:'", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      toolchainPinned: false,
      components: [{ id: "app", share: 1, test: "fail", testFiles: 3, archetype: "library" }],
    });
    const testEv = audit.evidence.find((e) => e.condition === "clean.test")!;
    testEv.attribution = { verdict: "undetermined", basis: "known_cause", detail: "feature `edition2024` is required" };
    const report = reportFor(audit);
    assert.equal(report.maturity.level, null);
    assert.equal(report.maturity.status, "undetermined");
    assert.equal(report.maturity.outcome, "undetermined");
    const md = renderMarkdown(report, rubric);
    assert.match(md, /What keeps Level 1 undetermined:/);
    assert.doesNotMatch(md, /What holds the repo at Level 0:/);
    assert.ok(report.explanations?.some((x) => /undetermined/i.test(x.result)));
  });

  test("loopback HTTP 5xx from unit tests is never classified as package mirror network failure, and network-on attribution omits contradiction", () => {
    const out = "=== RUN TestUpload\n    upload_test.go:42: POST http://127.0.0.1:41234/api: received status code 500 Internal Server Error\n--- FAIL: TestUpload (0.01s)\nFAIL";
    const d = diagnose(out, false, "test", 1);
    assert.notEqual(d.cause, "network", "loopback httptest 500 must not be attributed to package mirror");

    const attr = attribute(
      {
        result: "fail",
        kind: "test",
        command: "go test ./...",
        summary: "test failed",
        where: "disposable_vm",
        network: "on",
        diagnosis: { cause: "network", detail: "a test tried to reach the network", fromTool: false },
      },
      "audit",
    );
    assert.ok(attr);
    assert.doesNotMatch(attr.detail, /a run with the network on would settle/);
  });

  test("ENOSPC / No space left on device is diagnosed with disk limit and isDiskNearlyFull checks real free space", () => {
    const out = 'test disk_full ... FAILED\nOs { code: 28, kind: StorageFull, message: "No space left on device" }';
    const d1 = diagnose(out, false, "test", 101);
    assert.equal(d1.cause, "resource");
    assert.equal(d1.limit, "disk");

    const d2 = diagnose(out, false, "test", 101, { ignoreDisk: true });
    assert.notEqual(d2.limit, "disk");
    assert.equal(isDiskNearlyFull([tmpdir()]), false, "normal VM tmpdir with ample space is not nearly full");
  });

  test("cleanWorktreeArtifactsSince removes newly-created untracked artifacts while preserving pre-existing files and caches", () => {
    const dir = repo({
      "existing.txt": "keep\n",
      "node_modules/pkg/index.js": "export const x = 1;\n",
    });
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "existing.txt"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
    const snap = snapshotWorktreeArtifacts(dir);
    writeFileSync(join(dir, "test.log"), "failed offline run output\n");
    writeFileSync(join(dir, "node_modules/pkg/cache.json"), "{}\n");
    cleanWorktreeArtifactsSince(dir, snap);
    assert.equal(existsSync(join(dir, "test.log")), false, "new untracked artifact removed");
    assert.equal(existsSync(join(dir, "existing.txt")), true, "pre-existing file preserved");
    assert.equal(existsSync(join(dir, "node_modules/pkg/cache.json")), true, "dependency cache preserved");
  });

  test("api.breaking_diff treats identical array-valued JSON Schema type fields and unchanged specs as non-breaking", () => {
    const schemaText = JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { name: { type: ["string", "null"] } },
    });
    const dir = repo({ "schemas/config.schema.json": schemaText });
    const r = checkApiBreakingDiff({
      classification: makeClassification({ component: "app", archetype: "app" }),
      repo: dir,
      tree: dir,
      files: ["schemas/config.schema.json"],
      baseTexts: { "schemas/config.schema.json": schemaText },
    });
    assert.equal(r.outcome, "pass");

    const headModified = JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { name: { type: ["null", "string"] }, extra: { type: "number" } },
    });
    writeFileSync(join(dir, "schemas/config.schema.json"), headModified);
    const r2 = checkApiBreakingDiff({
      classification: makeClassification({ component: "app", archetype: "app" }),
      repo: dir,
      tree: dir,
      files: ["schemas/config.schema.json"],
      baseTexts: { "schemas/config.schema.json": schemaText },
    });
    assert.equal(r2.outcome, "pass", "reordered identical union type array must not trigger a breaking diff");
  });

  test("secret assignment regex does not span across closing quotes into minified JS code", () => {
    const minified = `e.a.createElement("label",null,"Password:"),h?e.a.createElement("div",{className:"foo"},"bar"):null`;
    assert.equal(scanText(minified).length, 0);
    assert.equal(redact(minified), minified);
  });
});

describe("P1: exclusions, dual-root manifests, archetypes/drive_app/external_fidelity, service gating, CI/contract/blast-radius/MSRV", () => {
  test("codelab/, vendor/, docs-v2/ are excluded from artifacts, isolation, and gitignored paths are skipped in instructions", () => {
    const dir = repo({
      ".gitignore": ".triage/\n",
      "AGENTS.md": "See `.triage/notes.md` and run `npm audit`.\n",
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "vendor/lib/app.ts": "export const x = '127.0.0.1:8080';\n",
      "codelab/demo/package.json": JSON.stringify({ name: "demo" }),
      "docs-v2/site/package.json": JSON.stringify({ name: "docs-v2" }),
      "examples/ex/main.go": "package main\n",
      "src/index.ts": "export const ok = true;\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    assert.ok(!profile.components.some((c) => /codelab|docs-v2|vendor|examples/.test(c.path)));
    const items = instructionItems(dir, profile);
    assert.ok(!items.some((i) => i.kind === "path" && i.text.includes(".triage")), "gitignored path skipped");
    const auditItem = items.find((i) => i.kind === "command" && /npm audit/.test(i.text));
    if (auditItem) assert.equal(auditItem.category, "needs_access");
    const artifacts = structuralArtifacts(["vendor/a/Dockerfile", "codelab/b/openapi.yaml", "examples/c/docker-compose.yml", "api/openapi.yaml"], ".");
    assert.deepEqual(artifacts.apiSpecs, ["api/openapi.yaml"]);
    const sigs = staticSignals(dir, profile, []);
    const iso = sigs.find((s) => s.id === "isolation");
    assert.equal(iso?.found, true, `vendor hardcoded port should be ignored: ${iso?.detail}`);
  });

  test("dual root manifests at '.' scope test files and repro setup commands by ecosystem", () => {
    const rustComp = comp({ id: "fresh", path: ".", language: "rust", manifest: "Cargo.toml", lockfile: "Cargo.lock", changeShare: 0.9 });
    const docsComp = comp({ id: "fresh-docs", path: ".", language: "ts", manifest: "package.json", lockfile: "bun.lock", changeShare: 0.1 });
    const files = ["crates/fresh-editor/plugins/tests/a.test.ts", "crates/fresh-editor/src/lib.rs", "docs/index.md"];
    const docsTests = componentTestFiles(files, { components: [rustComp, docsComp], satellites: [] }, docsComp);
    assert.equal(docsTests.length, 0, "JS/TS component at '.' must not steal test files inside Rust crates/");

    const at = "2026-10-27T15:00:00.000Z";
    const evBun: Evidence = { id: "ev-001", at, checkId: "bootstrap.cold_replay", condition: "clean.install", component: "*", kind: "install", command: "bun install --frozen-lockfile", cwd: ".", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "ok" };
    const evCargo: Evidence = { id: "ev-002", at, checkId: "verify.canonical_interface", condition: "commands", component: "fresh", kind: "lint", command: "cargo fmt --check", cwd: ".", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "ok" };
    const repro = reproOf({ evidence: [evBun, evCargo], environment: { image: null, containerRuntime: null, registryEnv: [], inheritEnv: false } }, evCargo);
    assert.ok(repro && !repro.includes("bun install"), `Rust repro must not prepend bun install: ${repro}`);
  });

  test("archetypes classify Electron as app, internal schema.json as non-service, CLI exempt from drive_app & external_fidelity", () => {
    const dir = repo({
      "desktop/package.json": JSON.stringify({ name: "desktop", main: "dist/main.js", dependencies: { electron: "^31.0.0" } }),
      "desktop/src/main.ts": "export const app = 1;\n",
      "plugins/schemas/package.schema.json": JSON.stringify({ type: "object" }),
      "Cargo.toml": '[package]\nname = "tool"\nversion = "0.1.0"\n',
      "src/main.rs": "fn main() {}\n",
    });
    const desktopComp = comp({ id: "desktop", path: "desktop", language: "ts", manifest: "desktop/package.json", changeShare: 0.5 });
    const rustComp = comp({ id: "tool", path: ".", language: "rust", manifest: "Cargo.toml", changeShare: 0.5 });
    const profile: Profile = {
      repoType: "monorepo",
      packageManager: null,
      manifests: ["desktop/package.json", "Cargo.toml"],
      lockfiles: [],
      environmentJson: null,
      historyDays: 90,
      totalChanges: 20,
      components: [desktopComp, rustComp],
      satellites: [],
      instructionFiles: [],
      ciFiles: [],
      toolchain: { pinned: true, files: [], missing: [] },
    };
    const cls = classifyProfileArchetypes(dir, profile, listFiles(dir));
    assert.equal(cls.desktop?.archetype, "app");
    assert.notEqual(cls.tool?.archetype, "service");

    const cliDir = repo({
      "go.mod": "module example.com/goreleaser\ngo 1.24\n",
      "main.go": "package main\nfunc main() {}\n",
    });
    const cliProfile = buildProfile(cliDir, cliDir, rubric);
    const drive = scoreDriveApp(cliDir, cliProfile, []);
    assert.equal(drive.applicableApps.length, 0);
    assert.doesNotMatch(drive.signal.detail, /pure library/i);

    const ext = checkExternalApiFidelity({
      classification: makeClassification({ component: "goreleaser", archetype: "cli", externalApis: ["github"] }),
      policy: componentPolicy(null, "goreleaser"),
      tree: cliDir,
      files: ["main.go"],
    });
    assert.equal(ext.outcome, "exempt");
  });

  test("drive_app ignores self-dependency in Flask and non-server dev script like nub", () => {
    const flaskDir = repo({
      "pyproject.toml": '[project]\nname = "Flask"\nversion = "3.1.0"\ndependencies = ["werkzeug>=3.1"]\n[project.optional-dependencies]\ndev = ["flask", "pytest"]\n',
      "src/flask/__init__.py": "class Flask: pass\n",
    });
    const flaskProfile = buildProfile(flaskDir, flaskDir, rubric);
    const flaskDrive = scoreDriveApp(flaskDir, flaskProfile, []);
    assert.equal(flaskDrive.applicableApps.length, 0);

    const zodDir = repo({
      "package.json": JSON.stringify({ name: "zod", packageManager: "nub@0.8.3", scripts: { dev: "nub dev" } }),
      "src/index.ts": "export const z = 1;\n",
    });
    const zodProfile = buildProfile(zodDir, zodDir, rubric);
    const zodDrive = scoreDriveApp(zodDir, zodProfile, []);
    assert.equal(zodDrive.applicableApps.length, 0);
  });

  test("service checks return blocked on timeout and undetermined on 0-test runs", async () => {
    const dir = repo({ "go.mod": "module example.com/svc\ngo 1.24\n" });
    const cls = makeClassification({ component: "svc", archetype: "service", backingStores: ["postgres"], externalApis: ["stripe"] });
    const policy = componentPolicy(null, "svc");

    const zeroEmulated = await checkEmulatedDeps({
      classification: cls,
      policy,
      tree: dir,
      testFiles: [],
      networkOff: true,
      hasEmulatedDeps: true,
      runOnce: async () => ({ exitCode: 0, timedOut: false, durationMs: 10, output: "?   \texample.com/svc\t[no test files]\n" }),
      resetDeps: () => ({ ok: true }),
    });
    assert.equal(zeroEmulated.outcome, "undetermined");

    const timedOutRes = await checkEmulatedDeps({
      classification: cls,
      policy,
      tree: dir,
      testFiles: ["svc_test.go"],
      networkOff: true,
      hasEmulatedDeps: true,
      runOnce: async () => ({ exitCode: null, timedOut: true, durationMs: 5000, output: "" }),
      resetDeps: () => ({ ok: true }),
    });
    assert.equal(timedOutRes.outcome, "blocked");
    assert.equal(timedOutRes.blockedReason, "timeout");

    const zeroStubs = checkOfflineStubs({
      classification: makeClassification({ component: "svc", archetype: "service", externalApis: [] }),
      policy,
      tree: dir,
      files: [],
      networkOff: true,
      offlineTestPassed: true,
      offlineTestOutput: "?   \texample.com/svc\t[no test files]\n",
    });
    assert.equal(zeroStubs.outcome, "undetermined");
  });

  test("packageManager overrides lockfile (nub unsupported), contract add accepts Makefile targets & pyproject sections, CI YAML inline comments & SARIF & goreleaser --snapshot work", () => {
    const nubDir = repo({
      "package.json": JSON.stringify({ name: "zod", packageManager: "nub@0.8.3" }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "src/index.ts": "export const z = 1;\n",
    });
    const nubProfile = buildProfile(nubDir, nubDir, rubric);
    assert.equal(nubProfile.components[0]?.assessed, false);
    assert.match(nubProfile.components[0]?.notAssessedReason ?? "", /nub/);

    const makeDir = repo({
      "go.mod": "module example.com/sk\ngo 1.24\n",
      Makefile: "test:\n\tgo test ./...\n",
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n[tool.mypy]\nstrict = true\n',
      "main.go": "package main\nfunc main() {}\n",
      "main_test.go": 'package main\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    });
    const makeProfile = buildProfile(makeDir, makeDir, rubric);
    const cmds = discoverContract(makeProfile, makeDir, rubric, []);
    const read = (f: string) => (existsSync(join(makeDir, f)) ? readFileSync(join(makeDir, f), "utf8") : null);
    const addedMake = addContractCommand(cmds, { kind: "test", component: makeProfile.components[0].id, cwd: ".", command: "make test", source: "Makefile:1", reason: "Makefile target" }, makeProfile, read);
    assert.match(addedMake.command, /\bmake test$/);
    const addedPy = addContractCommand(cmds, { kind: "typecheck", component: makeProfile.components[0].id, cwd: ".", command: "mypy src", source: "pyproject.toml:3", reason: "pyproject mypy" }, makeProfile, read);
    assert.match(addedPy.command, /\bmypy src$/);

    const codeqlYaml = [
      "name: CodeQL",
      "on: [push]",
      "jobs: # security jobs",
      "  analyze: # scan job",
      "    runs-on: ubuntu-latest",
      "    permissions: # minimal",
      "      security-events: write",
      "    steps:",
      "      - uses: github/codeql-action/upload-sarif@v3",
    ].join("\n");
    const wfCodeql = auditGithubWorkflowPermissions(".github/workflows/codeql.yml", codeqlYaml);
    assert.equal(wfCodeql.jobs.length, 1, "inline YAML comments must not misparse needs/steps as job names");
    assert.equal(wfCodeql.issues.length, 0, `SARIF upload with job security-events: write should pass: ${JSON.stringify(wfCodeql.issues)}`);

    const snapYaml = [
      "name: Snapshot",
      "on: [pull_request]",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  snapshot:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: goreleaser/goreleaser-action@v6",
      "        with:",
      "          args: release --snapshot --clean",
    ].join("\n");
    const wfSnap = auditGithubWorkflowPermissions(".github/workflows/release-test.yml", snapYaml);
    assert.equal(wfSnap.jobs[0]?.isDeploy, false, "goreleaser --snapshot is not a deploy job");

    const coDir = repo({
      ".github/CODEOWNERS": "/src/ @team\n",
      ".github/workflows/ci.yml": "name: ci\n",
      "package.json": JSON.stringify({ name: "app" }),
    });
    const co = checkCodeownersCoverage(coDir, listFiles(coDir, { includeHidden: true }));
    assert.equal(co.outcome, "not_met");
    assert.ok(co.uncovered.some((u) => u.path === ".github/workflows/ci.yml"));
  });

  test("CI discovery skips CodSpeed & bare tox, finds Go golangci-lint-action / Python ruff+mypy, and signals.ci recognizes tox & tests.yaml", () => {
    const pyDir = repo({
      "pyproject.toml": '[project]\nname = "demo"\nversion = "0.1.0"\n',
      "src/demo.py": "def f(x: int) -> int:\n    return x\n",
      "tests/test_demo.py": "def test_f():\n    assert True\n",
      ".github/workflows/tests.yaml": [
        "name: Tests",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: tox run",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: ruff check src",
        "      - run: mypy src",
        "  bench:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pytest --codspeed tests/",
      ].join("\n"),
    });
    const pyProfile = buildProfile(pyDir, pyDir, rubric);
    const pyCmds = discoverContract(pyProfile, pyDir, rubric, []);
    assert.ok(!pyCmds.some((c) => c.kind === "test" && /--codspeed|^tox\b/.test(c.command)), `must not pick codspeed or bare tox: ${pyCmds.map((c) => c.command).join(", ")}`);
    assert.ok(pyCmds.some((c) => c.kind === "lint" && /ruff check/.test(c.command)), "discovers ruff check lint from CI");
    assert.ok(pyCmds.some((c) => c.kind === "typecheck" && /mypy/.test(c.command)), "discovers mypy typecheck from CI");
    const sigs = staticSignals(pyDir, pyProfile, pyCmds);
    const ciSig = sigs.find((s) => s.id === "ci");
    assert.equal(ciSig?.found, true);
    assert.match(ciSig?.detail ?? "", /runs tests/, "tests.yaml + tox must be recognized as running tests");

    const goDir = repo({
      "go.mod": "module example.com/gin\ngo 1.24\n",
      "gin.go": "package gin\nfunc New() int { return 1 }\n",
      "gin_test.go": 'package gin\nimport "testing"\nfunc TestNew(t *testing.T) {}\n',
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: golangci/golangci-lint-action@v6",
      ].join("\n"),
    });
    const goProfile = buildProfile(goDir, goDir, rubric);
    const goCmds = discoverContract(goProfile, goDir, rubric, []);
    assert.ok(goCmds.some((c) => c.kind === "lint" && /golangci-lint/.test(c.command)), "discovers golangci-lint from golangci-lint-action");
  });

  test("Rust edition2024 / MSRV mismatch is diagnosed cleanly as missing_tool", () => {
    const out = "error: failed to parse manifest at `/work/Cargo.toml`\nCaused by:\n  feature `edition2024` is required\n  The package requires the Cargo feature called `edition2024`, but that feature is not stabilized in this version of Cargo (1.82.0).";
    const d = diagnose(out, false, "install", 101);
    assert.equal(d.cause, "missing_tool");
    assert.match(d.detail, /edition2024|MSRV|Rust/i);
  });
});

describe("P2: Opus R2 fixes, report/roadmap/capReasons/maturity.next/instructions/inconclusive faults/exempt/semver/proto", () => {
  test("namesPackage retains github.com/redis/rueidis and github.com/slack-go/slack, and scopedCommand preserves venv export prefix", () => {
    const dir = repo({
      "go.mod": "module example.com/app\ngo 1.24\nrequire (\n\tgithub.com/redis/rueidis v1.0.50\n\tgithub.com/slack-go/slack v0.15.0\n)\n",
    });
    const c = comp({ id: "app", path: ".", language: "go", manifest: "go.mod", lockfile: "go.sum" });
    const stores = detectBackingStores(dir, c, ["go.mod"]);
    assert.ok(stores.includes("redis"), `github.com/redis/rueidis detected as redis: ${JSON.stringify(stores)}`);

    const cmd = `export PATH="/work/.readiness-venv/bin:$PATH" VIRTUAL_ENV="/work/.readiness-venv"; pytest -q`;
    const scoped = scopedCommand(cmd, ".", ["tests/test_a.py"]);
    assert.ok(scoped?.startsWith(`export PATH="/work/.readiness-venv/bin:$PATH" VIRTUAL_ENV="/work/.readiness-venv"; `), `venv export prefix preserved: ${scoped}`);
    assert.ok(scoped?.includes("tests/test_a.py"));
  });

  test("componentCaps preserves real L3 condition ids, maturity.next populates met/unmet, exempt library displays exempt (library), and inconclusive faults are not serialized as not_run", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      components: [{ id: "gin", share: 1, test: "pass", lint: "pass", faults: "pass", archetype: "library" }],
    });
    audit.evidence.push({
      id: "ev-099",
      at: "2026-10-27T15:00:00.000Z",
      checkId: "verify.behavioral_oracle",
      condition: "faults",
      component: "gin",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "inconclusive",
      summary: "caught 19 of 30 planted faults (63%): inconclusive",
      estimate: { caught: 19, decided: 30, planted: 30, rate: 0.63, low: 0.45, high: 0.78, verdict: "inconclusive", carried: 0, carriedCaught: 0 },
      supersededBy: audit.evidence.find((e) => e.condition === "faults")?.id,
    });
    const report = reportFor(audit);
    assert.equal(report.maturity.level, 2);
    const ginCaps = report.components.included[0].capReasons;
    assert.ok(ginCaps.some((c) => c.condition !== "outcomes"), `componentCaps must preserve real L3 condition ids: ${JSON.stringify(ginCaps)}`);
    assert.ok((report.maturity.next?.met.length ?? 0) + (report.maturity.next?.unmet.length ?? 0) > 0, "maturity.next must populate met/unmet");
    const emuCheck = report.details.checks.find((c) => c.id === "service.emulated_deps");
    assert.match(emuCheck?.result ?? "", /exempt \(library\): gin/);
    const ev099 = report.details.evidence.find((e) => e.id === "ev-099");
    assert.equal(ev099?.result, "inconclusive");
    assert.notEqual(ev099?.where, "not run");
  });

  test("instructions off-by-one is fixed and 0-ran install-failed instructions are never marked met", () => {
    const auditFailedInstall = makeAudit({
      rubric: rubric.version,
      components: [{ id: "serde", share: 1, test: "fail", archetype: "library" }],
      instructions: [
        { id: "ins-001", source: "README.md", line: 10, kind: "command", text: "cargo test", category: "replay", staticResult: "pass", result: "not_run", reason: "not replayed because the install failed", rule: "replay-install" },
        { id: "ins-002", source: "README.md", line: 12, kind: "command", text: "cargo check", category: "replay", staticResult: "pass", result: "not_run", reason: "not replayed because the install failed", rule: "replay-install" },
      ],
    });
    const rs1 = repoStates(auditFailedInstall, rubric);
    assert.notEqual(rs1.instructions.state, "met", "0/2 ran because install failed must not score instructions: met");

    const auditListedFail = makeAudit({
      rubric: rubric.version,
      components: [{ id: "app", share: 1, test: "pass", archetype: "library" }],
      instructions: [
        { id: "ins-001", source: "README.md", line: 1, kind: "path", text: "README.md", category: "path", staticResult: "pass", result: "pass", rule: "path-exists" },
        { id: "ins-002", source: "README.md", line: 2, kind: "path", text: "missing.md", category: "path", staticResult: "fail", result: "fail", reason: "missing", rule: "path-exists" },
        { id: "ins-003", source: "README.md", line: 3, kind: "command", text: "pip install x", category: "skipped", staticResult: "pass", result: "not_run", rule: "consumer" },
      ],
    });
    const rs2 = repoStates(auditListedFail, rubric);
    assert.match(rs2.instructions.reason, /^1 of 3 instruction items check out/, "failed listed item must not be counted as passing");
  });

  test("roadmap does not block repo-wide L3/L4 steps on inactive component faults and does not claim a single L3 step alone reaches Level 3", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      components: [
        { id: "server", share: 0.96, test: "pass", lint: "pass", faults: "pass", archetype: "library" },
        { id: "testx", share: 0.04, test: "pass", lint: "pass", faults: "fail", archetype: "library" },
      ],
    });
    audit.evidence.push({
      id: "ev-098",
      at: "2026-10-27T15:00:00.000Z",
      checkId: "safety.blast_radius",
      condition: "safety.blast_radius",
      component: "*",
      strength: "static",
      where: "static",
      result: "fail",
      summary: "missing CODEOWNERS",
    });
    const comps = audit.profile!.components;
    const states = new Map(comps.map((c) => [c.id, componentStates(audit, rubric, c.id)]));
    const { roadmap } = updateRoadmap(null, {
      audit,
      rubric,
      components: comps,
      states,
      active: new Set(["server"]),
      outcomes: null,
      computedLevels: new Map([
        ["server", 2],
        ["testx", 1],
      ]),
    });
    const blast = roadmap.items.find((i) => i.id === "safety.blast_radius:repo");
    assert.ok(blast, "blast_radius step generated");
    assert.ok(!blast!.dependsOn.includes("faults:testx"), `repo-wide L3 step must not wait on inactive testx faults: ${blast!.dependsOn}`);
    assert.match(blast!.unlocks, /contributes toward/i, `single L3 step must not claim to unlock Level 3 alone: ${blast!.unlocks}`);
  });

  test("open semver ranges are not pinned, proto validator accepts extension-only .proto files, and bare cargo test matches cargo test --workspace", async () => {
    assert.equal(isPinnedSemver(">= 18"), false);
    assert.equal(isPinnedSemver("*"), false);
    assert.equal(isPinnedSemver("latest"), false);
    assert.equal(isPinnedSemver("20.11.1"), true);
    assert.equal(isPinnedSemver("20.x"), true);

    const protoDir = repo({
      "proto/annotations.proto": 'syntax = "proto3";\npackage demo;\nimport "google/protobuf/descriptor.proto";\nextend google.protobuf.MessageOptions {\n  string tag = 50001;\n}\n',
    });
    const r = await checkMigrationsAndContracts({
      classification: makeClassification({ component: "svc", archetype: "service" }),
      tree: protoDir,
      files: ["proto/annotations.proto"],
    });
    assert.equal(r.outcome, "pass");

    assert.equal(instructionKey("cargo test", protoDir, "."), instructionKey("cargo test --locked --offline -q --workspace", protoDir, "."));
  });
});
