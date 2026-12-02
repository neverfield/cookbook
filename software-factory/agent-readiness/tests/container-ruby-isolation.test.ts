import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { discoverContract, imagePlan } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { parseWorkflowCommands } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import {
  ciRubyDiscoveryGap,
  ciRubyVersions,
  rubyImage,
  rubyTestCounts,
  rubyTestCoverageGap,
  rubyVersionDrift,
} from "../skill/agent-readiness/scripts/lib/languages/ruby.ts";
import { componentLevel, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { ciCommands } from "../skill/agent-readiness/scripts/lib/plan/ci.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import {
  auditRubyIntegrity,
  copyWorkTree,
  evidenceFromPhase,
  isolatedExecutionGroups,
  newBudget,
  orderPhaseResults,
  replay,
  runContract,
} from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Audit, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { judge } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

function makeTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "container-ruby-iso-"));
  for (const [rel, text] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return dir;
}

function makeGitRepo(files: Record<string, string>): { dir: string; commit: string } {
  const dir = makeTempRepo(files);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "initial commit");
  const commit = git("rev-parse", "HEAD");
  return { dir, commit };
}

function makeAuditShell(dir: string, commit = "0000000000000000000000000000000000000000", image = "ruby:3.4-bookworm"): Audit {
  const profile = buildProfile(dir, dir, rubric);
  const contract = discoverContract(profile, dir, rubric, []);
  const audit = makeAudit({ components: [] });
  return Object.assign(audit, {
    id: `aud-ruby-iso-${Date.now()}`,
    repo: { name: "synthetic-ruby-iso", commit, dirtyTree: false },
    profile,
    contract,
    evidence: [],
    instructions: [],
    safety: [],
    mutants: [],
    environment: {
      containerRuntime: "docker",
      image,
      registryEnv: [],
      inheritEnv: false,
    },
  });
}

function mockContainerExecutor(
  root: string,
  handler: (command: string, cwd: string, env?: Record<string, string>) => { exitCode: number; output: string; timedOut?: boolean },
  image = "ruby:3.4-bookworm",
): Executor {
  const ex: Executor = {
    where: "container",
    strength: "clean_replay",
    image,
    imageSource: "audit",
    root,
    networkOff: false,
    offline: () => {
      ex.networkOff = true;
      return true;
    },
    online: () => {
      ex.networkOff = false;
      return true;
    },
    exec: async (command, cwd, _timeoutSec, opts) => {
      const res = handler(command, cwd, opts?.env);
      return {
        exitCode: res.exitCode,
        timedOut: res.timedOut ?? false,
        durationMs: 20,
        output: res.output,
      };
    },
    close: () => {},
  };
  return ex;
}

const GEMFILE_LOCK = [
  "GEM",
  "  remote: https://rubygems.org/",
  "  specs:",
  "    minitest (5.25.4)",
  "    rake (13.2.1)",
  "",
  "PLATFORMS",
  "  aarch64-linux",
  "  ruby",
  "  x86_64-linux",
  "",
  "DEPENDENCIES",
  "  minitest (= 5.25.4)",
  "  rake (= 13.2.1)",
  "",
  "BUNDLED WITH",
  "   2.6.9",
  "",
].join("\n");

const RSPEC_LOCK = [
  "GEM",
  "  remote: https://rubygems.org/",
  "  specs:",
  "    rake (13.2.1)",
  "    rspec-core (3.13.0)",
  "",
  "PLATFORMS",
  "  ruby",
  "",
  "DEPENDENCIES",
  "  rake (= 13.2.1)",
  "  rspec-core (= 3.13.0)",
  "",
].join("\n");

const prefix = (dir: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`${dir}/${k}`, v]));

