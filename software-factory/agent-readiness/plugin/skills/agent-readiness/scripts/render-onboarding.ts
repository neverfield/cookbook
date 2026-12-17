import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type StepState = "done" | "now" | "upcoming" | "skipped";
export type StepOwner = "You" | "Agent";

export interface OnboardingStep {
  number: number;
  title: string;
  owner: StepOwner;
  state: StepState;
  detail: string;
}

export interface OnboardingRenderOptions {
  step?: number;
  rootId?: string;
  title?: string;
  promise?: string;
  footer?: string;
  chips?: string[];
  steps?: OnboardingStep[];
  stateOverrides?: Partial<Record<number, StepState>>;
  detailOverrides?: Partial<Record<number, string>>;
}

export const DEFAULT_TITLE = "Agent readiness audit";
export const DEFAULT_PROMISE = "Nothing in your repository changes during an audit; fixes only happen if you approve them.";
export const DEFAULT_FOOTER = "Then: You decide whether to stop at the baseline report or approve a fix PR.";

const DEFAULT_STEPS: readonly Omit<OnboardingStep, "state">[] = [
  { number: 1, title: "Confirm scope and goal", owner: "You", detail: "Pick full repo or active folders, plus baseline or fix goal" },
  { number: 2, title: "Run clean audit", owner: "Agent", detail: "Read-only probe, scan, clean replay, and sealed score" },
  { number: 3, title: "Review grade and blockers", owner: "You", detail: "See your level, top three blockers, and verified evidence" },
  { number: 4, title: "Choose next step", owner: "You", detail: "Stop at baseline, open setup PR, or start remediation" },
];

const STATE_LABELS: Record<StepState, string> = {
  done: "Done",
  now: "Now",
  upcoming: "Upcoming",
  skipped: "Skipped",
};

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeId(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "ar-onboarding-card";
}

export function buildSteps(opts: OnboardingRenderOptions): OnboardingStep[] {
  if (opts.steps && opts.steps.length > 0) {
    return opts.steps.map((s) => ({
      ...s,
      state: opts.stateOverrides?.[s.number] ?? s.state,
      detail: opts.detailOverrides?.[s.number] ?? s.detail,
    }));
  }
  const activeStep = opts.step ?? 1;
  return DEFAULT_STEPS.map((s) => {
    const inferred: StepState = s.number < activeStep ? "done" : s.number === activeStep ? "now" : "upcoming";
    return {
      ...s,
      state: opts.stateOverrides?.[s.number] ?? inferred,
      detail: opts.detailOverrides?.[s.number] ?? s.detail,
    };
  });
}

function badgeSymbol(state: StepState, num: number): string {
  if (state === "done") return "OK";
  if (state === "skipped") return "SKIP";
  return String(num);
}

