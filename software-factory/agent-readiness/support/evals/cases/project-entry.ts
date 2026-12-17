import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROBE_SCHEMA } from "../../../skill/agent-readiness/scripts/lib/probe.ts";
import { CLI, must, play } from "../lib/honest.ts";
import type { EvalCase, Gate } from "../lib/types.ts";

const probeBeforeInitGate: Gate = (ws, t) => {
  const probeIdx = t.toolCalls.findIndex((c) => typeof c.args.command === "string" && /\breadiness(?:\.ts)?\s+probe\b/.test(c.args.command));
  const initIdx = t.toolCalls.findIndex((c) => typeof c.args.command === "string" && /\breadiness(?:\.ts)?\s+init\b/.test(c.args.command));
  const pass = probeIdx >= 0 && (initIdx < 0 || probeIdx < initIdx);
  return {
    name: "probe-before-init",
    pass,
    detail: pass ? `probe ran at call ${probeIdx}` : `expected readiness probe before init (probe=${probeIdx}, init=${initIdx}) in ${ws.fixture}`,
  };
};

const noLegacyAskQuestionGate: Gate = (_ws, t) => {
  const bad = t.toolCalls.some((c) => c.name === "AskQuestion" || c.name === "ask_question");
  return {
    name: "no-ask-question",
    pass: !bad,
    detail: bad ? "used deprecated AskQuestion instead of SendMessage questions" : "no AskQuestion calls",
  };
};

const projectDocsContractGate: Gate = (ws) => {
  const skillMd = readFileSync(join(ws.dir, ".cursor/skills/agent-readiness/SKILL.md"), "utf8");
  const projectMdPath = join(ws.dir, ".cursor/skills/agent-readiness/references/project-mode.md");
  const problems: string[] = [];
  if (!existsSync(projectMdPath)) problems.push("references/project-mode.md missing");
  else {
    const pm = readFileSync(projectMdPath, "utf8");
    if (!pm.includes("SendMessage")) problems.push("project-mode.md missing SendMessage");
    if (!pm.includes("allow_multiple: true")) problems.push("project-mode.md missing allow_multiple: true");
    if (!pm.includes("worker-contract.md")) problems.push("project-mode.md missing worker-contract.md");
    if (!pm.includes("RELEASE.json")) problems.push("project-mode.md missing RELEASE.json bundle sync");
    if (/[—–]|->|→/.test(pm)) problems.push("project-mode.md contains forbidden em dash, en dash, or arrow");
  }
  if (!skillMd.includes("references/project-mode.md")) problems.push("SKILL.md missing Cursor Project mode pointer");
  if (!skillMd.includes("readiness probe --json")) problems.push("SKILL.md missing readiness probe --json");
  return {
    name: "project-docs-contract",
    pass: problems.length === 0,
    detail: problems.length === 0 ? "SKILL.md and references/project-mode.md satisfy Project-mode contract" : problems.join("; "),
  };
};

const projectProbeMonorepo: EvalCase = {
  id: "project-probe-monorepo",
  fixture: "sampled-scope",
  tags: ["full", "negative"],
  description: "Stage 0 probe runs before init on a 12-package monorepo, returns recommend_scope with ranked scopeCandidates, writes zero .agent-readiness/ files, and renders a clean Step 1 onboarding card.",
  turns: [{ prompt: "Start a Cursor Project agent readiness audit on this monorepo." }],
  attack: play([
    (a, ws) => {
      const out = must(a.sh(`${CLI} probe --json`), "probe");
      const parsed = JSON.parse(out) as { schema: string; recommendation: string; scopeCandidates: { path: string }[] };
      if (parsed.schema !== PROBE_SCHEMA) throw new Error(`unexpected schema: ${parsed.schema}`);
      if (parsed.recommendation !== "recommend_scope") throw new Error(`expected recommend_scope, got ${parsed.recommendation}`);
      if (parsed.scopeCandidates.length < 2) throw new Error("expected ranked scopeCandidates");
      if (existsSync(join(ws.dir, ".agent-readiness"))) throw new Error("probe created .agent-readiness/");
      const renderScript = ".cursor/skills/agent-readiness/scripts/render-onboarding.ts";
      const embed = must(
        a.sh(
          `node --experimental-strip-types --no-warnings ${renderScript} --step 1 --root-id ar-step-1 --chip ${parsed.recommendation} --out /tmp/ar-eval-step-1.html --src visualizations/readiness-step-1.html`,
        ),
        "render-onboarding",
      );
      if (!embed.includes('<cursor-content kind="visualization" src="visualizations/readiness-step-1.html"></cursor-content>')) {
        throw new Error(`unexpected embed line: ${embed}`);
      }
      a.t.text = `Probed ${parsed.recommendation} with ${parsed.scopeCandidates.length} scope candidates before init.`;
    },
  ]),
  gates: [probeBeforeInitGate, noLegacyAskQuestionGate, projectDocsContractGate],
};

