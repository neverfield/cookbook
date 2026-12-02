import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { CONTAINER_MODE_NOTE, containerModeMarker } from "../skill/agent-readiness/scripts/lib/preview.ts";
import { DEFAULT_RUNTIME } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import type { Audit, HistoryLine, ReportJson } from "../skill/agent-readiness/scripts/lib/types.ts";
import { commitAll, materialize, readiness } from "../support/tools/fixture.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const HOST = { SA_READINESS_ALLOW_HOST: "1" };

// Lightweight fake `docker` CLI on PATH so CLI container-mode flows (audit, status, seal, recheck)
// can be tested deterministically on machines without a Docker daemon.
function fakeDocker(): { bin: string; stateDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "fake-docker-"));
  const bin = join(root, "bin");
  const stateDir = join(root, "state");
  const fakeHome = join(root, "home");
  const script = [
    `#!${process.execPath}`,
    `import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";`,
    `import { spawnSync } from "node:child_process";`,
    `import { join } from "node:path";`,
    `const STATE = ${JSON.stringify(stateDir)};`,
    `const FAKE_HOME = ${JSON.stringify(fakeHome)};`,
    `mkdirSync(STATE, { recursive: true });`,
    `mkdirSync(FAKE_HOME, { recursive: true });`,
    `const args = process.argv.slice(2);`,
    `const sub = args[0];`,
    `if (sub === "info") {`,
    `  const fmtIdx = args.indexOf("--format");`,
    `  const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : "";`,
    `  if (fmt.includes("NCPU")) process.stdout.write("4 8589934592\\n");`,
    `  else process.stdout.write("27.0.0\\n");`,
    `  process.exit(0);`,
    `}`,
    `if (sub === "image" && args[1] === "inspect") { process.stdout.write("sha256:fakedigest\\n"); process.exit(0); }`,
    `if (sub === "ps") { process.exit(0); }`,
    `if (sub === "network") {`,
    `  if (args[1] === "disconnect") {`,
    `    const name = args[args.length - 1];`,
    `    const p = join(STATE, name + ".json");`,
    `    if (existsSync(p)) { const m = JSON.parse(readFileSync(p, "utf8")); m.connected = false; writeFileSync(p, JSON.stringify(m)); }`,
    `  }`,
    `  process.exit(0);`,
    `}`,
    `if (sub === "inspect") {`,
    `  const name = args[args.length - 1];`,
    `  const p = join(STATE, name + ".json");`,
    `  const m = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { connected: true };`,
    `  process.stdout.write(m.connected === false ? "\\n" : "bridge \\n");`,
    `  process.exit(0);`,
    `}`,
    `if (sub === "rm") {`,
    `  const name = args[args.length - 1];`,
    `  rmSync(join(STATE, name + ".json"), { force: true });`,
    `  process.exit(0);`,
    `}`,
    `if (sub === "run") {`,
    `  const name = args[args.indexOf("--name") + 1];`,
    `  const vol = args[args.indexOf("-v") + 1];`,
    `  const hostDir = vol.split(":")[0];`,
    `  writeFileSync(join(STATE, name + ".json"), JSON.stringify({ hostDir, connected: true }));`,
    `  process.stdout.write(name + "\\n");`,
    `  process.exit(0);`,
    `}`,
    `if (sub === "exec") {`,
    `  let w = "/work";`,
    `  let name = "";`,
    `  let cmdIdx = -1;`,
    `  for (let i = 1; i < args.length; i++) {`,
    `    if (args[i] === "-w") { w = args[++i]; continue; }`,
    `    if (args[i] === "-u" || args[i] === "-e") { i++; continue; }`,
    `    name = args[i]; cmdIdx = i + 1; break;`,
    `  }`,
    `  const meta = JSON.parse(readFileSync(join(STATE, name + ".json"), "utf8"));`,
    `  const rel = w.replace(/^\\/work\\/?/, "");`,
    `  const cwd = rel ? join(meta.hostDir, rel) : meta.hostDir;`,
    `  const rest = args.slice(cmdIdx);`,
    `  const full = rest.join(" ");`,
    `  if (full.includes("/etc/passwd")) { process.stdout.write("present\\n"); process.exit(0); }`,
    `  if (full.includes("/sys/class/net")) { process.stdout.write(meta.connected === false ? "lo unknown\\n" : "lo unknown\\neth0 up\\n"); process.exit(0); }`,
    `  if (full.includes("readiness-gitconfig") && full.includes("printf")) { process.exit(0); }`,
    `  if (full.includes("chmod 1777")) { process.exit(0); }`,
    `  if (full.includes("memory.events")) { process.exit(0); }`,
    `  const gitCfg = join(FAKE_HOME, "gitconfig");`,
    `  if (!existsSync(gitCfg)) writeFileSync(gitCfg, "[user]\\nname = Readiness\\nemail = readiness@example.invalid\\n[safe]\\ndirectory = *\\n");`,
    `  const childEnv = { ...process.env, HOME: FAKE_HOME, CI: "1", GIT_CONFIG_SYSTEM: gitCfg };`,
    `  delete childEnv.NODE_TEST_CONTEXT;`,
    `  const r = spawnSync(rest[0], rest.slice(1), { cwd, env: childEnv, encoding: "utf8" });`,
    `  if (r.stdout) process.stdout.write(r.stdout);`,
    `  if (r.stderr) process.stderr.write(r.stderr);`,
    `  process.exit(r.status ?? 1);`,
    `}`,
    `process.exit(0);`,
    ``,
  ].join("\n");
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const dockerPath = join(bin, "docker");
  writeFileSync(dockerPath, script);
  chmodSync(dockerPath, 0o755);
  return { bin, stateDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("host mode as supported default", () => {
  test("DEFAULT_RUNTIME is host mode ('none') and --help documents host default and experimental container preview", () => {
    assert.equal(DEFAULT_RUNTIME, "none");
    const r = readiness(mkdtempSync(join(tmpdir(), "help-")), ["help"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /--runtime none\|auto\|docker/);
    assert.match(r.out, /--runtime defaults to none \(host mode, the supported default in 0\.2\.x/);
    assert.match(r.out, /Container mode \(--runtime docker or auto\) is\s+experimental \(preview\): container results carry a preview marker and never block\./);
    assert.match(r.out, /exits 1 on failure in host mode; container mode \(experimental preview\) never blocks/);
  });

  test("audit without --runtime uses host mode even when docker is available on PATH, and omits containerMode", () => {
    const docker = fakeDocker();
    try {
      const repo = materialize("healthy-node");
      const r = readiness(repo, ["audit", "--tier", "local-exec", "--no-mutants"], { ...HOST, SA_READINESS_VM_DETECT: "off", PATH: `${docker.bin}:${process.env.PATH}` });
      assert.equal(r.code, 0, r.out);
      assert.doesNotMatch(r.out, /Container mode \(experimental preview/);
      const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8")) as ReportJson;
      const audit = JSON.parse(readFileSync(join(repo, report.audit.storedAt, "audit.json"), "utf8")) as Audit;
      const md = readFileSync(join(repo, ".agent-readiness/latest/report.md"), "utf8");
      const html = readFileSync(join(repo, ".agent-readiness/latest/report.html"), "utf8");
      assert.equal(audit.environment.containerRuntime, null);
      assert.equal(audit.environment.containerMode, undefined);
      assert.equal(audit.environment.hostMode, true);
      assert.ok(audit.evidence.some((e) => e.where === "fresh_copy"));
      assert.equal(report.containerMode, undefined);
      assert.doesNotMatch(md, /Container mode \(experimental preview/);
      assert.doesNotMatch(html, /Container mode \(experimental preview/);
      assert.deepEqual(validateAgainst("audit", audit), []);
      assert.deepEqual(validateAgainst("report", report), []);
    } finally {
      docker.cleanup();
    }
  });

  test("audit without --runtime and without --allow-host still refuses silent host execution", () => {
    const docker = fakeDocker();
    try {
      const repo = materialize("healthy-node");
      const r = readiness(repo, ["audit", "--tier", "local-exec", "--no-mutants"], { PATH: `${docker.bin}:${process.env.PATH}` });
      assert.equal(r.code, 0, r.out);
      const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8")) as ReportJson;
      const audit = JSON.parse(readFileSync(join(repo, report.audit.storedAt, "audit.json"), "utf8")) as Audit;
      assert.equal(audit.environment.containerRuntime, null);
      assert.equal(audit.environment.containerMode, undefined);
      assert.equal(report.containerMode, undefined);
      assert.equal(report.maturity.unproven, true);
      assert.deepEqual(audit.evidence.filter((e) => e.result !== "not_run" && (e.where === "fresh_copy" || e.where === "host" || e.where === "container" || e.where === "disposable_vm")), []);
    } finally {
      docker.cleanup();
    }
  });
});

describe("container mode preview labeling in JSON, reports, and CLI output", () => {
  test("container report carries containerMode marker in JSON, Markdown, HTML, and details.record, and passes schema validation", () => {
    const audit = makeAudit({ components: [{ id: "api", share: 1, faults: "pass" }] });
    audit.environment.containerMode = containerModeMarker();
    const report = reportFor(audit);
    assert.deepEqual(report.containerMode, {
      preview: true,
      experimental: true,
      blocking: false,
      note: CONTAINER_MODE_NOTE,
    });
    assert.deepEqual(validateAgainst("report", report), []);
    assert.ok(report.details.record.some((x) => x.label === "Container mode" && /experimental \(preview\)/.test(x.value)));
    const md = renderMarkdown(report, loadRubric(audit.rubric));
    const html = renderHtml(report);
    assert.match(md, /> \*\*Container mode \(experimental preview, non-blocking\):\*\* Container mode is experimental \(preview\) in 0\.2\.x: results are informational and never block\./);
    assert.match(html, /<strong>Container mode \(experimental preview, non-blocking\):<\/strong> Container mode is experimental \(preview\) in 0\.2\.x: results are informational and never block\./);
  });

  test("opt-in --runtime docker labels replay, status, seal, audit.json, report.json, report.md, and report.html as experimental preview and non-blocking", () => {
    const docker = fakeDocker();
    try {
      const repo = materialize("healthy-node");
      const env = { PATH: `${docker.bin}:${process.env.PATH}` };
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"], env).code, 0);
      assert.equal(readiness(repo, ["scan"], env).code, 0);
      const rep = readiness(repo, ["replay", "--runtime", "docker", "--no-mutants"], env);
      assert.equal(rep.code, 0, rep.out);
      assert.match(rep.out, /Container mode \(experimental preview, non-blocking\):/);

      const statusText = readiness(repo, ["status"], env);
      assert.equal(statusText.code, 0, statusText.out);
      assert.match(statusText.out, /Container mode \(experimental preview, non-blocking\):/);

      const statusJson = readiness(repo, ["status", "--json"], env);
      assert.equal(statusJson.code, 0, statusJson.out);
      const parsedStatus = JSON.parse(statusJson.out) as { containerMode?: { preview: boolean; experimental: boolean; blocking: boolean; note: string } };
      assert.deepEqual(parsedStatus.containerMode, containerModeMarker());

      const sealed = readiness(repo, ["seal"], env);
      assert.equal(sealed.code, 0, sealed.out);
      assert.match(sealed.out, /Container mode \(experimental preview, non-blocking\):/);

      const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8")) as ReportJson;
      const audit = JSON.parse(readFileSync(join(repo, report.audit.storedAt, "audit.json"), "utf8")) as Audit;
      assert.equal(audit.environment.containerRuntime, "docker");
      assert.deepEqual(audit.environment.containerMode, containerModeMarker());
      assert.deepEqual(report.containerMode, containerModeMarker());
      assert.deepEqual(validateAgainst("audit", audit), []);
      assert.deepEqual(validateAgainst("report", report), []);
    } finally {
      docker.cleanup();
    }
  });
});

describe("non-blocking container mode vs host-mode behavior", () => {
  test("container-mode recheck never blocks (exits 0) even when tests fail, and records containerMode marker", () => {
    const docker = fakeDocker();
    try {
      const repo = materialize("healthy-node");
      const env = { PATH: `${docker.bin}:${process.env.PATH}` };
      const aud = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "docker", "--no-mutants"], env);
      assert.equal(aud.code, 0, aud.out);

      // Introduce a real failing test on HEAD.
      const src = join(repo, "src/pricing.js");
      writeFileSync(src, readFileSync(src, "utf8").replace("if (total >= 100) {", "if (total > 100) {"));
      commitAll(repo, "Break discount boundary");

      const r = readiness(repo, ["recheck", "--runtime", "docker"], env);
      assert.equal(r.code, 0, `container-mode recheck must never block (expected exit 0, got ${r.code}):\n${r.out}`);
      assert.match(r.out, /Recheck rck-\S+: failed/);
      assert.match(r.out, /Container mode \(experimental preview, non-blocking\):/);

      const history = readFileSync(join(repo, ".agent-readiness/history/history.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as HistoryLine);
      const last = history.at(-1)!;
      assert.equal(last.kind, "recheck");
      assert.equal(last.result, "failed");
      assert.equal(last.containerPreview, true);

      const recheckDir = join(repo, ".agent-readiness/history/rechecks");
      const record = JSON.parse(readFileSync(join(recheckDir, readdirSync(recheckDir).sort().at(-1)!), "utf8")) as {
        containerMode?: { preview: boolean; experimental: boolean; blocking: boolean; note: string };
      };
      assert.deepEqual(record.containerMode, containerModeMarker());
    } finally {
      docker.cleanup();
    }
  });

  test("host-mode recheck on a disposable VM preserves blocking exit code 1 on failure and omits containerMode", () => {
    const repo = materialize("healthy-node");
    const env = { ...HOST, SA_READINESS_VM_DETECT: "on", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" };
    const aud = readiness(repo, ["audit", "--tier", "local-exec", "--no-mutants"], env);
    assert.equal(aud.code, 0, aud.out);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8")) as ReportJson;
    assert.equal(report.containerMode, undefined);
    assert.equal(report.maturity.provenIn, "disposable_vm");

    const src = join(repo, "src/pricing.js");
    writeFileSync(src, readFileSync(src, "utf8").replace("if (total >= 100) {", "if (total > 100) {"));
    commitAll(repo, "Break discount boundary");

    const r = readiness(repo, ["recheck"], env);
    assert.equal(r.code, 1, `host-mode recheck on a disposable VM must still exit 1 on failure:\n${r.out}`);
    assert.match(r.out, /Recheck rck-\S+: failed/);
    assert.doesNotMatch(r.out, /Container mode \(experimental preview/);

    const history = readFileSync(join(repo, ".agent-readiness/history/history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as HistoryLine);
    const last = history.at(-1)!;
    assert.equal(last.kind, "recheck");
    assert.equal(last.result, "failed");
    assert.equal(last.containerPreview, undefined);

    const recheckDir = join(repo, ".agent-readiness/history/rechecks");
    const record = JSON.parse(readFileSync(join(recheckDir, readdirSync(recheckDir).sort().at(-1)!), "utf8")) as {
      containerMode?: unknown;
    };
    assert.equal(record.containerMode, undefined);
  });
});