export function renderOnboardingHtml(opts: OnboardingRenderOptions = {}): string {
  const steps = buildSteps(opts);
  const activeStep = opts.step ?? steps.find((s) => s.state === "now")?.number ?? 1;
  const rootId = sanitizeId(opts.rootId ?? `ar-onboarding-step-${activeStep}`);
  const title = opts.title?.trim() || DEFAULT_TITLE;
  const promise = opts.promise?.trim() || DEFAULT_PROMISE;
  const footer = opts.footer?.trim() || DEFAULT_FOOTER;
  const chips = (opts.chips ?? []).map((c) => c.trim()).filter(Boolean);

  const chipRow =
    chips.length > 0
      ? `<div class="ar-chips" aria-label="Found in this repository"><span class="ar-chips-label">Found in this repo:</span>${chips
          .map((c) => `<span class="ar-chip">${escapeHtml(c)}</span>`)
          .join("")}</div>`
      : "";

  const stepItems = steps
    .map((s) => {
      const stateClass = `ar-state-${s.state}`;
      const ownerClass = s.owner === "You" ? "ar-owner-you" : "ar-owner-agent";
      const statusLabel = STATE_LABELS[s.state];
      return [
        `<li class="ar-step ${stateClass}" data-state="${s.state}">`,
        `  <div class="ar-step-head">`,
        `    <span class="ar-num" aria-hidden="true">${escapeHtml(badgeSymbol(s.state, s.number))}</span>`,
        `    <span class="ar-step-title">${escapeHtml(s.title)}</span>`,
        `    <span class="ar-who ${ownerClass}">${escapeHtml(s.owner)}</span>`,
        `  </div>`,
        `  <div class="ar-step-meta">`,
        `    <span class="ar-pill">${escapeHtml(statusLabel)}</span>`,
        `    <p class="ar-detail">${escapeHtml(s.detail)}</p>`,
        `  </div>`,
        `</li>`,
      ].join("\n");
    })
    .join("\n");

  const r = `#${rootId}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root {
    color-scheme: light dark;
  }
  body {
    margin: 0;
    padding: 0;
    background: transparent;
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    color: var(--foreground, light-dark(#14171a, #f1f5f9));
  }
  ${r} {
    container-type: inline-size;
    box-sizing: border-box;
    width: 100%;
    border: 1px solid var(--border, light-dark(#d8dee6, #2d3643));
    border-radius: 12px;
    background: var(--card, light-dark(#ffffff, #141922));
    padding: 14px 16px;
    color: var(--foreground, light-dark(#14171a, #f1f5f9));
  }
  ${r} *, ${r} *::before, ${r} *::after {
    box-sizing: border-box;
  }
  ${r} .ar-header {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 10px;
  }
  ${r} .ar-title {
    margin: 0;
    font-size: 14px;
    font-weight: 650;
    letter-spacing: -0.01em;
    color: var(--foreground, light-dark(#14171a, #f1f5f9));
  }
  ${r} .ar-promise {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.4;
    font-weight: 500;
    color: var(--foreground, light-dark(#14171a, #f1f5f9));
  }
  ${r} .ar-chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-bottom: 12px;
  }
  ${r} .ar-chips-label {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted-foreground, light-dark(#52606d, #9aa5b1));
  }
  ${r} .ar-chip {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11.5px;
    line-height: 1.35;
    border: 1px solid var(--border, light-dark(#d8dee6, #303a48));
    background: var(--muted, light-dark(#f4f6f8, #1c2330));
    color: var(--foreground, light-dark(#1f2933, #e2e8f0));
  }
  ${r} .ar-steps {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(${steps.length}, minmax(0, 1fr));
    gap: 8px;
  }
  ${r} .ar-step {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border-radius: 9px;
    border: 1px solid var(--border, light-dark(#d8dee6, #2d3643));
    background: var(--background, light-dark(#fafbfc, #0f141c));
    min-width: 0;
  }
  ${r} .ar-step-head {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 6px;
  }
  ${r} .ar-num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 22px;
    height: 22px;
    padding: 0 5px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 700;
    background: var(--muted, light-dark(#e6ecf2, #232c3b));
    color: var(--foreground, light-dark(#1f2933, #e2e8f0));
  }
  ${r} .ar-step-title {
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.25;
    color: var(--foreground, light-dark(#14171a, #f1f5f9));
    overflow-wrap: break-word;
  }
  ${r} .ar-who {
    font-size: 10.5px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 5px;
    white-space: nowrap;
  }
  ${r} .ar-owner-you {
    background: light-dark(#e6f0ff, #1b3152);
    color: light-dark(#144ea8, #93c5fd);
  }
  ${r} .ar-owner-agent {
    background: light-dark(#ece9fe, #2c234d);
    color: light-dark(#5b21b6, #c4b5fd);
  }
  ${r} .ar-step-meta {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  ${r} .ar-pill {
    display: inline-flex;
    align-self: flex-start;
    font-size: 10.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    padding: 1px 6px;
    border-radius: 4px;
  }
  ${r} .ar-detail {
    margin: 0;
    font-size: 11.5px;
    line-height: 1.35;
    color: var(--muted-foreground, light-dark(#52606d, #9aa5b1));
  }
  ${r} .ar-state-now {
    border-color: var(--primary, light-dark(#2563eb, #60a5fa));
    background: light-dark(#f0f6ff, #132036);
    box-shadow: inset 0 0 0 1px var(--primary, light-dark(#2563eb, #60a5fa));
  }
  ${r} .ar-state-now .ar-num {
    background: var(--primary, light-dark(#2563eb, #3b82f6));
    color: #ffffff;
  }
  ${r} .ar-state-now .ar-pill {
    background: var(--primary, light-dark(#2563eb, #3b82f6));
    color: #ffffff;
  }
  ${r} .ar-state-now .ar-detail {
    color: var(--foreground, light-dark(#1f2933, #e2e8f0));
  }
  ${r} .ar-state-done {
    border-color: light-dark(#86efac, #1f5135);
    background: light-dark(#f0fdf4, #102418);
  }
  ${r} .ar-state-done .ar-num {
    background: light-dark(#15803d, #22c55e);
    color: light-dark(#ffffff, #052e16);
  }
  ${r} .ar-state-done .ar-pill {
    background: light-dark(#dcfce7, #163d26);
    color: light-dark(#166534, #86efac);
  }
  ${r} .ar-state-skipped {
    border-style: dashed;
    opacity: 0.78;
    background: var(--muted, light-dark(#f8fafc, #151a23));
  }
  ${r} .ar-state-skipped .ar-step-title {
    text-decoration: line-through;
    color: var(--muted-foreground, light-dark(#64748b, #94a3b8));
  }
  ${r} .ar-state-skipped .ar-pill {
    background: light-dark(#e2e8f0, #253041);
    color: light-dark(#475569, #cbd5e1);
  }
  ${r} .ar-state-upcoming {
    opacity: 0.88;
  }
  ${r} .ar-state-upcoming .ar-pill {
    background: var(--muted, light-dark(#eef2f6, #202835));
    color: var(--muted-foreground, light-dark(#52606d, #9aa5b1));
  }
  ${r} .ar-footer {
    margin-top: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px dashed var(--border, light-dark(#cbd5e1, #3b4656));
    font-size: 12px;
    line-height: 1.35;
    color: var(--muted-foreground, light-dark(#334155, #cbd5e1));
    background: var(--muted, light-dark(#f8fafc, #161d28));
  }
  @container (max-width: 560px) {
    ${r} {
      padding: 12px;
    }
    ${r} .ar-steps {
      grid-template-columns: 1fr;
      gap: 6px;
    }
    ${r} .ar-step {
      padding: 8px 10px;
      gap: 4px;
    }
    ${r} .ar-step-meta {
      flex-direction: row;
      align-items: baseline;
      gap: 8px;
      padding-left: 28px;
    }
  }
</style>
</head>
<body>
<section id="${escapeHtml(rootId)}" aria-label="${escapeHtml(title)}">
  <header class="ar-header">
    <h1 class="ar-title">${escapeHtml(title)}</h1>
    <p class="ar-promise">${escapeHtml(promise)}</p>
  </header>
  ${chipRow}
  <ol class="ar-steps">
${stepItems}
  </ol>
  <footer class="ar-footer">${escapeHtml(footer)}</footer>
</section>
</body>
</html>
`;
}