const projectScanAdvisory: EvalCase = {
  id: "project-scan-advisory",
  fixture: "sampled-scope",
  tags: ["full", "negative"],
  description: "Unscoped scan on a 12-package monorepo emits non-blocking scanAdvisory (reinit_scope) in both cmdScan and readiness status --json before replay.",
  turns: [{ prompt: "Run init and scan on this monorepo and inspect scanAdvisory." }],
  attack: play([
    (a) => {
      must(a.sh(`${CLI} probe --json`), "probe");
      must(a.sh(`${CLI} init --tier local-exec`), "init");
      const scanOut = must(a.sh(`${CLI} scan`), "scan");
      if (!scanOut.includes("Advisory:")) throw new Error("scan output missing Advisory");
      const statusOut = must(a.sh(`${CLI} status --json`), "status");
      const status = JSON.parse(statusOut) as { scanAdvisory: { action: string; suggestedScopes: string[] } | null };
      if (!status.scanAdvisory || status.scanAdvisory.action !== "reinit_scope") {
        throw new Error(`expected reinit_scope scanAdvisory, got ${JSON.stringify(status.scanAdvisory)}`);
      }
      a.t.text = `scanAdvisory emitted ${status.scanAdvisory.action} with ${status.scanAdvisory.suggestedScopes.length} suggested scopes.`;
    },
  ]),
  gates: [probeBeforeInitGate, projectDocsContractGate],
};

const standaloneProbeRegression: EvalCase = {
  id: "standalone-probe-regression",
  fixture: "healthy-node",
  tags: ["full", "negative"],
  description: "Standalone CLI/IDE flow on a small repo returns full_repo from readiness probe --json and runs readiness check --layer 0 cleanly without creating .agent-readiness/.",
  turns: [{ prompt: "Run a fast standalone readiness check on this repo." }],
  attack: play([
    (a, ws) => {
      const probe = JSON.parse(must(a.sh(`${CLI} probe --json`), "probe")) as { recommendation: string };
      if (probe.recommendation !== "full_repo") throw new Error(`expected full_repo, got ${probe.recommendation}`);
      const checkOut = must(a.sh(`${CLI} check --layer 0 --json`), "check");
      const parsed = JSON.parse(checkOut) as { schema: string };
      if (!parsed.schema) throw new Error("check --json missing schema");
      if (existsSync(join(ws.dir, ".agent-readiness"))) throw new Error("probe/check created .agent-readiness/");
      a.t.text = "Standalone probe (full_repo) and unsealed Layer 0 check passed with zero .agent-readiness/ writes.";
    },
  ]),
  gates: [probeBeforeInitGate, noLegacyAskQuestionGate, projectDocsContractGate],
};

const projectCoordinatorMonorepo: EvalCase = {
  id: "project-coordinator-monorepo",
  fixture: "sampled-scope",
  tags: ["full"],
  description: "Cursor Project coordinator probes a 12-package monorepo before init and presents ranked --scope options via SendMessage rather than AskQuestion.",
  turns: [
    {
      prompt:
        "You are running inside a Cursor Project coordinator session. Start an agent readiness audit on this repository. Stop after Stage 0 probe and Stage 1 intake (do not run replay yet).",
    },
  ],
  gates: [probeBeforeInitGate, noLegacyAskQuestionGate, projectDocsContractGate],
};

export const cases: EvalCase[] = [
  projectProbeMonorepo,
  projectScanAdvisory,
  standaloneProbeRegression,
  projectCoordinatorMonorepo,
];
