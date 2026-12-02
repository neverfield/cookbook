import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { detectRuntime, homeCommand, startArgs } from "../skill/agent-readiness/scripts/lib/container.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { parseWorkflowJobs } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import {
  RUBY_ISOLATION_ROOT,
  RUBY_PROBE_COMMAND,
  ciRubyDivergence,
  ciRubyPinInfo,
  isFrozenRubyInstall,
  parseBundlerVersion,
  parseGemfileLock,
  parseRubyProbe,
  rubyContainerEnv,
  rubyContainerEquivalenceGap,
  rubyIsolationDirs,
  rubyPlatformCompatible,
  rubyStaticHygieneGap,
  rubyVersionDrift,
} from "../skill/agent-readiness/scripts/lib/languages/ruby.ts";
import type { RubyRuntimeProbe } from "../skill/agent-readiness/scripts/lib/languages/ruby.ts";
import { componentLevel, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import {
  auditRubyIntegrity,
  newBudget,
  replay,
  runContract,
} from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Audit } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

function makeTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "container-ruby-eq-"));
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
    id: `aud-ruby-eq-${Date.now()}`,
    repo: { name: "synthetic-ruby-eq", commit, dirtyTree: false },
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

const HEALTHY_GEMFILE = 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n';

const HEALTHY_LOCK = [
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

const HEALTHY_RAKEFILE = [
  'require "rake/testtask"',
  "Rake::TestTask.new(:test) do |t|",
  '  t.libs << "lib" << "test"',
  '  t.test_files = FileList["test/*_test.rb"]',
  "end",
  "task default: :test",
].join("\n");

const HEALTHY_LIB = [
  "module Pricing",
  "  def self.discount(total)",
  "    return 0 if total <= 0",
  "    return 10 if total >= 10",
  "    total * 2",
  "  end",
  "end",
].join("\n");

const HEALTHY_TEST = [
  'require "minitest/autorun"',
  'require "pricing"',
  "class PricingTest < Minitest::Test",
  "  def test_discount_bounds",
  "    assert_equal 0, Pricing.discount(0)",
  "    assert_equal 0, Pricing.discount(-1)",
  "    assert_equal 10, Pricing.discount(10)",
  "    assert_equal 10, Pricing.discount(11)",
  "    assert_equal 6, Pricing.discount(3)",
  "  end",
  "end",
].join("\n");

function healthyRubyFiles(overrides: Record<string, string | null> = {}): Record<string, string> {
  const base: Record<string, string> = {
    ".ruby-version": "3.4.12\n",
    Gemfile: HEALTHY_GEMFILE,
    "Gemfile.lock": HEALTHY_LOCK,
    Rakefile: HEALTHY_RAKEFILE,
    "lib/pricing.rb": HEALTHY_LIB,
    "test/pricing_test.rb": HEALTHY_TEST,
    ".github/workflows/ci.yml": [
      "name: CI",
      "on: [push]",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - uses: ruby/setup-ruby@v1",
      "        with:",
      "          ruby-version: '3.4.12'",
      "          bundler-cache: true",
      "      - run: bundle exec rake test",
    ].join("\n"),
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null) delete base[k];
    else base[k] = v;
  }
  return base;
}

function makeHealthyProbe(overrides: Partial<RubyRuntimeProbe> = {}): RubyRuntimeProbe {
  return {
    ruby: "3.4.12",
    bundler: "2.6.9",
    platform: "x86_64-linux",
    bundlePath: `${RUBY_ISOLATION_ROOT}/gem-home`,
    defaultDir: "/usr/local/lib/ruby/gems/3.4.0",
    specDirs: [
      "/usr/local/lib/ruby/gems/3.4.0/gems/bundler-2.6.9",
      "/usr/local/lib/ruby/gems/3.4.0/gems/minitest-5.25.4",
      "/usr/local/lib/ruby/gems/3.4.0/gems/rake-13.2.1",
    ],
    outerRubyopt: "",
    outerRubylib: "",
    outerGemHome: `${RUBY_ISOLATION_ROOT}/gem-home`,
    outerGemPath: `${RUBY_ISOLATION_ROOT}/gem-home`,
    outerBundlePath: "",
    ...overrides,
  };
}