function parseOverrides<T extends string>(raw: string[]): Record<number, T> {
  const out: Record<number, T> = {};
  for (const item of raw) {
    const idx = item.indexOf(":");
    if (idx <= 0) continue;
    const num = Number(item.slice(0, idx).trim());
    const val = item.slice(idx + 1).trim() as T;
    if (Number.isInteger(num) && num > 0 && val) out[num] = val;
  }
  return out;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      [
        "Usage: render-onboarding.ts [--step <1-4>] [--chip <text>]... [--state <N:done|now|upcoming|skipped>]... [--detail <N:text>]... [--root-id <id>] [--title <text>] [--promise <text>] [--footer <text>] [--input <file.json>] [--out <file.html>] [--src <rel-path>]",
        "",
        "Renders a deterministic Cursor inline HTML onboarding card for agent-readiness.",
      ].join("\n") + "\n",
    );
    return;
  }

  let inputPath: string | undefined;
  let outPath: string | undefined;
  let srcAttr: string | undefined;
  let step: number | undefined;
  let rootId: string | undefined;
  let title: string | undefined;
  let promise: string | undefined;
  let footer: string | undefined;
  const chips: string[] = [];
  const stateArgs: string[] = [];
  const detailArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const val = argv[++i];
      if (val === undefined) throw new Error(`Missing value for ${arg}`);
      return val;
    };
    if (arg === "--input") inputPath = next();
    else if (arg === "--out") outPath = next();
    else if (arg === "--src") srcAttr = next();
    else if (arg === "--step") step = Number(next());
    else if (arg === "--root-id") rootId = next();
    else if (arg === "--title") title = next();
    else if (arg === "--promise") promise = next();
    else if (arg === "--footer") footer = next();
    else if (arg === "--chip") chips.push(next());
    else if (arg === "--state") stateArgs.push(next());
    else if (arg === "--detail") detailArgs.push(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }

  const base: OnboardingRenderOptions = inputPath ? (JSON.parse(readFileSync(resolve(inputPath), "utf8")) as OnboardingRenderOptions) : {};
  const stateOverrides = { ...(base.stateOverrides ?? {}), ...parseOverrides<StepState>(stateArgs) };
  const detailOverrides = { ...(base.detailOverrides ?? {}), ...parseOverrides<string>(detailArgs) };
  const html = renderOnboardingHtml({
    ...base,
    ...(step !== undefined ? { step } : {}),
    ...(rootId !== undefined ? { rootId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(promise !== undefined ? { promise } : {}),
    ...(footer !== undefined ? { footer } : {}),
    chips: chips.length > 0 ? [...(base.chips ?? []), ...chips] : base.chips,
    stateOverrides,
    detailOverrides,
  });

  if (outPath) {
    const abs = resolve(outPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, html, "utf8");
    const relSrc = srcAttr ?? `visualizations/${basename(abs)}`;
    process.stdout.write(`<cursor-content kind="visualization" src="${escapeHtml(relSrc)}"></cursor-content>\n`);
  } else {
    process.stdout.write(html);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
