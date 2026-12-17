import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { PROBE_SCHEMA, formatProbeReport, probeRepo } from "../skill/agent-readiness/scripts/lib/probe.ts";
import { materialize, readiness } from "../support/tools/fixture.ts";

function makeTempGitRepo(files: Record<string, string>, commits?: { message: string; files: Record<string, string> }[]): string {
  const root = mkdtempSync(join(tmpdir(), "probe-test-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Contributor A"], { cwd: root });
  execFileSync("git", ["config", "user.email", "a@example.com"], { cwd: root });
  const writeFiles = (map: Record<string, string>) => {
    for (const [rel, text] of Object.entries(map)) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text, "utf8");
    }
  };
  writeFiles(files);
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: root });
  for (const c of commits ?? []) {
    writeFiles(c.files);
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", c.message], { cwd: root });
  }
  return root;
}

describe("readiness probe", () => {
  test("classifies a small clean single-component repo as full_repo without writing .agent-readiness/", () => {
    const repo = materialize("healthy-node");
    try {
      const started = Date.now();
      const res = readiness(repo, ["probe", "--json"], { SA_READINESS_RUNTIME: "none" });
      const elapsed = Date.now() - started;
      assert.equal(res.code, 0, res.out);
      assert.ok(elapsed < 5000, `probe CLI took ${elapsed}ms`);
      assert.equal(existsSync(join(repo, ".agent-readiness")), false, "probe must never create .agent-readiness/");

      const report = JSON.parse(res.out);
      assert.equal(report.schema, PROBE_SCHEMA);
      assert.equal(report.recommendation, "full_repo");
      assert.ok(report.repo.trackedFiles > 0);
      assert.ok(report.durationMs < 2000, `probeRepo took ${report.durationMs}ms`);
      assert.equal(report.envSignals.machine.dockerAvailable, false);
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("never writes cli.log even when .agent-readiness/ already exists", () => {
    const repo = materialize("healthy-node");
    try {
      mkdirSync(join(repo, ".agent-readiness"), { recursive: true });
      const res = readiness(repo, ["probe"], { SA_READINESS_RUNTIME: "none" });
      assert.equal(res.code, 0, res.out);
      assert.match(res.out, /^Probe: /);
      assert.match(res.out, /Recommendation: full_repo/);
      assert.equal(existsSync(join(repo, ".agent-readiness", "cli.log")), false, "probe must never write cli.log");
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("recommends --scope with ranked scopeCandidates on a multi-manifest monorepo", () => {
    const files: Record<string, string> = {
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - 'services/*'\n  - 'packages/*'\n",
      "package.json": JSON.stringify({ name: "acme-mono", private: true }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
    };
    for (let i = 1; i <= 12; i++) {
      const dir = i <= 4 ? `apps/app-${i}` : i <= 8 ? `services/svc-${i}` : `packages/pkg-${i}`;
      files[`${dir}/package.json`] = JSON.stringify({ name: `p-${i}` });
      files[`${dir}/index.ts`] = `export const v = ${i};\n`;
    }
    // Also place a fixture manifest under fixtures/ that SKIP_SEGMENT must ignore.
    files["fixtures/sample/package.json"] = JSON.stringify({ name: "ignored-fixture" });

    const repo = makeTempGitRepo(files, [
      { message: "cursor/web-1: update app-1", files: { "apps/app-1/index.ts": "export const v = 10;\n", "apps/app-1/extra.ts": "export const x = 1;\n" } },
      { message: "feat: more app-1 work", files: { "apps/app-1/index.ts": "export const v = 11;\n" } },
      { message: "feat: svc-5 work", files: { "services/svc-5/index.ts": "export const v = 50;\n" } },
    ]);
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.schema, PROBE_SCHEMA);
      assert.equal(report.recommendation, "recommend_scope");
      assert.ok(report.reasons.some((r) => /manifests found/.test(r)), report.reasons.join("; "));
      assert.ok(report.scopeCandidates.length >= 2);
      assert.equal(report.scopeCandidates[0].path, "apps/app-1");
      assert.ok(report.scopeCandidates[0].changeShare > report.scopeCandidates[1].changeShare);
      assert.ok(!report.scopeCandidates.some((c) => c.path.startsWith("fixtures")), "SKIP_SEGMENT folders must be excluded");
      assert.match(report.envSignals.agentPrHistory ?? "", /agent branch merge/);
      assert.ok(report.durationMs < 2000, `probeRepo took ${report.durationMs}ms`);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("classifies a single-component native-dep and private-registry repo as env_setup_likely, never recommend_scope", () => {
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "single-app", scripts: { test: "node --test" } }),
      "Dockerfile": "FROM node:22-bookworm\nRUN apt-get update && apt-get install -y libpq-dev ffmpeg\n",
      ".npmrc": "@acme:registry=https://npm.internal.example.com/\n//npm.internal.example.com/:_authToken=${NPM_TOKEN}\n",
      "src/index.js": "export const ok = true;\n",
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "env_setup_likely");
      assert.equal(report.envSignals.hasEnvironmentJson, false);
      assert.equal(report.envSignals.hasDockerfile, true);
      assert.ok(report.envSignals.nativeDepHints.some((h) => h.includes("Dockerfile")));
      assert.deepEqual(report.envSignals.privateRegistryHints, [".npmrc"]);
      const text = formatProbeReport(report);
      assert.match(text, /Recommendation: env_setup_likely/);
      assert.doesNotMatch(text, /[—–]|->|→/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("classifies a root Bazel or unsupported-stack majority repo as unsupported_majority", () => {
    const repo = makeTempGitRepo({
      "MODULE.bazel": 'module(name = "acme")\n',
      "BUILD.bazel": "# root\n",
      "ios/Package.swift": "// swift-tools-version: 5.9\n",
      "infra/main.tf": 'terraform { required_version = ">= 1.6" }\n',
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "unsupported_majority");
      assert.equal(report.envSignals.bazel, true);
      assert.ok(report.envSignals.unsupportedStacks.includes("bazel"));
      assert.ok(report.envSignals.unsupportedStacks.some((s) => s.startsWith("swift")));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("recommends --scope when a multi-component repo has >= 25% unsupported sibling stacks", () => {
    const repo = makeTempGitRepo({
      "apps/web/package.json": JSON.stringify({ name: "web" }),
      "apps/api/pyproject.toml": '[project]\nname = "api"\n',
      "apps/ios/Package.swift": "// swift-tools-version: 5.9\n",
      "apps/infra/main.tf": 'resource "null_resource" "x" {}\n',
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "recommend_scope");
      assert.ok(report.reasons.some((r) => /unsupported sibling stacks/.test(r)));
      assert.equal(report.scopeCandidates[0].supported, true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