describe("Container-mode Ruby isolation, drift, and count invariants (unit)", () => {
  test("isolatedExecutionGroups splits multi-component Ruby groups into per-component isolated groups", () => {
    const dir = makeTempRepo({
      ".ruby-version": "3.4.12\n",
      "alpha/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "alpha/Gemfile.lock": GEMFILE_LOCK,
      "alpha/lib/calc.rb": "module Calc; def self.add(a, b); a + b; end; end\n",
      "alpha/test/calc_test.rb": "class CalcTest < Minitest::Test; def test_add; end; end\n",
      "beta/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "beta/Gemfile.lock": GEMFILE_LOCK,
      "beta/lib/meter.rb": "module Meter; def self.inc(n); n + 1; end; end\n",
      "beta/test/meter_test.rb": "class MeterTest < Minitest::Test; def test_inc; end; end\n",
    });
    try {
      const profile = buildProfile(dir, dir, rubric);
      const plan = imagePlan(profile, dir);
      const groups = isolatedExecutionGroups(profile, plan, false);
      assert.equal(groups.length, 2, "two Ruby components must each get their own isolated execution group");
      assert.deepEqual(
        groups.map((g) => g.components),
        [["alpha"], ["beta"]],
      );
      assert.ok(groups.every((g) => g.image === "ruby:3.4-bookworm"));

      // Even with a single-image override, Ruby components remain isolated.
      const singlePlan = imagePlan(profile, dir, "ruby:3.4-bookworm");
      const singleGroups = isolatedExecutionGroups(profile, singlePlan, true);
      assert.deepEqual(
        singleGroups.map((g) => ({ components: g.components, repoWide: g.repoWide })),
        [
          { components: ["alpha"], repoWide: true },
          { components: ["beta"], repoWide: false },
        ],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isolatedExecutionGroups keeps single-component Ruby repos on one group and respects declared shared env", () => {
    const singleDir = makeTempRepo({
      ".ruby-version": "3.4.12\n",
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "Gemfile.lock": GEMFILE_LOCK,
      "lib/app.rb": "module App; end\n",
      "test/app_test.rb": "class AppTest; def test_ok; end; end\n",
    });
    const sharedDir = makeTempRepo({
      ".cursor/environment.json": JSON.stringify({ install: "bundle install" }),
      ".ruby-version": "3.4.12\n",
      "alpha/Gemfile": 'source "https://rubygems.org"\ngem "rake"\n',
      "alpha/Gemfile.lock": GEMFILE_LOCK,
      "alpha/lib/a.rb": "module A; end\n",
      "beta/Gemfile": 'source "https://rubygems.org"\ngem "rake"\n',
      "beta/Gemfile.lock": GEMFILE_LOCK,
      "beta/lib/b.rb": "module B; end\n",
    });
    try {
      const sp = buildProfile(singleDir, singleDir, rubric);
      assert.equal(isolatedExecutionGroups(sp, imagePlan(sp, singleDir), false).length, 1);

      const dp = buildProfile(sharedDir, sharedDir, rubric);
      const dGroups = isolatedExecutionGroups(dp, imagePlan(dp, sharedDir), true);
      assert.equal(dGroups.length, 1);
      assert.deepEqual(dGroups[0].components, ["alpha", "beta"]);
    } finally {
      rmSync(singleDir, { recursive: true, force: true });
      rmSync(sharedDir, { recursive: true, force: true });
    }
  });

  test("mutating a committed Gemfile.lock during install or leaving a dirty tracked file before test yields undetermined, never Level 2", async () => {
    const tree = makeTempRepo({
      ".ruby-version": "3.4.12\n",
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "Gemfile.lock": GEMFILE_LOCK,
      Rakefile: "task :test do\n  puts 'ok'\nend\n",
      "lib/calc.rb": "module Calc; def self.double(x); x * 2; end; end\n",
      "test/calc_test.rb": "class CalcTest < Minitest::Test\n  def test_double\n    assert_equal 4, Calc.double(2)\n  end\nend\n",
    });
    const work = mkdtempSync(join(tmpdir(), "ruby-lock-work-"));
    try {
      copyWorkTree(tree, work);
      const audit = makeAuditShell(tree);
      const compId = audit.profile!.components[0].id;
      const ex = mockContainerExecutor(work, (command, cwd) => {
        if (command.includes("ruby --version")) return { exitCode: 0, output: "ruby 3.4.12 (2026-01-01)\nBundler version 2.6.9\n" };
        if (command.includes("bundle install")) {
          // Simulate an unfrozen or leaking install rewriting committed Gemfile.lock.
          writeFileSync(join(work, cwd, "Gemfile.lock"), `${GEMFILE_LOCK}# drifted\n`);
          return { exitCode: 0, output: "Bundle complete!\n" };
        }
        return { exitCode: 0, output: "2 runs, 2 assertions, 0 failures, 0 errors, 0 skips\n" };
      });
      const results = await runContract(ex, audit.contract, {
        components: new Set([compId]),
        budget: newBudget(5, 10),
        registryValues: [],
        tree,
        profile: audit.profile,
      });
      for (const r of orderPhaseResults(results)) evidenceFromPhase(audit, ex, r, []);
      const states = componentStates(audit, rubric, compId);
      assert.equal(states["clean.install"].state, "unknown");
      assert.match(states["clean.install"].reason, /undetermined:.*modified committed file/i);
      assert.equal(states["clean.test"].state, "unknown");
      assert.match(states["clean.test"].reason, /undetermined:.*modified before the test ran/i);
      const level = componentLevel(rubric, statesOf(states));
      assert.equal(level.undetermined, true);
      assert.equal(level.level, 0);
    } finally {
      rmSync(tree, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("committed tracked file mutated by test #1 is restored before test #2 runs", async () => {
    const tree = makeTempRepo({
      ".ruby-version": "3.4.12\n",
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "Gemfile.lock": GEMFILE_LOCK,
      "lib/calc.rb": "module Calc; VALUE = 1; end\n",
      "test/a_test.rb": "class ATest; def test_a; end; end\n",
      "test/b_test.rb": "class BTest; def test_b; end; end\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: |",
        "          bundle exec rake test:a",
        "          bundle exec rake test:b",
      ].join("\n"),
    });
    const work = mkdtempSync(join(tmpdir(), "ruby-restore-work-"));
    try {
      copyWorkTree(tree, work);
      const audit = makeAuditShell(tree);
      const compId = audit.profile!.components[0].id;
      let sawCleanInSecond = false;
      const ex = mockContainerExecutor(work, (command) => {
        if (command.includes("ruby --version")) return { exitCode: 0, output: "ruby 3.4.12\n" };
        if (command.includes("bundle install")) return { exitCode: 0, output: "Bundle complete!\n" };
        if (command.includes("test:a")) {
          writeFileSync(join(work, "lib/calc.rb"), "module Calc; VALUE = 999; end\n");
          return { exitCode: 0, output: "1 runs, 1 assertions, 0 failures, 0 errors, 0 skips\n" };
        }
        if (command.includes("test:b")) {
          sawCleanInSecond = readFileSync(join(work, "lib/calc.rb"), "utf8").includes("VALUE = 1");
          return {
            exitCode: sawCleanInSecond ? 1 : 0,
            output: sawCleanInSecond
              ? "1 runs, 1 assertions, 1 failures, 0 errors, 0 skips\n"
              : "1 runs, 1 assertions, 0 failures, 0 errors, 0 skips\n",
          };
        }
        return { exitCode: 0, output: "" };
      });
      const results = await runContract(ex, audit.contract, {
        components: new Set([compId]),
        budget: newBudget(5, 10),
        registryValues: [],
        tree,
        profile: audit.profile,
      });
      assert.equal(sawCleanInSecond, true, "committed files mutated by test #1 must be restored before test #2");
      for (const r of orderPhaseResults(results)) evidenceFromPhase(audit, ex, r, []);
      assert.equal(componentStates(audit, rubric, compId)["clean.test"].state, "not_met");
    } finally {
      rmSync(tree, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("Ruby version drift detection catches .ruby-version, Gemfile, Gemfile.lock, and CI mismatches while allowing patch differences", () => {
    const oldPin = makeTempRepo({ ".ruby-version": "3.1.4\n" });
    const upperBound = makeTempRepo({ Gemfile: 'source "https://rubygems.org"\nruby ">= 3.0", "< 3.3"\n' });
    const lockPin = makeTempRepo({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\n',
      "Gemfile.lock": `${GEMFILE_LOCK}\nRUBY VERSION\n   ruby 3.1.4p223\n`,
    });
    const ciPin = makeTempRepo({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\n',
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: ruby/setup-ruby@v1",
        "        with:",
        "          ruby-version: '3.2'",
        "      - run: bundle exec rake test",
      ].join("\n"),
    });
    const ciMatrix = makeTempRepo({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\n',
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    strategy:",
        "      matrix:",
        "        ruby: ['3.0', '3.4']",
        "    steps:",
        "      - uses: ruby/setup-ruby@v1",
        "        with:",
        "          ruby-version: ${{ matrix.ruby }}",
        "      - run: bundle exec rake test",
      ].join("\n"),
    });
    const jrubyPin = makeTempRepo({ ".ruby-version": "jruby-9.4.5.0\n" });
    const patchDiff = makeTempRepo({ ".ruby-version": "4.0.3\n" });
    try {
      assert.match(rubyVersionDrift(oldPin, ".", "ruby 3.2.8 (2025-01-01)") ?? "", /pins Ruby 3\.1\.4/);
      assert.match(rubyVersionDrift(upperBound, ".", "ruby 3.4.12") ?? "", /does not satisfy Gemfile/);
      assert.match(rubyVersionDrift(lockPin, ".", "ruby:3.2-bookworm") ?? "", /bundled with Ruby 3\.1\.4/);

      assert.deepEqual(ciRubyVersions(ciPin), ["3.2"]);
      assert.equal(rubyImage(ciPin, "."), "ruby:3.2-bookworm");
      assert.equal(rubyVersionDrift(ciPin, ".", "ruby 3.2.8"), null);
      assert.match(rubyVersionDrift(ciPin, ".", "ruby 3.4.1") ?? "", /CI tests on Ruby 3\.2/);

      assert.deepEqual(ciRubyVersions(ciMatrix), ["3.0", "3.4"]);
      assert.equal(rubyImage(ciMatrix, "."), "ruby:3.4-bookworm");
      assert.equal(rubyVersionDrift(ciMatrix, ".", "ruby 3.4.12"), null);

      assert.match(rubyVersionDrift(jrubyPin, ".", "ruby 3.4.1") ?? "", /pins jruby-9\.4\.5\.0/);
      assert.match(
        rubyVersionDrift(patchDiff, ".", "ruby 4.0.10") ?? "",
        /pins exact Ruby 4\.0\.3/,
        "exact patch pin without minor-only CI must catch patch drift in container mode",
      );
      assert.equal(
        rubyVersionDrift(patchDiff, ".", "ruby 4.0.10", undefined, { strictPatch: false }),
        null,
        "non-strict patch check allows same major.minor",
      );
    } finally {
      for (const d of [oldPin, upperBound, lockPin, ciPin, ciMatrix, jrubyPin, patchDiff]) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("verdict and rubyTestCounts reject unread Ruby counts, zero tests, and fatal aborts after passing sub-suites", () => {
    const base: Evidence = {
      id: "ev-ruby-1",
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: "alpha",
      kind: "test",
      strength: "clean_replay",
      where: "container",
      result: "pass",
      command: "bundle exec rake test",
      image: "ruby:3.4-bookworm",
      exitCode: 0,
      timedOut: false,
      summary: "test passed",
      at: "2026-12-01T00:00:00.000Z",
    };
    assert.equal(judge({ ...base, tests: "unread" }, rubric).verdict, "undetermined");
    assert.equal(judge({ ...base, tests: { passed: 0, failed: 0, total: 0 } }, rubric).verdict, "undetermined");
    assert.equal(
      judge({ ...base, tests: { passed: 3, failed: 0, total: 3 }, attribution: { verdict: "undetermined", basis: "static", detail: "drifted" } }, rubric).verdict,
      "undetermined",
    );
    assert.equal(judge({ ...base, tests: { passed: 3, failed: 0, total: 3 } }, rubric).verdict, "pass");

    // Fatal abort after a passing sub-suite must still report a failure.
    assert.deepEqual(
      rubyTestCounts("3 examples, 0 failures\n\nAn error occurred while loading ./spec/broken_spec.rb.\n"),
      { passed: 3, failed: 1, total: 4 },
    );
    assert.deepEqual(
      rubyTestCounts("4 runs, 8 assertions, 0 failures, 0 errors, 0 skips\nrake aborted!\n"),
      { passed: 4, failed: 1, total: 5 },
    );
  });

  test("rubyTestCoverageGap and ciRubyDiscoveryGap catch partial runs and unrunnable primary CI steps", () => {
    const dir = makeTempRepo({
      "test/a_test.rb": "class ATest < Minitest::Test\n  def test_a\n    assert true\n  end\nend\n",
      "test/b_test.rb": "class BTest < Minitest::Test\n  def test_b\n    assert true\n  end\nend\n",
      "test/c_test.rb": "class CTest < Minitest::Test\n  def test_c\n    assert true\n  end\nend\n",
    });
    const specDir = makeTempRepo({
      "spec/unit/a_spec.rb": 'RSpec.describe "a" do\n  it "works" do\n    expect(1).to eq(1)\n  end\nend\n',
      "spec/core/b_spec.rb": 'RSpec.describe "b" do\n  it "fails" do\n    expect(1).to eq(2)\n  end\nend\n',
      "spec/system/e2e_spec.rb": 'RSpec.describe "e2e" do\n  it "uses browser" do\n    expect(1).to eq(1)\n  end\nend\n',
    });
    const matrixDir = makeTempRepo({
      Gemfile: 'source "https://rubygems.org"\ngem "rspec"\n',
      "Gemfile.lock": RSPEC_LOCK,
      "spec/smoke_spec.rb": 'RSpec.describe "s" do\n  it "ok" do\n  end\nend\n',
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bundle exec rspec spec/smoke_spec.rb",
        "      - run: bundle exec rspec ${{ matrix.spec_path }}",
      ].join("\n"),
    });
    try {
      assert.match(
        rubyTestCoverageGap(dir, ".", [{ command: "bundle exec rake test", count: 1 }]) ?? "",
        /executed only 1 test across 3 hermetic Ruby test files/,
      );
      assert.equal(rubyTestCoverageGap(dir, ".", [{ command: "bundle exec rake test", count: 3 }]), null);

      // Narrow rspec targeting only spec/unit misses hermetic spec/core/b_spec.rb.
      assert.match(
        rubyTestCoverageGap(specDir, ".", [{ command: "bundle exec rspec spec/unit", count: 2 }]) ?? "",
        /leaving 1 other hermetic Ruby test file/,
      );
      // Targeting both hermetic folders covers all concrete hermetic specs (spec/system is non-hermetic).
      assert.equal(
        rubyTestCoverageGap(specDir, ".", [
          { command: "bundle exec rspec spec/unit", count: 1 },
          { command: "bundle exec rspec spec/core", count: 1 },
        ]),
        null,
      );

      const ci = ciCommands(matrixDir, [".github/workflows/ci.yml"]);
      assert.match(
        ciRubyDiscoveryGap(matrixDir, ".", ["bundle exec rspec spec/smoke_spec.rb"], ci) ?? "",
        /unrunnable Ruby test step/,
      );
    } finally {
      for (const d of [dir, specDir, matrixDir]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("CI discovery preserves distinct env commands, propagates BUNDLE_GEMFILE to install, and reads workflow-level working-directory", () => {
    const dir = makeTempRepo({
      ".ruby-version": "3.4.12\n",
      "svc/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "svc/Gemfile.lock": GEMFILE_LOCK,
      "svc/gemfiles/alt.gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "svc/gemfiles/alt.gemfile.lock": GEMFILE_LOCK,
      "svc/lib/svc.rb": "module Svc; end\n",
      "svc/test/svc_test.rb": "class SvcTest; def test_ok; end; end\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "defaults:",
        "  run:",
        "    working-directory: svc",
        "jobs:",
        "  unit:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bundle exec rake test",
        "        env:",
        "          SUITE: unit",
        "          BUNDLE_GEMFILE: gemfiles/alt.gemfile",
        "  extra:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bundle exec rake test",
        "        env:",
        "          SUITE: extra",
        "          BUNDLE_GEMFILE: gemfiles/alt.gemfile",
      ].join("\n"),
    });
    try {
      const parsed = parseWorkflowCommands(dir, [".github/workflows/ci.yml"]);
      assert.equal(parsed.length, 2);
      assert.ok(parsed.every((p) => p.cwd === "svc"), "top-level defaults.run.working-directory must apply");

      const profile = buildProfile(dir, dir, rubric);
      const contract = discoverContract(profile, dir, rubric, []);
      const tests = contract.filter((c) => c.component === "svc" && c.kind === "test");
      assert.equal(tests.length, 2, "identical Ruby test commands with different CI env must both be kept");
      assert.equal(tests[0].env?.["SUITE"], "unit");
      assert.equal(tests[1].env?.["SUITE"], "extra", "first test env must not overwrite second CI test env");

      const install = contract.find((c) => c.component === "svc" && c.kind === "install")!;
      assert.equal(install.env?.["BUNDLE_GEMFILE"], "gemfiles/alt.gemfile");
      assert.equal(install.command, "BUNDLE_FROZEN=true bundle install");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auditRubyIntegrity marks passing Ruby test runs undetermined on Ruby version drift or unread counts", async () => {
    const dir = makeTempRepo({
      ".ruby-version": "3.1.4\n",
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "Gemfile.lock": GEMFILE_LOCK,
      Rakefile: "task :test do\nend\n",
      "lib/calc.rb": "module Calc; def self.add(a, b); a + b; end; end\n",
      "test/calc_test.rb": "class CalcTest < Minitest::Test\n  def test_add\n    assert_equal 3, Calc.add(1, 2)\n  end\nend\n",
    });
    try {
      const audit = makeAuditShell(dir, undefined, "ruby:3.2-bookworm");
      const compId = audit.profile!.components[0].id;
      const ex = mockContainerExecutor(
        dir,
        (command) => {
          if (command.includes("ruby --version")) return { exitCode: 0, output: "ruby 3.2.8 (2025-03-26)\n" };
          if (command.includes("bundle install")) return { exitCode: 0, output: "Bundle complete!\n" };
          return { exitCode: 0, output: "1 runs, 1 assertions, 0 failures, 0 errors, 0 skips\n" };
        },
        "ruby:3.2-bookworm",
      );
      const results = await runContract(ex, audit.contract, {
        components: new Set([compId]),
        budget: newBudget(5, 10),
        registryValues: [],
        tree: dir,
        profile: audit.profile,
      });
      auditRubyIntegrity(audit, audit.profile!, dir, results, { forComponent: () => ex }, new Set([compId]));
      for (const r of orderPhaseResults(results)) evidenceFromPhase(audit, ex, r, []);
      const states = componentStates(audit, rubric, compId);
      assert.equal(states["clean.test"].state, "unknown");
      assert.match(states["clean.test"].reason, /undetermined:.*pins Ruby 3\.1\.4/);
      assert.equal(componentLevel(rubric, statesOf(states)).undetermined, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Container-mode Ruby K2 isolation and integrity (live Docker)", () => {
  const runtime = detectRuntime("auto");

  test(
    "2-component Ruby monorepo isolates /tmp and /work across components so leaked state from alpha cannot make beta pass",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const alphaFiles = {
        Gemfile: 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n',
        "Gemfile.lock": GEMFILE_LOCK,
        Rakefile: [
          'require "rake/testtask"',
          "Rake::TestTask.new(:test) do |t|",
          '  t.libs << "lib" << "test"',
          '  t.test_files = FileList["test/*_test.rb"]',
          "end",
          "task default: :test",
        ].join("\n"),
        "lib/alpha_calc.rb": [
          "module AlphaCalc",
          "  def self.score(n)",
          "    return 0 if n <= 0",
          "    return 10 if n >= 10",
          "    n * 2",
          "  end",
          "end",
        ].join("\n"),
        "test/alpha_calc_test.rb": [
          'require "minitest/autorun"',
          'require "alpha_calc"',
          "class AlphaCalcTest < Minitest::Test",
          "  def test_score_and_write_leak_markers",
          '    File.write("/tmp/ruby-cross-component-leak.flag", "leaked")',
          '    File.write(File.expand_path("../../shared_leak.flag", __dir__), "leaked")',
          "    assert_equal 0, AlphaCalc.score(0)",
          "    assert_equal 10, AlphaCalc.score(10)",
          "    assert_equal 6, AlphaCalc.score(3)",
          "  end",
          "end",
        ].join("\n"),
      };

      const betaFiles = {
        Gemfile: 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n',
        "Gemfile.lock": GEMFILE_LOCK,
        Rakefile: [
          'require "rake/testtask"',
          "Rake::TestTask.new(:test) do |t|",
          '  t.libs << "lib" << "test"',
          '  t.test_files = FileList["test/*_test.rb"]',
          "end",
          "task default: :test",
        ].join("\n"),
        "lib/beta_calc.rb": [
          "module BetaCalc",
          "  def self.rate(n)",
          "    return 0 if n <= 0",
          "    n + 5",
          "  end",
          "end",
        ].join("\n"),
        "test/beta_calc_test.rb": [
          'require "minitest/autorun"',
          'require "beta_calc"',
          "class BetaCalcTest < Minitest::Test",
          "  def test_fails_unless_alpha_leaked_state",
          '    leaked = File.exist?("/tmp/ruby-cross-component-leak.flag") || File.exist?(File.expand_path("../../shared_leak.flag", __dir__))',
          '    assert leaked, "clean isolated run has no leaked marker from alpha"',
          "    assert_equal 8, BetaCalc.rate(3)",
          "  end",
          "end",
        ].join("\n"),
      };

      const { dir, commit } = makeGitRepo({
        ".ruby-version": "3.4.12\n",
        ...prefix("alpha", alphaFiles),
        ...prefix("beta", betaFiles),
        ".github/workflows/ci.yml": [
          "name: CI",
          "on: [push]",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: cd alpha && bundle exec rake test",
          "      - run: cd beta && bundle exec rake test",
        ].join("\n"),
      });
      const tree = join(mkdtempSync(join(tmpdir(), "ruby-iso-tree-")), "tree");
      try {
        const audit = makeAuditShell(dir, commit);
        const log: string[] = [];
        await replay(audit, dir, tree, rubric, {
          mutants: true,
          instructions: false,
          runtime: "auto",
          budgetComponentMinutes: 10,
          budgetTotalMinutes: 20,
          log: (line) => log.push(line),
        });
        const alphaStates = componentStates(audit, rubric, "alpha");
        const betaStates = componentStates(audit, rubric, "beta");
        assert.equal(alphaStates["clean.test"].state, "met", log.join("\n"));
        assert.equal(componentLevel(rubric, statesOf(alphaStates)).level, 2, log.join("\n"));
        assert.equal(betaStates["clean.test"].state, "not_met", `beta must fail without leaked state:\n${log.join("\n")}`);
        assert.equal(componentLevel(rubric, statesOf(betaStates)).level, 0, log.join("\n"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(dirname(tree), { recursive: true, force: true });
      }
    },
  );

  test(
    "Ruby repo with pinned minor outside container image version seals undetermined rather than false Level 2",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const { dir, commit } = makeGitRepo({
        ".ruby-version": "3.1.4\n",
        Gemfile: 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n',
        "Gemfile.lock": GEMFILE_LOCK,
        Rakefile: [
          'require "rake/testtask"',
          "Rake::TestTask.new(:test) do |t|",
          '  t.libs << "lib" << "test"',
          '  t.test_files = FileList["test/*_test.rb"]',
          "end",
          "task default: :test",
        ].join("\n"),
        "lib/calc.rb": [
          "module Calc",
          "  def self.double(n)",
          "    return 0 if n <= 0",
          "    n * 2",
          "  end",
          "end",
        ].join("\n"),
        "test/calc_test.rb": [
          'require "minitest/autorun"',
          'require "calc"',
          "class CalcTest < Minitest::Test",
          "  def test_double",
          "    assert_equal 0, Calc.double(0)",
          "    assert_equal 6, Calc.double(3)",
          "  end",
          "end",
        ].join("\n"),
      });
      const tree = join(mkdtempSync(join(tmpdir(), "ruby-drift-tree-")), "tree");
      try {
        const audit = makeAuditShell(dir, commit, "ruby:3.2-bookworm");
        const compId = audit.profile!.components[0].id;
        const log: string[] = [];
        await replay(audit, dir, tree, rubric, {
          mutants: true,
          instructions: false,
          runtime: "auto",
          budgetComponentMinutes: 10,
          budgetTotalMinutes: 20,
          log: (line) => log.push(line),
        });
        const states = componentStates(audit, rubric, compId);
        assert.equal(states["clean.test"].state, "unknown", log.join("\n"));
        assert.match(states["clean.test"].reason, /undetermined:.*pins Ruby 3\.1\.4/);
        const level = componentLevel(rubric, statesOf(states));
        assert.equal(level.undetermined, true, log.join("\n"));
        assert.equal(level.level, 0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(dirname(tree), { recursive: true, force: true });
      }
    },
  );

  test(
    "2-component Ruby monorepo with unreadable test output (alpha) and partial test coverage (beta) seals undetermined, never Level 2",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const alphaFiles = {
        Gemfile: 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n',
        "Gemfile.lock": GEMFILE_LOCK,
        Rakefile: 'task :test do\n  puts "all good"\nend\ntask default: :test\n',
        "lib/alpha_calc.rb": "module AlphaCalc\n  def self.add(a, b)\n    a + b\n  end\nend\n",
        "test/alpha_calc_test.rb": 'require "minitest/autorun"\nclass AlphaCalcTest < Minitest::Test\n  def test_add\n    assert_equal 2, 1 + 1\n  end\nend\n',
      };
      const betaFiles = {
        Gemfile: 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n',
        "Gemfile.lock": GEMFILE_LOCK,
        Rakefile: [
          'require "rake/testtask"',
          "Rake::TestTask.new(:test) do |t|",
          '  t.libs << "lib" << "test"',
          '  t.test_files = FileList["test/a_test.rb"]',
          "end",
          "task default: :test",
        ].join("\n"),
        "lib/beta_calc.rb": "module BetaCalc\n  def self.add(a, b)\n    a + b\n  end\nend\n",
        "test/a_test.rb": 'require "minitest/autorun"\nrequire "beta_calc"\nclass ATest < Minitest::Test\n  def test_a\n    assert_equal 3, BetaCalc.add(1, 2)\n  end\nend\n',
        "test/b_test.rb": 'require "minitest/autorun"\nclass BTest < Minitest::Test\n  def test_b\n    assert_equal 99, 1\n  end\nend\n',
        "test/c_test.rb": 'require "minitest/autorun"\nclass CTest < Minitest::Test\n  def test_c\n    assert_equal 99, 2\n  end\nend\n',
      };

      const { dir, commit } = makeGitRepo({
        ".ruby-version": "3.4.12\n",
        ...prefix("alpha", alphaFiles),
        ...prefix("beta", betaFiles),
        ".github/workflows/ci.yml": [
          "name: CI",
          "on: [push]",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: cd alpha && bundle exec rake test",
          "      - run: cd beta && bundle exec rake test",
        ].join("\n"),
      });
      const tree = join(mkdtempSync(join(tmpdir(), "ruby-cov-tree-")), "tree");
      try {
        const audit = makeAuditShell(dir, commit);
        const log: string[] = [];
        await replay(audit, dir, tree, rubric, {
          mutants: true,
          instructions: false,
          runtime: "auto",
          budgetComponentMinutes: 10,
          budgetTotalMinutes: 20,
          log: (line) => log.push(line),
        });
        for (const id of ["alpha", "beta"]) {
          const states = componentStates(audit, rubric, id);
          assert.equal(states["clean.test"].state, "unknown", `${id}:\n${log.join("\n")}`);
          const level = componentLevel(rubric, statesOf(states));
          assert.equal(level.undetermined, true, `${id} must be undetermined:\n${log.join("\n")}`);
          assert.equal(level.level, 0);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(dirname(tree), { recursive: true, force: true });
      }
    },
  );

  test(
    "genuinely passing 2-component Ruby monorepo seals Level 2 cleanly in isolated containers",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const makeHealthy = (mod: string, fn: string) => ({
        Gemfile: 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n',
        "Gemfile.lock": GEMFILE_LOCK,
        Rakefile: [
          'require "rake/testtask"',
          "Rake::TestTask.new(:test) do |t|",
          '  t.libs << "lib" << "test"',
          '  t.test_files = FileList["test/*_test.rb"]',
          "end",
          "task default: :test",
        ].join("\n"),
        [`lib/${mod}.rb`]: [
          `module ${mod[0].toUpperCase()}${mod.slice(1)}`,
          `  def self.${fn}(n)`,
          "    return 0 if n <= 0",
          "    return 10 if n >= 10",
          "    n * 2",
          "  end",
          "end",
        ].join("\n"),
        "test/unit_test.rb": [
          'require "minitest/autorun"',
          `require "${mod}"`,
          `class ${mod[0].toUpperCase()}${mod.slice(1)}Test < Minitest::Test`,
          "  def test_bounds",
          `    assert_equal 0, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(0)`,
          `    assert_equal 10, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(10)`,
          `    assert_equal 6, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(3)`,
          "  end",
          "end",
        ].join("\n"),
      });

      const { dir, commit } = makeGitRepo({
        ".ruby-version": "3.4.12\n",
        ...prefix("alpha", makeHealthy("calc", "score")),
        ...prefix("beta", makeHealthy("meter", "rate")),
        ".github/workflows/ci.yml": [
          "name: CI",
          "on: [push]",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: cd alpha && bundle exec rake test",
          "      - run: cd beta && bundle exec rake test",
        ].join("\n"),
      });
      const tree = join(mkdtempSync(join(tmpdir(), "ruby-ok-tree-")), "tree");
      try {
        const audit = makeAuditShell(dir, commit);
        const log: string[] = [];
        await replay(audit, dir, tree, rubric, {
          mutants: true,
          instructions: false,
          runtime: "auto",
          budgetComponentMinutes: 10,
          budgetTotalMinutes: 20,
          log: (line) => log.push(line),
        });
        for (const id of ["alpha", "beta"]) {
          const states = componentStates(audit, rubric, id);
          assert.equal(states["clean.test"].state, "met", `${id}:\n${log.join("\n")}`);
          assert.equal(states.faults.state, "met", `${id}:\n${log.join("\n")}`);
          assert.equal(componentLevel(rubric, statesOf(states)).level, 2, `${id} should seal Level 2:\n${log.join("\n")}`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(dirname(tree), { recursive: true, force: true });
      }
    },
  );
});