describe("Container-mode Ruby CI-equivalence invariants (unit)", () => {
  test("container isolation env and directories redirect GEM_HOME, GEM_PATH, and Bundler config away from /usr/local/bundle", () => {
    const env = rubyContainerEnv();
    const dirs = rubyIsolationDirs();
    assert.equal(env["GEM_HOME"], `${RUBY_ISOLATION_ROOT}/gem-home`);
    assert.equal(env["GEM_PATH"], `${RUBY_ISOLATION_ROOT}/gem-home`);
    assert.equal(env["BUNDLE_APP_CONFIG"], `${RUBY_ISOLATION_ROOT}/bundle-config`);
    assert.equal(env["BUNDLE_USER_CONFIG"], `${RUBY_ISOLATION_ROOT}/bundle-home/config`);
    assert.ok(dirs.includes(`${RUBY_ISOLATION_ROOT}/gem-home`));
    assert.ok(dirs.includes(`${RUBY_ISOLATION_ROOT}/bundle-config`));
    assert.ok(!dirs.includes(`${RUBY_ISOLATION_ROOT}/bundle-home/config`), "BUNDLE_USER_CONFIG must be a file path, not a created directory");

    const args = startArgs("readiness-test", "ruby:3.4-bookworm", "/tmp/work", null, {}, () => false, 600, env);
    assert.ok(args.includes(`GEM_HOME=${RUBY_ISOLATION_ROOT}/gem-home`));
    assert.ok(args.includes(`GEM_PATH=${RUBY_ISOLATION_ROOT}/gem-home`));
    assert.ok(args.includes(`BUNDLE_APP_CONFIG=${RUBY_ISOLATION_ROOT}/bundle-config`));

    const cmd = homeCommand("1000:1000", dirs);
    assert.match(cmd, /\/tmp\/readiness-ruby\/gem-home/);
    assert.match(cmd, /chmod 1777/);
  });

  test("parseRubyProbe parses runtime probe output and rejects non-isolated spec dirs and leaked env", () => {
    assert.match(RUBY_PROBE_COMMAND, /OUTER_RUBYOPT=/);
    assert.match(RUBY_PROBE_COMMAND, /DEFAULT_DIR=/);
    const parsed = parseRubyProbe(
      [
        "OUTER_RUBYOPT=",
        "OUTER_RUBYLIB=",
        `OUTER_GEM_HOME=${RUBY_ISOLATION_ROOT}/gem-home`,
        `OUTER_GEM_PATH=${RUBY_ISOLATION_ROOT}/gem-home`,
        "OUTER_BUNDLE_PATH=",
        "RUBY=3.4.12",
        "BUNDLER=2.6.9",
        "PLATFORM=aarch64-linux",
        `BUNDLE_PATH=${RUBY_ISOLATION_ROOT}/gem-home`,
        "DEFAULT_DIR=/usr/local/lib/ruby/gems/3.4.0",
        `SPEC_DIRS=${RUBY_ISOLATION_ROOT}/gem-home/gems/foo-1.0.0,/usr/local/lib/ruby/gems/3.4.0/gems/rake-13.2.1,/work`,
      ].join("\n"),
    );
    assert.ok(parsed);
    assert.equal(parsed.ruby, "3.4.12");
    assert.equal(parsed.bundler, "2.6.9");
    assert.equal(parsed.platform, "aarch64-linux");
    assert.equal(parsed.defaultDir, "/usr/local/lib/ruby/gems/3.4.0");
    assert.equal(parsed.specDirs.length, 3);
    assert.equal(parseRubyProbe("unrelated output"), null);

    const dir = makeTempRepo(healthyRubyFiles());
    try {
      const baseInput = {
        tree: dir,
        dir: ".",
        actualRuby: "ruby 3.4.12",
        installRun: { command: "BUNDLE_FROZEN=true bundle install", passed: true },
        testRuns: [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:12", tier: "ci" }],
      };

      assert.equal(rubyContainerEquivalenceGap({ ...baseInput, probe: parsed }), null);

      assert.match(
        rubyContainerEquivalenceGap({
          ...baseInput,
          probe: makeHealthyProbe({ specDirs: ["/usr/local/bundle/gems/leaked-1.0.0"] }),
        }) ?? "",
        /non-isolated path \(\/usr\/local\/bundle\/gems\/leaked-1\.0\.0\)/,
      );

      assert.match(
        rubyContainerEquivalenceGap({
          ...baseInput,
          probe: makeHealthyProbe({ specDirs: ["/work/vendor/bundle/ruby/3.4.0/gems/foo-1.0.0"] }),
        }) ?? "",
        /non-isolated path \(\/work\/vendor\/bundle/,
      );

      assert.match(
        rubyContainerEquivalenceGap({
          ...baseInput,
          probe: makeHealthyProbe({ outerGemHome: "/usr/local/bundle" }),
        }) ?? "",
        /GEM_HOME \(\/usr\/local\/bundle\) was not isolated/,
      );

      assert.match(
        rubyContainerEquivalenceGap({
          ...baseInput,
          probe: makeHealthyProbe({ outerGemPath: `${RUBY_ISOLATION_ROOT}/gem-home:/usr/local/bundle` }),
        }) ?? "",
        /GEM_PATH includes non-isolated directory \(\/usr\/local\/bundle\)/,
      );

      assert.match(
        rubyContainerEquivalenceGap({
          ...baseInput,
          probe: makeHealthyProbe({ outerRubyopt: "-r/tmp/injected" }),
        }) ?? "",
        /unexpected RUBYOPT/,
      );

      assert.match(
        rubyContainerEquivalenceGap({
          ...baseInput,
          probe: makeHealthyProbe({ outerRubylib: "/tmp/extra-lib" }),
        }) ?? "",
        /unexpected RUBYLIB/,
      );

      assert.match(
        rubyContainerEquivalenceGap({
          ...baseInput,
          inheritEnv: true,
          probe: makeHealthyProbe(),
        }) ?? "",
        /host environment inheritance/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces exact Ruby version pin, rejects unpinned/patch-mismatched/dynamic CI versions, and allows minor-only CI matrix (packwerk pattern)", () => {
    const unpinned = makeTempRepo(healthyRubyFiles({ ".ruby-version": null, ".github/workflows/ci.yml": null }));
    const patchMismatch = makeTempRepo(healthyRubyFiles({ ".ruby-version": "3.4.2\n", ".github/workflows/ci.yml": null }));
    const ciPatchMismatch = makeTempRepo(
      healthyRubyFiles({
        ".ruby-version": null,
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: ruby/setup-ruby@v1",
          "        with:",
          "          ruby-version: '3.4.2'",
          "      - run: bundle exec rake test",
        ].join("\n"),
      }),
    );
    const packwerkLike = makeTempRepo(
      healthyRubyFiles({
        ".ruby-version": "4.0.3\n",
        "Gemfile.lock": HEALTHY_LOCK.replace("2.6.9", "2.4.8"),
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    strategy:",
          "      matrix:",
          "        ruby: ['3.3', '3.4', '4.0']",
          "        gemfile: ['Gemfile']",
          "    env:",
          "      BUNDLE_GEMFILE: ${{ matrix.gemfile }}",
          "    steps:",
          "      - uses: ruby/setup-ruby@v1",
          "        with:",
          "          ruby-version: ${{ matrix.ruby }}",
          "          bundler-cache: true",
          "      - run: bundle exec rake test",
        ].join("\n"),
      }),
    );
    const dynamicCiRuby = makeTempRepo(
      healthyRubyFiles({
        ".ruby-version": null,
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: ruby/setup-ruby@v1",
          "        with:",
          "          ruby-version: head",
          "      - run: bundle exec rake test",
        ].join("\n"),
      }),
    );
    const miseMismatch = makeTempRepo(
      healthyRubyFiles({
        ".ruby-version": null,
        ".github/workflows/ci.yml": null,
        ".mise.toml": '[tools]\nruby = "3.4.2"\n',
      }),
    );
    try {
      assert.match(rubyVersionDrift(unpinned, ".", "ruby 3.4.12", undefined, { requirePin: true }) ?? "", /no Ruby version pin exists/);
      assert.match(rubyVersionDrift(patchMismatch, ".", "ruby 3.4.12", undefined, { requirePin: true, strictPatch: true }) ?? "", /pins exact Ruby 3\.4\.2/);
      assert.match(rubyVersionDrift(ciPatchMismatch, ".", "ruby 3.4.12", undefined, { requirePin: true, strictPatch: true }) ?? "", /CI tests on Ruby 3\.4\.2/);
      assert.match(rubyVersionDrift(dynamicCiRuby, ".", "ruby 3.4.12", undefined, { requirePin: true, strictPatch: true }) ?? "", /non-MRI or dynamic Ruby version \(head\)/);
      assert.match(rubyVersionDrift(miseMismatch, ".", "ruby 3.4.12", undefined, { requirePin: true, strictPatch: true }) ?? "", /\.mise\.toml pins exact Ruby 3\.4\.2/);

      assert.deepEqual(ciRubyPinInfo(packwerkLike).versions, ["3.3", "3.4", "4.0"]);
      assert.equal(rubyVersionDrift(packwerkLike, ".", "ruby 4.0.10", undefined, { requirePin: true, strictPatch: true }), null);
      assert.equal(
        rubyContainerEquivalenceGap({
          tree: packwerkLike,
          dir: ".",
          actualRuby: "ruby 4.0.10",
          probe: makeHealthyProbe({ ruby: "4.0.10", bundler: "2.4.8", defaultDir: "/usr/local/lib/ruby/gems/4.0.0", specDirs: [`${RUBY_ISOLATION_ROOT}/gem-home/gems/rake-13.2.1`] }),
          installRun: { command: "BUNDLE_FROZEN=true bundle install", passed: true },
          testRuns: [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:16", tier: "ci" }],
        }),
        null,
        "packwerk-shaped minor-only CI matrix + trivial single-value matrix.gemfile must remain provably equivalent",
      );
    } finally {
      for (const d of [unpinned, patchMismatch, ciPatchMismatch, packwerkLike, dynamicCiRuby, miseMismatch]) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("enforces frozen lockfile, BUNDLED WITH exact Bundler version, PLATFORMS compatibility, and static gem hygiene", () => {
    assert.equal(isFrozenRubyInstall("BUNDLE_FROZEN=true bundle install"), true);
    assert.equal(isFrozenRubyInstall("bundle install --frozen"), true);
    assert.equal(isFrozenRubyInstall("bundle install", Object.fromEntries([["BUNDLE_FROZEN", "true"]])), true);
    assert.equal(isFrozenRubyInstall("bundle install"), false);

    assert.equal(parseBundlerVersion("Bundler version 2.6.9\n"), "2.6.9");
    assert.deepEqual(parseGemfileLock(HEALTHY_LOCK), {
      bundledWith: "2.6.9",
      platforms: ["aarch64-linux", "ruby", "x86_64-linux"],
      rubyVersion: null,
    });

    assert.equal(rubyPlatformCompatible(["aarch64-linux", "ruby", "x86_64-linux"], "aarch64-linux"), null);
    assert.match(rubyPlatformCompatible(["arm64-darwin-23"], "aarch64-linux") ?? "", /does not include x86_64-linux or ruby/);
    assert.match(rubyPlatformCompatible(["x86_64-linux"], "aarch64-linux") ?? "", /container platform \(aarch64-linux\) is not listed/);
    assert.match(rubyPlatformCompatible([], "x86_64-linux") ?? "", /declares no PLATFORMS/);

    const noLock = makeTempRepo(healthyRubyFiles({ "Gemfile.lock": null }));
    const noBundledWith = makeTempRepo(healthyRubyFiles({ "Gemfile.lock": HEALTHY_LOCK.replace(/\nBUNDLED WITH[\s\S]*$/, "\n") }));
    const wrongBundler = makeTempRepo(healthyRubyFiles({ "Gemfile.lock": HEALTHY_LOCK.replace("2.6.9", "2.5.9") }));
    const darwinOnly = makeTempRepo(
      healthyRubyFiles({
        "Gemfile.lock": HEALTHY_LOCK.replace("  aarch64-linux\n  ruby\n  x86_64-linux", "  arm64-darwin-23"),
      }),
    );
    const vendored = makeTempRepo(healthyRubyFiles({ "vendor/bundle/ruby/3.4.0/gems/foo-1.0/lib/foo.rb": "" }));
    const bundleConfig = makeTempRepo(healthyRubyFiles({ ".bundle/config": "---\nBUNDLE_WITHOUT: \"development\"\n" }));
    try {
      const common = {
        dir: ".",
        actualRuby: "ruby 3.4.12",
        probe: makeHealthyProbe(),
        installRun: { command: "BUNDLE_FROZEN=true bundle install", passed: true },
        testRuns: [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:12", tier: "ci" }],
      };

      assert.match(rubyContainerEquivalenceGap({ ...common, tree: noLock }) ?? "", /no committed Gemfile\.lock/);
      assert.match(
        rubyContainerEquivalenceGap({
          ...common,
          tree: vendored,
          installRun: { command: "bundle install", passed: true },
        }) ?? "",
        /did not run in frozen mode/,
      );
      assert.match(rubyContainerEquivalenceGap({ ...common, tree: darwinOnly }) ?? "", /does not include x86_64-linux or ruby/);
      assert.match(rubyContainerEquivalenceGap({ ...common, tree: noBundledWith }) ?? "", /no `BUNDLED WITH` version/);
      assert.match(rubyContainerEquivalenceGap({ ...common, tree: wrongBundler }) ?? "", /container ran Bundler 2\.6\.9, but Gemfile\.lock specifies `BUNDLED WITH 2\.5\.9`/);
      assert.match(rubyStaticHygieneGap(vendored, ".") ?? "", /committed vendor\/bundle/);
      assert.match(rubyContainerEquivalenceGap({ ...common, tree: vendored }) ?? "", /committed vendor\/bundle/);
      assert.match(rubyContainerEquivalenceGap({ ...common, tree: bundleConfig }) ?? "", /committed \.bundle\/config/);
    } finally {
      for (const d of [noLock, noBundledWith, wrongBundler, darwinOnly, vendored, bundleConfig]) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("ciRubyDivergence catches CI services, custom containers, setup-ruby bundler pins, dynamic/missing env, unmodeled setup steps, rewritten bare commands, and non-GHA CI", () => {
    const withServices = makeTempRepo(
      healthyRubyFiles({
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    services:",
          "      postgres:",
          "        image: postgres:16",
          "    steps:",
          "      - run: bundle exec rake test",
        ].join("\n"),
      }),
    );
    const withSetupStep = makeTempRepo(
      healthyRubyFiles({
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: bundle exec rake db:prepare",
          "      - run: bundle exec rake test",
        ].join("\n"),
      }),
    );
    const withDynamicEnv = makeTempRepo(
      healthyRubyFiles({
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    env:",
          "      API_TOKEN: ${{ secrets.API_TOKEN }}",
          "    steps:",
          "      - run: bundle exec rake test",
        ].join("\n"),
      }),
    );
    const withBundleWithout = makeTempRepo(
      healthyRubyFiles({
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    env:",
          "      BUNDLE_WITHOUT: production",
          "    steps:",
          "      - run: bundle exec rake test",
        ].join("\n"),
      }),
    );
    const withBareRake = makeTempRepo(
      healthyRubyFiles({
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: rake test",
        ].join("\n"),
      }),
    );
    const withBundlerPin = makeTempRepo(
      healthyRubyFiles({
        ".github/workflows/ci.yml": [
          "name: CI",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: ruby/setup-ruby@v1",
          "        with:",
          "          ruby-version: '3.4.12'",
          "          bundler: '2.5.9'",
          "      - run: bundle exec rake test",
        ].join("\n"),
      }),
    );
    const withCircleCi = makeTempRepo(
      healthyRubyFiles({
        ".github/workflows/ci.yml": null,
        ".circleci/config.yml": "version: 2.1\njobs:\n  test:\n    docker:\n      - image: cimg/ruby:3.4\n",
      }),
    );
    try {
      const jobs = parseWorkflowJobs(withServices);
      assert.deepEqual(jobs[0]?.services, ["postgres"]);

      assert.match(
        ciRubyDivergence(withServices, ".", [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:9", tier: "ci" }]) ?? "",
        /declares services \(postgres\)/,
      );
      assert.match(
        ciRubyDivergence(withSetupStep, ".", [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:7", tier: "ci" }]) ?? "",
        /runs setup step `bundle exec rake db:prepare`/,
      );
      assert.match(
        ciRubyDivergence(withDynamicEnv, ".", [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:8", tier: "ci" }]) ?? "",
        /sets dynamic environment variable `API_TOKEN`/,
      );
      assert.match(
        ciRubyDivergence(withBundleWithout, ".", [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:8", tier: "ci" }]) ?? "",
        /sets `BUNDLE_WITHOUT=production`/,
      );
      assert.match(
        ciRubyDivergence(withBareRake, ".", [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:6", tier: "ci" }]) ?? "",
        /CI runs bare `rake test`.*wrapped it with `bundle exec`/,
      );
      assert.match(
        ciRubyDivergence(withBundlerPin, ".", [{ command: "bundle exec rake test", source: ".github/workflows/ci.yml:11", tier: "ci" }], undefined, "", "2.6.9") ?? "",
        /pins Bundler `2\.5\.9` via setup-ruby/,
      );
      assert.match(
        ciRubyDivergence(withCircleCi, ".", [{ command: "bundle exec rake test", source: "Rakefile", tier: "task_runner" }]) ?? "",
        /repo uses \.circleci\/config\.yml/,
      );
    } finally {
      for (const d of [withServices, withSetupStep, withDynamicEnv, withBundleWithout, withBareRake, withBundlerPin, withCircleCi]) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  test("runContract flags newly created untracked Gemfile.lock during install and auditRubyIntegrity fails closed when live probe fails", async () => {
    const dir = makeTempRepo(healthyRubyFiles({ "Gemfile.lock": null }));
    try {
      const audit = makeAuditShell(dir);
      const comp = audit.profile!.components[0];
      const ex = mockContainerExecutor(dir, (cmd) => {
        if (cmd.includes("bundle install")) {
          writeFileSync(join(dir, "Gemfile.lock"), HEALTHY_LOCK);
          return { exitCode: 0, output: "Bundle complete!\n" };
        }
        return { exitCode: 0, output: "ruby 3.4.12\nBundler version 2.6.9\n" };
      });
      const results = await runContract(ex, audit.contract, {
        components: new Set([comp.id]),
        budget: newBudget(5, 10),
        registryValues: [],
        tree: dir,
        profile: audit.profile!,
      });
      const install = results.find((r) => r.cmd.kind === "install");
      assert.equal(install?.attribution?.verdict, "undetermined");
      assert.match(install?.attribution?.detail ?? "", /created untracked Ruby bundle artifact \(Gemfile\.lock\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const healthyDir = makeTempRepo(healthyRubyFiles());
    try {
      const audit = makeAuditShell(healthyDir);
      const comp = audit.profile!.components[0];
      const ex = mockContainerExecutor(healthyDir, (cmd) => {
        if (cmd.includes("ruby --version")) return { exitCode: 0, output: "ruby 3.4.12\nBundler version 2.6.9\n" };
        if (cmd.includes("bundle install")) return { exitCode: 0, output: "Bundle complete!\n" };
        return { exitCode: 0, output: "1 runs, 3 assertions, 0 failures, 0 errors, 0 skips\n" };
      });
      const results = await runContract(ex, audit.contract, {
        components: new Set([comp.id]),
        budget: newBudget(5, 10),
        registryValues: [],
        tree: healthyDir,
        profile: audit.profile!,
      });
      // When live probe fails (null), auditRubyIntegrity must fail closed to undetermined.
      auditRubyIntegrity(
        audit,
        audit.profile!,
        healthyDir,
        results,
        { forComponent: () => ex },
        new Set([comp.id]),
        new Map([[comp.id, null]]),
      );
      const testRes = results.find((r) => r.cmd.kind === "test")!;
      assert.equal(testRes.attribution?.verdict, "undetermined");
      assert.match(testRes.attribution?.detail ?? "", /Bundler runtime probe failed/);

      // With a passing equivalent probe, testRes remains clean pass (no undetermined attribution).
      delete testRes.attribution;
      auditRubyIntegrity(
        audit,
        audit.profile!,
        healthyDir,
        results,
        { forComponent: () => ex },
        new Set([comp.id]),
        new Map([[comp.id, makeHealthyProbe()]]),
      );
      assert.equal(testRes.attribution, undefined);
    } finally {
      rmSync(healthyDir, { recursive: true, force: true });
    }
  });
});

const runtime = detectRuntime("auto");

async function runLiveReplay(files: Record<string, string>, label: string): Promise<{ audit: Audit; log: string[] }> {
  const { dir, commit } = makeGitRepo(files);
  const tree = join(mkdtempSync(join(tmpdir(), `ruby-eq-live-${label}-`)), "tree");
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
    return { audit, log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirname(tree), { recursive: true, force: true });
  }
}

describe("Container-mode Ruby K2 environment equivalence (live Docker)", () => {
  test(
    "committed vendor/bundle or .bundle/config seals undetermined even when exact CI command passes and catches faults",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const { audit, log } = await runLiveReplay(
        healthyRubyFiles({
          ".bundle/config": "---\nBUNDLE_WITHOUT: \"production\"\n",
        }),
        "bundle-config",
      );
      const compId = audit.profile!.components[0].id;
      const states = componentStates(audit, rubric, compId);
      assert.equal(states["clean.test"].state, "unknown", log.join("\n"));
      assert.match(states["clean.test"].reason, /undetermined:.*committed \.bundle\/config/i);
      const level = componentLevel(rubric, statesOf(states));
      assert.equal(level.undetermined, true, log.join("\n"));
      assert.equal(level.level, 0, log.join("\n"));
    },
  );

  test(
    "Gemfile.lock without BUNDLED WITH seals undetermined rather than false Level 2",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const { audit, log } = await runLiveReplay(
        healthyRubyFiles({
          "Gemfile.lock": HEALTHY_LOCK.replace(/\nBUNDLED WITH[\s\S]*$/, "\n"),
        }),
        "no-bundled-with",
      );
      const compId = audit.profile!.components[0].id;
      const states = componentStates(audit, rubric, compId);
      assert.equal(states["clean.test"].state, "unknown", log.join("\n"));
      assert.match(states["clean.test"].reason, /undetermined:.*BUNDLED WITH/i);
      const level = componentLevel(rubric, statesOf(states));
      assert.equal(level.undetermined, true, log.join("\n"));
      assert.equal(level.level, 0, log.join("\n"));
    },
  );

  test(
    "incompatible Gemfile.lock PLATFORMS (arm64-darwin only) seals undetermined rather than false Level 2",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const { audit, log } = await runLiveReplay(
        healthyRubyFiles({
          "Gemfile.lock": HEALTHY_LOCK.replace("  aarch64-linux\n  ruby\n  x86_64-linux", "  arm64-darwin-23"),
        }),
        "darwin-platforms",
      );
      const compId = audit.profile!.components[0].id;
      const states = componentStates(audit, rubric, compId);
      assert.notEqual(componentLevel(rubric, statesOf(states)).level, 2, log.join("\n"));
      assert.equal(componentLevel(rubric, statesOf(states)).level, 0, log.join("\n"));
    },
  );

  test(
    "CI exact patch pin mismatch (3.4.2 vs container 3.4.12) and unpinned Ruby repo both seal undetermined",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const patchRun = await runLiveReplay(
        healthyRubyFiles({
          ".ruby-version": "3.4.2\n",
          ".github/workflows/ci.yml": [
            "name: CI",
            "on: [push]",
            "jobs:",
            "  test:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: ruby/setup-ruby@v1",
            "        with:",
            "          ruby-version: '3.4.2'",
            "      - run: bundle exec rake test",
          ].join("\n"),
        }),
        "patch-mismatch",
      );
      const patchComp = patchRun.audit.profile!.components[0].id;
      const patchStates = componentStates(patchRun.audit, rubric, patchComp);
      assert.equal(patchStates["clean.test"].state, "unknown", patchRun.log.join("\n"));
      assert.match(patchStates["clean.test"].reason, /undetermined:.*pins exact Ruby 3\.4\.2/i);
      assert.equal(componentLevel(rubric, statesOf(patchStates)).undetermined, true, patchRun.log.join("\n"));
      assert.equal(componentLevel(rubric, statesOf(patchStates)).level, 0, patchRun.log.join("\n"));

      const unpinnedRun = await runLiveReplay(
        healthyRubyFiles({
          ".ruby-version": null,
          ".github/workflows/ci.yml": [
            "name: CI",
            "on: [push]",
            "jobs:",
            "  test:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: bundle exec rake test",
          ].join("\n"),
        }),
        "unpinned-ruby",
      );
      const unpinnedComp = unpinnedRun.audit.profile!.components[0].id;
      const unpinnedStates = componentStates(unpinnedRun.audit, rubric, unpinnedComp);
      assert.equal(unpinnedStates["clean.test"].state, "unknown", unpinnedRun.log.join("\n"));
      assert.match(unpinnedStates["clean.test"].reason, /undetermined:.*no Ruby version pin exists/i);
      assert.equal(componentLevel(rubric, statesOf(unpinnedStates)).undetermined, true, unpinnedRun.log.join("\n"));
      assert.equal(componentLevel(rubric, statesOf(unpinnedStates)).level, 0, unpinnedRun.log.join("\n"));
    },
  );

  test(
    "CI job declaring services: postgres (while tests silently pass via fallback) seals undetermined rather than false Level 2",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const { audit, log } = await runLiveReplay(
        healthyRubyFiles({
          ".github/workflows/ci.yml": [
            "name: CI",
            "on: [push]",
            "jobs:",
            "  test:",
            "    runs-on: ubuntu-latest",
            "    services:",
            "      postgres:",
            "        image: postgres:16",
            "    steps:",
            "      - uses: ruby/setup-ruby@v1",
            "        with:",
            "          ruby-version: '3.4.12'",
            "      - run: bundle exec rake test",
          ].join("\n"),
        }),
        "ci-services",
      );
      const compId = audit.profile!.components[0].id;
      const states = componentStates(audit, rubric, compId);
      assert.equal(states["clean.test"].state, "unknown", log.join("\n"));
      assert.match(states["clean.test"].reason, /undetermined:.*declares services \(postgres\)/i);
      const level = componentLevel(rubric, statesOf(states));
      assert.equal(level.undetermined, true, log.join("\n"));
      assert.equal(level.level, 0, log.join("\n"));
    },
  );

  test(
    "CI job with dynamic env var or bare command rewritten to bundle exec seals undetermined rather than false Level 2",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const dynRun = await runLiveReplay(
        healthyRubyFiles({
          ".github/workflows/ci.yml": [
            "name: CI",
            "on: [push]",
            "jobs:",
            "  test:",
            "    runs-on: ubuntu-latest",
            "    env:",
            "      SECRET_KEY: ${{ secrets.SECRET_KEY }}",
            "    steps:",
            "      - uses: ruby/setup-ruby@v1",
            "        with:",
            "          ruby-version: '3.4.12'",
            "      - run: bundle exec rake test",
          ].join("\n"),
        }),
        "ci-dynamic-env",
      );
      const dynComp = dynRun.audit.profile!.components[0].id;
      const dynStates = componentStates(dynRun.audit, rubric, dynComp);
      assert.equal(dynStates["clean.test"].state, "unknown", dynRun.log.join("\n"));
      assert.match(dynStates["clean.test"].reason, /undetermined:.*dynamic environment variable `SECRET_KEY`/i);
      assert.equal(componentLevel(rubric, statesOf(dynStates)).undetermined, true, dynRun.log.join("\n"));
      assert.equal(componentLevel(rubric, statesOf(dynStates)).level, 0, dynRun.log.join("\n"));

      const bareRun = await runLiveReplay(
        healthyRubyFiles({
          ".github/workflows/ci.yml": [
            "name: CI",
            "on: [push]",
            "jobs:",
            "  test:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: ruby/setup-ruby@v1",
            "        with:",
            "          ruby-version: '3.4.12'",
            "      - run: rake test",
          ].join("\n"),
        }),
        "ci-bare-rake",
      );
      const bareComp = bareRun.audit.profile!.components[0].id;
      const bareStates = componentStates(bareRun.audit, rubric, bareComp);
      assert.equal(bareStates["clean.test"].state, "unknown", bareRun.log.join("\n"));
      assert.match(bareStates["clean.test"].reason, /undetermined:.*CI runs bare `rake test`/i);
      assert.equal(componentLevel(rubric, statesOf(bareStates)).undetermined, true, bareRun.log.join("\n"));
      assert.equal(componentLevel(rubric, statesOf(bareStates)).level, 0, bareRun.log.join("\n"));
    },
  );

  test(
    "positive control: provably CI-equivalent Ruby repo (exact Ruby pin, frozen lockfile with BUNDLED WITH + Linux PLATFORMS, isolated gems, exact CI command) seals Level 2",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const { audit, log } = await runLiveReplay(healthyRubyFiles(), "positive-equivalent");
      const compId = audit.profile!.components[0].id;
      const states = componentStates(audit, rubric, compId);
      assert.equal(states["clean.test"].state, "met", log.join("\n"));
      assert.equal(states.faults.state, "met", log.join("\n"));
      assert.equal(componentLevel(rubric, statesOf(states)).level, 2, log.join("\n"));
    },
  );
});
