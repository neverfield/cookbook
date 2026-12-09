import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { auditGithubWorkflowPermissions, checkCodeownersCoverage } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { addContractCommand, applyOverrides, discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { structuralArtifacts } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { dropExpressionArgs, parseWorkflowCommands } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import { sitesForLine } from "../skill/agent-readiness/scripts/lib/languages/fault-sites.ts";
import { cfgActive, rustTestLines } from "../skill/agent-readiness/scripts/lib/languages/rust.ts";
import { sourceFiles } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { classifyProfileArchetypes, buildProfile, detectBackingStores } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { restoreHomeCaches, snapshotHomeCaches } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { outputTail } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { runServiceChecks } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { scanText } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { checkOfflineStubs } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { disposeHome, scrubbedEnv, toolchainHomes } from "../skill/agent-readiness/scripts/lib/run.ts";
import type { Component, ContractCommand, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { errorLine, fail, pinAdvice, pinLocation } from "../skill/agent-readiness/scripts/lib/util.ts";
import { judge } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions from the first batch of blinded end-user runs of 0.3.0 on five public repositories:
// each test names the failure it guards against, rebuilt from the repo's shape, not its name.

const rubric = loadRubric(latestRubricVersion());

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "field-batch-1-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

describe("a Rust cfg predicate the parser can't read never hangs the scan", () => {
  test("a macro's `$size` after `=` ends the predicate instead of looping until the array overflows", () => {
    const pred = "any(no_target_has_atomic, target_has_atomic = $size)";
    assert.equal(cfgActive(pred, new Set(["std"])), null);
    const text = ["macro_rules! atomic {", "    ($size:literal) => {", "        #[cfg(any(no_target_has_atomic, target_has_atomic = $size))]", "        fn f() {}", "    };", "}", "#[cfg(test)]", "mod tests {", "    #[test]", "    fn t() {}", "}"].join("\n");
    const lines = rustTestLines(text);
    assert.ok(lines.has(7) && lines.has(9), "the cfg(test) module after the macro is still read as test code");
    assert.ok(!lines.has(3), "the macro's own item isn't test code");
  });

  test("an engine error names where it happened; a message for the reader stays as it is", () => {
    const internal = (() => {
      try {
        new Array(-1);
      } catch (e) {
        return e as Error;
      }
      throw new Error("unreachable");
    })();
    internal.stack = `RangeError: Invalid array length\n    at list (file:///x/skill/agent-readiness/scripts/lib/languages/rust.ts:325:11)\n    at main (file:///x/skill/agent-readiness/scripts/readiness.ts:2032:9)`;
    assert.match(errorLine(internal), /^internal error \(RangeError: Invalid array length at scripts\/lib\/languages\/rust\.ts:325\)\. This is a bug in the readiness scripts/);
    try {
      fail("Run `readiness scan` first.");
    } catch (e) {
      assert.equal(errorLine(e as Error), "Run `readiness scan` first.");
    }
    assert.equal(errorLine(new Error("git log failed: not a git repository")), "git log failed: not a git repository");
  });
});

describe("a command added with contract add replaces the scan's for its component and kind", () => {
  const scanTest: ContractCommand = { id: "cmd-server-test", kind: "test", component: "server", cwd: ".", command: "go test -count=1 -v ./...", source: "readiness", reason: "convention", timeoutSec: 600, tier: "convention" };
  const scanLint: ContractCommand = { id: "cmd-server-lint", kind: "lint", component: "server", cwd: ".", command: "go vet ./...", source: "Makefile:10", reason: "make", timeoutSec: 600, tier: "task_runner" };
  const doctor: ContractCommand = { id: "cmd-repo-doctor", kind: "doctor", component: "*", cwd: ".", command: "go version", source: "readiness", reason: "toolchain", timeoutSec: 60 };

  test("the scan's test command is dropped, the override records what it replaced, and other kinds stay", () => {
    const override: ContractCommand = { id: "cmd-server-test-2", kind: "test", component: "server", cwd: ".", command: "make unit-test", source: "CONTRIBUTING.md:100", reason: "documented", timeoutSec: 600, tier: "override" };
    const out = applyOverrides([doctor, scanTest, scanLint, override]);
    assert.deepEqual(out.map((c) => c.id), ["cmd-repo-doctor", "cmd-server-lint", "cmd-server-test-2"]);
    assert.deepEqual(override.replaces, ["go test -count=1 -v ./..."]);
  });

  test("a fallback for a replaced install goes with it, and an override with nothing to replace records nothing", () => {
    const declared: ContractCommand = { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "make deps", source: ".cursor/environment.json", reason: "declared", timeoutSec: 600, tier: "environment" };
    const frozen: ContractCommand = { id: "cmd-repo-frozen-install", kind: "install", component: "*", cwd: ".", command: "go mod download", source: "readiness", reason: "frozen", timeoutSec: 600, fallbackFor: "cmd-repo-install" };
    const install: ContractCommand = { id: "cmd-repo-install-2", kind: "install", component: "*", cwd: ".", command: "make bootstrap", source: "README.md:4", reason: "documented", timeoutSec: 600, tier: "override" };
    const typecheck: ContractCommand = { id: "cmd-server-typecheck", kind: "typecheck", component: "server", cwd: ".", command: "make types", source: "README.md:5", reason: "documented", timeoutSec: 600, tier: "override" };
    const out = applyOverrides([declared, frozen, install, typecheck]);
    assert.deepEqual(out.map((c) => c.id), ["cmd-repo-install-2", "cmd-server-typecheck"]);
    assert.equal(typecheck.replaces, undefined);
  });
});

describe("CI discovery picks the repo's own test step", () => {
  const workflow = [
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Install",
    "        run: uv sync --no-dev --group tests --extra all",
    "      - name: Lowest supported pydantic",
    "        if: matrix.uv-resolution == 'lowest-direct'",
    '        run: uv pip install "pydantic==2.9.0"',
    "      - name: Test",
    "        run: uv run --no-sync bash scripts/test-cov.sh $PYTEST_OPTIONS",
    "        env:",
    "          PYTEST_OPTIONS: ${{ matrix.extra-options }}",
    "  benchmark:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Install",
    "        run: uv sync --no-dev --group tests --extra all",
    "      - name: CodSpeed benchmarks",
    "        uses: CodSpeedHQ/action@v5",
    "        with:",
    "          mode: simulation",
    "          run: uv run --no-sync pytest tests/benchmarks --codspeed",
    "",
  ].join("\n");
  const files = {
    ".github/workflows/test.yml": workflow,
    "pyproject.toml": '[project]\nname = "webfw"\nversion = "0.1.0"\ndependencies = ["starlette>=1.0"]\n\n[project.optional-dependencies]\nall = ["orjson"]\n\n[dependency-groups]\ntests = ["pytest", "coverage"]\n',
    "uv.lock": "version = 1\n",
    ".python-version": "3.12\n",
    "scripts/test-cov.sh": "#!/usr/bin/env bash\nset -e\ncoverage run -m pytest tests ${@}\ncoverage report\n",
    "webfw/__init__.py": "def app():\n    return 1\n",
    "tests/test_app.py": "from webfw import app\n\ndef test_app():\n    assert app() == 1\n",
  };

  test("the workflow parser marks if-gated steps and action inputs, and drops matrix-only arguments", () => {
    const dir = repo(files);
    const cmds = parseWorkflowCommands(dir, [".github/workflows/test.yml"]);
    const pin = cmds.find((c) => c.command.includes("pydantic==2.9.0"))!;
    assert.equal(pin.conditional, true);
    const bench = cmds.find((c) => c.command.includes("--codspeed"))!;
    assert.equal(bench.actionInput, true);
    assert.equal(bench.job, "benchmark");
    assert.equal(cmds.find((c) => c.command.includes("test-cov.sh"))!.command, "uv run --no-sync bash scripts/test-cov.sh");
    assert.equal(dropExpressionArgs("pytest $OPTS ${MORE}", new Set(["OPTS", "MORE"])), "pytest");
    assert.equal(dropExpressionArgs("pytest $OPTS", new Set()), "pytest $OPTS", "a variable the workflow doesn't set to an expression stays");
  });

  test("the test is the script the main job runs, not the benchmark, and the install leaves out matrix-only steps", () => {
    const dir = repo(files);
    const contract = discoverContract(buildProfile(dir, dir, rubric), dir, rubric, []);
    const test = contract.find((c) => c.kind === "test")!;
    assert.equal(test.command, 'PATH="$PWD/.venv/bin:$PATH" bash scripts/test-cov.sh');
    assert.equal(test.source, ".github/workflows/test.yml:11");
    const install = contract.find((c) => c.kind === "install")!;
    assert.doesNotMatch(install.command, /pydantic==2\.9\.0/);
  });

  test("contract add takes a pre-commit hook's entry, a command without its matrix-only argument, and puts the virtualenv on PATH", () => {
    const dir = repo({ ...files, ".pre-commit-config.yaml": "repos:\n  - repo: local\n    hooks:\n      - id: mypy\n        entry: uv run mypy webfw\n", "scripts/lint.sh": "#!/usr/bin/env bash\nset -e\nmypy webfw\n" });
    const profile = buildProfile(dir, dir, rubric);
    const comp = profile.components.find((c) => c.assessed)!;
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);
    const cmds: ContractCommand[] = [];
    const hook = addContractCommand(cmds, { kind: "typecheck", component: comp.id, cwd: ".", command: "uv run mypy webfw", source: ".pre-commit-config.yaml:5", reason: "the pre-commit hook" }, profile, read);
    assert.equal(hook.command, "uv run mypy webfw", "a uv-run command manages its own environment");
    const test = addContractCommand(cmds, { kind: "test", component: comp.id, cwd: ".", command: "uv run --no-sync bash scripts/test-cov.sh", source: ".github/workflows/test.yml:11", reason: "CI's test step" }, profile, read);
    assert.equal(test.command, "uv run --no-sync bash scripts/test-cov.sh");
    const bare = addContractCommand(cmds, { kind: "lint", component: comp.id, cwd: ".", command: "mypy webfw", source: "scripts/lint.sh:3", reason: "the lint script" }, profile, read);
    assert.equal(bare.command, 'PATH="$PWD/.venv/bin:$PATH" mypy webfw');
    assert.throws(() => addContractCommand(cmds, { kind: "lint", component: comp.id, cwd: ".", command: "mypy webfw", source: "scripts/lint.sh:3", reason: "again" }, profile, read), /already runs this command/);
  });
});

describe("a published framework or a CLI is not a service", () => {
  test("a Python package published for developers that builds on a web framework is a library", () => {
    const dir = repo({
      "pyproject.toml": '[build-system]\nrequires = ["pdm-backend"]\n\n[project]\nname = "webfw"\nversion = "1.0"\nclassifiers = ["Intended Audience :: Developers", "Topic :: Software Development :: Libraries :: Application Frameworks"]\ndependencies = ["starlette>=1.6.0"]\n',
      "uv.lock": "version = 1\n",
      "webfw/__init__.py": "x = 1\n",
      "tests/test_x.py": "def test_x():\n    assert True\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cls = Object.values(classifyProfileArchetypes(dir, profile, ["pyproject.toml", "uv.lock", "webfw/__init__.py", "tests/test_x.py"]))[0];
    assert.equal(cls.archetype, "library", cls.signals.join("; "));
    assert.match(cls.signals.join("; "), /built on starlette/);
  });

  test("a Python app that runs its framework under a server runner stays a service", () => {
    const dir = repo({ "pyproject.toml": '[project]\nname = "api"\nversion = "1.0"\ndependencies = ["fastapi", "uvicorn"]\n', "uv.lock": "version = 1\n", "api/main.py": "x = 1\n" });
    const profile = buildProfile(dir, dir, rubric);
    assert.equal(Object.values(classifyProfileArchetypes(dir, profile, ["pyproject.toml", "uv.lock", "api/main.py"]))[0].archetype, "service");
  });

  test("a Go CLI with an indirect router dependency and a help-only image is a CLI, and a hashing library from a storage vendor's org is no backing store", () => {
    const gomod = "module github.com/example/tool/v2\n\ngo 1.22\n\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n\tgithub.com/gorilla/mux v1.8.1 // indirect\n\tgithub.com/minio/sha256-simd v1.0.1 // indirect\n\tgithub.com/minio/md5-simd v1.1.2\n)\n";
    const dir = repo({ "go.mod": gomod, "go.sum": "", "main.go": "package main\n\nfunc main() {}\n", "main_test.go": "package main\n", Dockerfile: 'FROM scratch\nENTRYPOINT ["/tool"]\nCMD ["--help"]\n' });
    const profile = buildProfile(dir, dir, rubric);
    const comp = profile.components.find((c) => c.assessed)!;
    assert.equal(comp.id, "tool", "the module's major-version suffix isn't its name");
    const files = ["go.mod", "go.sum", "main.go", "main_test.go", "Dockerfile"];
    assert.equal(classifyProfileArchetypes(dir, profile, files)[comp.id].archetype, "cli");
    assert.deepEqual(detectBackingStores(dir, comp, files), []);
    const real = repo({ "go.mod": "module x\n\ngo 1.22\n\nrequire (\n\tgithub.com/minio/minio-go/v7 v7.0.0\n\tgithub.com/redis/go-redis/v9 v9.0.0\n)\n" });
    assert.deepEqual(detectBackingStores(real, { ...comp, path: "." }, ["go.mod"]), ["minio", "redis"]);
  });

  test("the report shows each component's archetype and the signals behind it", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.archetypes = { app: { component: "app", path: "app", archetype: "library", source: "structural", exempt: "library_component", requiresServiceGates: false, signals: ["library packaging (exports)"] } };
    const r = reportFor(audit);
    assert.deepEqual(r.components.included[0].archetype, { kind: "library", source: "structural", exempt: "library_component", signals: ["library packaging (exports)"] });
    assert.match(renderMarkdown(r, rubric), /Archetypes: app: library, exempt from the service checks \(from the repo's structure: library packaging \(exports\)\)/);
  });
});

describe("service checks read only what failed", () => {
  const cls = { component: "svc", path: ".", archetype: "service" as const, source: "structural" as const, exempt: null, requiresServiceGates: true, signals: [], backingStores: [], externalApis: [], settleBy: null };

  test("a URL a passing test logs is test data, not public egress", () => {
    const dir = repo({ "go.mod": "module x\n" });
    const output = ["=== RUN   TestRepoURL", '    config_test.go:76: parsed "https://something.with.port:8080/org/repo.git"', "--- PASS: TestRepoURL (0.00s)", "=== RUN   TestBuild", "    build_test.go:12: expected 1, got 2", "--- FAIL: TestBuild (0.01s)", "FAIL"].join("\n");
    const r = checkOfflineStubs({ classification: cls, policy: componentPolicy(null, "svc"), tree: dir, files: ["go.mod"], networkOff: true, offlineTestOutput: output, offlineTestPassed: false });
    assert.notEqual(r.outcome, "not_met", r.summary);
    assert.doesNotMatch(r.summary, /something\.with\.port/);
  });

  test("a refused connection on an ephemeral port is the test's own listener, not a missing service", () => {
    assert.notEqual(diagnose("--- FAIL: TestHealthcheck (0.00s)\n    dial tcp 127.0.0.1:40577: connect: connection refused\nFAIL", false, "test").cause, "service");
    const pg = diagnose("--- FAIL: TestDB (0.00s)\n    dial tcp 127.0.0.1:5432: connect: connection refused\nFAIL", false, "test");
    assert.equal(pg.cause, "service");
  });

  test("when the install was blocked, every service check is blocked too", async () => {
    const audit = makeAudit({ components: [{ id: "svc", share: 1 }] });
    const test = audit.contract.find((c) => c.kind === "test" && c.component === "svc")!;
    const comp = audit.profile!.components[0];
    const ex = { where: "disposable_vm", strength: "clean_replay", image: null, imageSource: null, root: "/tmp", exec: async () => ({ exitCode: 0, timedOut: false, durationMs: 0, output: "" }), offline: () => true, networkOff: true, close() {} };
    const prepared = new Map([["svc", { comp, classification: { ...cls, path: comp.path }, policy: componentPolicy(null, "svc"), plan: { errors: [], services: [], source: null }, tcPolicy: { mode: "none" }, cluster: null, loopbackServices: [], containerOnlyBlocked: false, sidecarError: null }]]);
    const results = [{ cmd: test, status: "not_run", outcome: null, diagnosis: null, note: "not run because the install was blocked on this machine", blocked: "the install was blocked on this machine" }];
    // The fakes carry only what the blocked path reads.
    await runServiceChecks(audit, "/tmp", "/tmp", audit.profile!, rubric, { forComponent: () => ex } as never, results as never, prepared as never, { componentMinutes: 15, totalMinutes: 60, spent: new Map(), total: 0 } as never, [], () => {});
    const outcomes = Object.fromEntries((audit.serviceChecks?.svc ?? []).map((r) => [r.checkId, r.outcome]));
    assert.equal(outcomes["service.boot_smoke"], "blocked", JSON.stringify(outcomes));
    assert.ok(!Object.values(outcomes).includes("not_met"), JSON.stringify(outcomes));
    assert.ok(["blocked", "pass"].includes(outcomes["service.migrations_and_contracts"]), "nothing to migrate passes; anything else waits on the install");
  });

  test("a test file in a migration folder isn't a migration, and SQL under schema/ is", () => {
    const files = ["chasm/lib/scheduler/migration/identity_test.go", "schema/postgresql/v12/temporal/versioned/v1.0/schema.sql", "develop/docker-compose/docker-compose.yml", "main.go"];
    const art = structuralArtifacts(files, ".");
    assert.deepEqual(art.migrations, ["schema/postgresql/v12/temporal/versioned/v1.0/schema.sql"]);
    assert.deepEqual(art.composeFiles, ["develop/docker-compose/docker-compose.yml"]);
  });
});

describe("a disposable VM keeps the toolchains it was provisioned with", () => {
  test("rustup's home reaches the scrubbed environment, from the shell or its default place, and cargo's registry doesn't", () => {
    assert.deepEqual(toolchainHomes({ HOME: "/home/u", RUSTUP_HOME: "/usr/local/rustup", CARGO_HOME: "/usr/local/cargo", GOROOT: "/usr/lib/go" }, () => false), { RUSTUP_HOME: "/usr/local/rustup", GOROOT: "/usr/lib/go" });
    assert.deepEqual(toolchainHomes({ HOME: "/home/u" }, (p) => p === "/home/u/.rustup/toolchains"), { RUSTUP_HOME: "/home/u/.rustup" });
    const saved = process.env.RUSTUP_HOME;
    process.env.RUSTUP_HOME = "/opt/rustup";
    try {
      const env = scrubbedEnv({});
      assert.equal(env.RUSTUP_HOME, "/opt/rustup");
      assert.notEqual(env.HOME, process.env.HOME);
      disposeHome(env);
    } finally {
      if (saved === undefined) delete process.env.RUSTUP_HOME;
      else process.env.RUSTUP_HOME = saved;
    }
  });

  test("--inherit-env leaves the host's command-line git config behind as a unit", () => {
    const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
    const saved = keys.map((k) => process.env[k]);
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.quotePath";
    process.env.GIT_CONFIG_VALUE_0 = "false";
    try {
      const env = scrubbedEnv({ inheritEnv: true });
      for (const k of keys) assert.equal(env[k], undefined, k);
      disposeHome(env);
    } finally {
      keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
    }
  });

  test("restoring a home after an online retry brings back a read-only Go module cache whole", () => {
    const home = mkdtempSync(join(tmpdir(), "field-home-"));
    const snap = join(mkdtempSync(join(tmpdir(), "field-snap-")), "snap");
    const tc = join(home, "go/pkg/mod/golang.org/toolchain@v0.0.1-go1.27.4.linux-amd64/bin");
    mkdirSync(tc, { recursive: true });
    writeFileSync(join(tc, "go"), "binary");
    chmodSync(join(tc, "go"), 0o555);
    for (const d of [tc, dirname(tc), join(home, "go/pkg/mod/golang.org")]) chmodSync(d, 0o555);
    assert.equal(snapshotHomeCaches(home, snap), true);
    writeFileSync(join(home, "online-only"), "x");
    assert.equal(restoreHomeCaches(home, snap), true);
    assert.equal(readFileSync(join(tc, "go"), "utf8"), "binary");
    assert.equal(existsSync(join(home, "online-only")), false);
  });
});

describe("blast-radius and secret checks read what a workflow or value does", () => {
  test("a SARIF upload's security-events: write is minimal, and a comment saying publish makes no deploy", () => {
    const wf = ["permissions:", "  contents: read", "jobs:", "  scan:", "    permissions:", "      security-events: write", "      contents: read", "    steps:", "      - uses: anchore/scan-action@v7", "        id: scan", "      - uses: github/codeql-action/upload-sarif@v4", "        with:", "          sarif_file: ${{ steps.scan.outputs.sarif }}", "  test:", "    steps:", "      # both projects publish static binaries, so fetch them", "      - run: curl -L https://example.com/releases/download/1.0/tool", "      - run: go test ./...", ""].join("\n");
    const a = auditGithubWorkflowPermissions(".github/workflows/grype.yml", wf);
    assert.deepEqual(a.issues, []);
    assert.equal(a.jobs.find((j) => j.name === "test")!.isDeploy, false);
    const noSarif = auditGithubWorkflowPermissions(".github/workflows/x.yml", "permissions:\n  contents: read\njobs:\n  lint:\n    permissions:\n      security-events: write\n    steps:\n      - run: npm run lint\n");
    assert.match(noSarif.issues.join("\n"), /grants write permissions \(security-events\)/);
    const deploy = auditGithubWorkflowPermissions(".github/workflows/ship.yml", "permissions:\n  contents: write\njobs:\n  ship:\n    steps:\n      - run: npm publish\n");
    assert.equal(deploy.jobs[0].isDeploy, true);
  });

  test("a template placeholder or a path built from a variable is no secret; a literal still is", () => {
    assert.equal(scanText('      password: "{{.Env.MACOS_SIGN_PASSWORD}}"').length, 0);
    assert.equal(scanText('PRIVATE_KEY="$KEY_DIR/private-key.pem"').length, 0);
    assert.equal(scanText('password: "hunter2-real-Passw0rd-xyz"').length, 1);
  });

  test("an examples/auth demo is no sensitive path to own", () => {
    const dir = repo({ "lib/app.js": "" });
    const r = checkCodeownersCoverage(dir, ["examples/auth/index.js", "lib/app.js"]);
    assert.ok(!r.checked.some((c) => c.path.startsWith("examples/")), JSON.stringify(r.checked));
  });
});

describe("planted faults land on product code that can fail a test", () => {
  test("a multi-line raise and unobservable guards get no fault; a whole raise and a plain condition do", () => {
    assert.deepEqual(sitesForLine("        raise FastAPIError(", "py"), []);
    assert.deepEqual(sitesForLine('        raise ValueError("bad")', "py").map((s) => s.operator), ["drop_throw_or_return"]);
    assert.deepEqual(sitesForLine("if TYPE_CHECKING or _LEGACY:", "py"), []);
    assert.deepEqual(sitesForLine('if __name__ == "__main__":', "py"), []);
    assert.deepEqual(sitesForLine("if (!module.parent) {", "js"), []);
    assert.deepEqual(sitesForLine("    if a and b:", "py").map((s) => s.operator), ["negate_condition"]);
  });

  test("examples, demos, samples, testdata and docs hold no fault sites", () => {
    const dir = repo({ "lib/app.js": "module.exports = 1;\n", "examples/auth/index.js": "x;\n", "docs/snippet.js": "x;\n", "testdata/a.js": "x;\n" });
    const comp = { id: "app", path: ".", language: "js", manifest: "package.json", scripts: {}, changes: 1, changeShare: 1, assessed: true } as Component;
    assert.deepEqual(sourceFiles(dir, comp), ["lib/app.js"]);
  });

  test("a Go repo with testdata/pyproject.toml isn't asked for .python-version", () => {
    const dir = repo({ "go.mod": "module example.com/tool\n\ngo 1.22\n", "go.sum": "", "main.go": "package main\n", "internal/py/testdata/pyproject.toml": '[project]\nname = "x"\n', "internal/py/testdata/x.py": "x = 1\n" });
    const profile = buildProfile(dir, dir, rubric);
    assert.ok(!profile.toolchain.missing.some((m) => /Python/.test(m)), profile.toolchain.missing.join("; "));
  });
});

describe("reports say what they mean", () => {
  test("a stored output keeps Go's --- FAIL: lines when a root error leads and the tail is all passing packages", () => {
    const fails = Array.from({ length: 16 }, (_, i) => `--- FAIL: TestCase${i} (0.01s)\n    case_test.go:${i + 1}: want ok`);
    const passing = Array.from({ length: 200 }, (_, i) => `ok  \texample.com/pkg${i}\t0.0${i % 10}s`).join("\n");
    const text = `${fails.join("\n")}\nFAIL\texample.com/cmd\t0.3s\n${passing}\nFAIL\n`;
    const kept = outputTail(text);
    assert.ok(kept.length < text.length);
    for (let i = 0; i < 16; i++) assert.match(kept, new RegExp(`--- FAIL: TestCase${i} \\(`));
  });

  test("toolchain advice names the file each pin goes in", () => {
    assert.equal(pinAdvice("the Rust toolchain (rust-toolchain.toml)"), "add `rust-toolchain.toml` for the Rust toolchain");
    assert.equal(pinAdvice("the pnpm version (packageManager in package.json)"), "set `packageManager` in `package.json` for the pnpm version");
    assert.equal(pinLocation(["the Rust toolchain (rust-toolchain.toml)"]), "rust-toolchain.toml");
  });

  test("a lint canary's ground is a planted lint violation, not a type error", () => {
    const ev = { result: "fail", where: "container", summary: "the lint command caught the violation", canary: { kind: "lint", file: "src/a.ts" } } as unknown as Parameters<typeof attribute>[0];
    assert.deepEqual(attribute(ev)?.grounds, [{ kind: "experiment", changed: "lint_violation", control: "the lint command passed with the line removed" }]);
  });

  test("a blocked fault check on a disposable VM never says Level 1 needs a clean container", () => {
    const ev = { id: "ev-1", checkId: "verify.behavioral_oracle", condition: "faults", component: "app", strength: "clean_replay", where: "disposable_vm", result: "not_run", summary: "x", blocked: "the time budget ran out" } as Evidence;
    assert.doesNotMatch(judge(ev, rubric).reason, /Level 1 needs/);
  });

  test("the roadmap explains a fault check that decided nothing after the tests passed", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, test: "pass", faults: "not_run" }] });
    const r = reportFor(audit);
    const step = r.actions.find((a) => a.itemId === "faults:app");
    assert.ok(step, JSON.stringify(r.roadmap.items.map((i) => i.id)));
    assert.equal(step!.title, "Let planted faults decide app's tests");
    assert.match(step!.why, /^The planted-fault check that Level 2 needs decided nothing for app: /);
  });
});
