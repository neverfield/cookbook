import { basename, join, normalize } from "node:path";
import type { CiCommand } from "../plan/ci.ts";
import { exists, listFiles, readText } from "../util.ts";

// Workflow filename ranking so primary CI/test workflows beat release, docs, lint or benchmark ones.
const PRIMARY_WORKFLOW = /(^|[-_.])(ci|test|tests|unit|check|verify|spec|rspec|phpunit|pytest)([-_.]|\.ya?ml$)/i;
const SECONDARY_WORKFLOW = /(^|[-_.])(coverage|lint|style|format|e2e|integration|compat|i18n|locales?|audit|security|migrations?)([-_.]|\.ya?ml$)/i;
const NON_TEST_WORKFLOW = /(^|[-_.])(release|publish|deploy|bench|benchmark|docs|nightly|codeql|fuzz|docker|stale|label|triage|dependabot)([-_.]|\.ya?ml$)/i;

export function workflowRank(file: string): number {
  const name = basename(file).toLowerCase();
  if (NON_TEST_WORKFLOW.test(name)) return 3;
  if (SECONDARY_WORKFLOW.test(name)) return 2;
  if (PRIMARY_WORKFLOW.test(name)) return 0;
  return 1;
}

const NON_HERMETIC_SCRIPT = /(?:^|[:._-])(e2e|integration|int|browser|playwright|cypress|wdio|selenium|docker|compose|smoke|system|acceptance|compat|canary|live|real|remote|bench|benchmark|perf|load|visual|storybook)(?:$|[:._-])/i;

export function isNonHermeticScript(script: string): boolean {
  return NON_HERMETIC_SCRIPT.test(script);
}

export function isSecondaryCiTestSource(source: string): boolean {
  return workflowRank(source.replace(/:\d+$/, "")) >= 2;
}

const SHELL_CONTROL = /^(if|then|elif|else|fi|for|while|until|do|done|case|esac|export|set|unset|echo|printf|mkdir|rm|cp|mv|ln|chmod|chown|curl|wget|apt|apt-get|brew|sudo|true|false|exit|:)\b/;
const LEADING_ENV = /^((?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+)/;

export function splitLeadingEnv(cmd: string): { prefix: string; body: string } {
  const trimmed = cmd.trim();
  const m = trimmed.match(LEADING_ENV);
  if (!m) return { prefix: "", body: trimmed };
  return { prefix: m[1].trim(), body: trimmed.slice(m[1].length).trim() };
}

function hasUnsupportedShellSyntax(s: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(" || ch === ")") {
      return true;
    } else if (ch === "|" && s[i + 1] === "|") {
      // Unquoted `||` (e.g. `pytest || true`) can hide a failing test exit code.
      return true;
    } else if (ch === "&") {
      // Allow `&&`, `>&` (e.g. `2>&1`), and `&>` redirections; reject backgrounding `&` which exits 0 immediately.
      const prev = s[i - 1];
      const next = s[i + 1];
      if (prev === "&" || next === "&" || prev === ">" || next === ">") continue;
      return true;
    }
  }
  return quote !== null;
}

// A CI step command that can run safely as-is in a clean container (no workflow expressions,
// unexpanded shell variables, shell control flow, subshells, or exit-code-hiding `||`).
export function isRunnableCiCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (trimmed.includes("${{") || /(?<!\\)\$(?:\{?[A-Za-z_]|\()/.test(trimmed) || trimmed.includes("`")) return false;
  if (hasUnsupportedShellSyntax(trimmed)) return false;
  const { body } = splitLeadingEnv(trimmed);
  if (!body || SHELL_CONTROL.test(body)) return false;
  return true;
}

const RUN = /^(\s*)(-\s+)?run:\s*(.*)$/;
const WORKDIR = /^\s*(?:-\s+)?working-directory:\s*(.+?)\s*$/;
const ENV = /^(\s*)(?:-\s+)?env:\s*$/;
const VAR = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/;
const RUNS_ON = /^ {4}runs-on:\s*(.+?)\s*$/;
const indentOf = (l: string) => l.length - l.trimStart().length;
const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2").trim();

function cleanDir(dir: string): string | null {
  const d = unquote(dir.replace(/\s+#.*$/, ""));
  if (!d || d.includes("${{") || d.includes("$")) return null;
  const n = normalize(d).replace(/\/+$/, "");
  return n === "" || n === "." || n === "./" ? "." : n.replace(/^\.\//, "");
}

function stepStart(lines: string[], at: number, keyCol: number): number {
  let start = at;
  const dashCol = keyCol - 2;
  while (start > 0 && !(indentOf(lines[start]) === dashCol && /^\s*-\s/.test(lines[start]))) start--;
  return start;
}

function envMap(lines: string[], at: number, col: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (indentOf(l) <= col) break;
    const m = l.match(VAR);
    if (!m) continue;
    const value = unquote(m[2].replace(/\s+#.*$/, ""));
    if (value && !/[$`|>]/.test(value.charAt(0)) && !value.includes("$")) out[m[1]] = value;
  }
  return out;
}

function jobEnd(lines: string[], jobStart: number, jobIndent = 2): number {
  for (let j = jobStart + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (indentOf(l) <= jobIndent) return j;
  }
  return lines.length;
}

function stepEnv(lines: string[], at: number, keyCol: number): Record<string, string> {
  const start = stepStart(lines, at, keyCol);
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  const end = jobEnd(lines, job, 2);
  const env: Record<string, string> = {};
  lines.forEach((l, i) => {
    if (/^env:\s*$/.test(l)) Object.assign(env, envMap(lines, i, 0));
  });
  for (let j = job + 1; j < end; j++) if (/^ {4}env:\s*$/.test(lines[j])) Object.assign(env, envMap(lines, j, 4));
  for (let j = start; j < lines.length; j++) {
    if (j > start && lines[j].trim() && indentOf(lines[j]) <= keyCol - 2) break;
    const m = lines[j].match(ENV);
    if (m && (indentOf(lines[j]) === keyCol || j === start)) Object.assign(env, envMap(lines, j, keyCol));
  }
  return env;
}

function stepDir(lines: string[], at: number, keyCol: number): string | null {
  const start = stepStart(lines, at, keyCol);
  const dashCol = keyCol - 2;
  for (let j = start; j < lines.length; j++) {
    if (j > start && lines[j].trim() && indentOf(lines[j]) <= dashCol) break;
    const m = lines[j].match(WORKDIR);
    if (m && (indentOf(lines[j]) === keyCol || (j === start && /^\s*-\s+working-directory:/.test(lines[j])))) return cleanDir(m[1]);
  }
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  for (let j = job; j < start; j++) {
    if (!/^\s*defaults:\s*$/.test(lines[j])) continue;
    const defIndent = indentOf(lines[j]);
    for (let k = j + 1; k < start; k++) {
      if (lines[k].trim() && indentOf(lines[k]) <= defIndent) break;
      if (!/^\s*run:\s*$/.test(lines[k])) continue;
      const runIndent = indentOf(lines[k]);
      for (let r = k + 1; r < start; r++) {
        if (lines[r].trim() && indentOf(lines[r]) <= runIndent) break;
        const m = lines[r].match(WORKDIR);
        if (m) return cleanDir(m[1]);
      }
    }
  }
  for (let j = 0; j < job; j++) {
    if (!/^defaults:\s*$/.test(lines[j])) continue;
    for (let k = j + 1; k < job; k++) {
      if (lines[k].trim() && indentOf(lines[k]) <= 0) break;
      if (!/^\s*run:\s*$/.test(lines[k])) continue;
      const runIndent = indentOf(lines[k]);
      for (let r = k + 1; r < job; r++) {
        if (lines[r].trim() && indentOf(lines[r]) <= runIndent) break;
        const m = lines[r].match(WORKDIR);
        if (m) return cleanDir(m[1]);
      }
    }
  }
  return ".";
}

function jobName(lines: string[], at: number, keyCol: number): string | undefined {
  const start = stepStart(lines, at, keyCol);
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  return lines[job]?.match(/^ {2}([\w-]+):\s*$/)?.[1];
}

function jobNonLinux(lines: string[], at: number, keyCol: number): boolean {
  const start = stepStart(lines, at, keyCol);
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  for (let j = job + 1; j < start; j++) {
    const m = lines[j].match(RUNS_ON);
    if (!m) continue;
    const val = unquote(m[1].replace(/\s+#.*$/, ""));
    return /\b(windows|macos)\b/i.test(val) && !/\b(ubuntu|linux)\b|\$\{\{/i.test(val);
  }
  return false;
}

function stepCommands(lines: string[], at: number, keyCol: number, value: string): { line: number; text: string }[] {
  if (!/^[|>][-+]?\s*$/.test(value)) return value.trim() ? [{ line: at + 1, text: unquote(value) }] : [];
  const out: { line: number; text: string }[] = [];
  let pending: { line: number; text: string } | null = null;
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (l.trim() && indentOf(l) <= keyCol) break;
    const t = l.trim();
    if (!t || t.startsWith("#")) continue;
    if (pending) pending.text += ` ${t.replace(/\\$/, "").trim()}`;
    else pending = { line: j + 1, text: t.replace(/\\$/, "").trim() };
    if (!t.endsWith("\\")) {
      out.push(pending);
      pending = null;
    }
  }
  if (pending) out.push(pending);
  return out;
}

function splitShellCommands(text: string): string[] {
  const parts: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ";") {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    } else if (ch === "&" && text[i + 1] === "&") {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      i++;
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unwrapSubshell(raw: string): { text: string; subshell: boolean } {
  const s = raw.trim();
  if (!s.startsWith("(") || !s.endsWith(")")) return { text: s, subshell: false };
  let quote: "'" | '"' | null = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0 && i < s.length - 1) return { text: s, subshell: false };
    }
  }
  return depth === 0 ? { text: s.slice(1, -1).trim(), subshell: true } : { text: s, subshell: false };
}

export function parseWorkflowCommands(tree: string, files: string[]): CiCommand[] {
  const out: CiCommand[] = [];
  for (const file of files) {
    const path = join(tree, file);
    if (!exists(path)) continue;
    const lines = readText(path).split("\n");
    lines.forEach((l, i) => {
      const m = l.match(RUN);
      if (!m) return;
      const keyCol = m[1].length + (m[2]?.length ?? 0);
      const dir = stepDir(lines, i, keyCol);
      if (dir === null) return;
      const env = stepEnv(lines, i, keyCol);
      const nonLinux = jobNonLinux(lines, i, keyCol);
      const stepLine = i + 1;
      const job = jobName(lines, i, keyCol);
      let stepCwd: string | null = dir;
      for (const c of stepCommands(lines, i, keyCol, m[3])) {
        if (stepCwd === null) break;
        const { text: lineText, subshell } = unwrapSubshell(c.text);
        let cwd: string = stepCwd;
        for (const part of splitShellCommands(lineText)) {
          const cd = part.match(/^\(?\s*cd\s+(.+)$/);
          if (cd) {
            const target = unquote(cd[1].trim());
            const next: string | null = !target || target === "-" || target.startsWith("-") ? null : cleanDir(join(cwd, target));
            if (next === null) {
              if (!subshell) stepCwd = null;
              break;
            }
            cwd = next;
            if (!subshell) stepCwd = next;
            continue;
          }
          out.push({ file, line: c.line, stepLine, cwd, command: part, env, ...(nonLinux ? { nonLinux: true } : {}), ...(job ? { job } : {}) });
        }
      }
    });
  }
  return out;
}

// Fallback reader for direct language-hook unit calls where ContractContext isn't passed.
export function readWorkflowCommands(tree: string): CiCommand[] {
  const wfDir = join(tree, ".github", "workflows");
  if (!exists(wfDir)) return [];
  const files = listFiles(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => `.github/workflows/${f}`);
  return parseWorkflowCommands(tree, files);
}

// Linux-eligible CI commands for a component folder, ordered by workflow priority (primary CI/test
// workflows first) while preserving declaration order within each priority bucket.
export function ciForPath(ci: CiCommand[] | undefined, tree: string, path: string): CiCommand[] {
  const all = ci ?? readWorkflowCommands(tree);
  return all
    .map((c, index) => ({ c, index, rank: workflowRank(c.file) }))
    .filter(({ c }) => c.cwd === path && !c.nonLinux)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ c }) => c);
}

const MAKEFILES = ["GNUmakefile", "makefile", "Makefile"];

export function makefilePath(tree: string, path: string): string | null {
  for (const name of MAKEFILES) {
    const full = join(tree, path, name);
    if (exists(full)) return full;
  }
  return null;
}

interface MakeRule {
  deps: string[];
  recipe: string[];
}

function parseMakefileRules(text: string): Map<string, MakeRule> {
  const rules = new Map<string, MakeRule>();
  let current: MakeRule | null = null;
  for (const l of text.split("\n")) {
    const head = l.match(/^([\w.%/-]+(?:\s+[\w.%/-]+)*)\s*:(?!=)(.*)$/);
    if (head) {
      current = {
        deps: head[2].replace(/[|;].*$/, "").trim().split(/\s+/).filter(Boolean),
        recipe: head[2].includes(";") ? [head[2].split(";").slice(1).join(";")] : [],
      };
      for (const t of head[1].split(/\s+/)) if (!rules.has(t)) rules.set(t, current);
    } else if (current && l.startsWith("\t")) {
      current.recipe.push(l.trim().replace(/^[@+-]+/, ""));
    } else if (l.trim() && !l.startsWith("#")) {
      current = null;
    }
  }
  return rules;
}

function hasRule(rules: Map<string, MakeRule>, target: string): boolean {
  if (rules.has(target)) return true;
  for (const name of rules.keys()) {
    if (name.includes("%") && new RegExp(`^${name.split("%", 2).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`).test(target)) return true;
  }
  return false;
}

const MAKE_CALL = /(?:\$\(MAKE\)|\$\{MAKE\}|\bmake)\s+(?:-\S+\s+)*([\w./-]+)/g;

function targetRuns(rules: Map<string, MakeRule>, target: string, runnerRe: RegExp, seen = new Set<string>()): boolean {
  const rule = rules.get(target);
  if (!rule || seen.has(target)) return false;
  seen.add(target);
  if (rule.recipe.some((r) => runnerRe.test(r))) return true;
  const called = rule.recipe.flatMap((r) => [...r.matchAll(MAKE_CALL)].map((m) => m[1]));
  return [...rule.deps, ...called].some((t) => targetRuns(rules, t, runnerRe, seen));
}

// Recipe lines of a Makefile target (following prerequisite targets once), split on `&&` and `;`.
export function makefileTargetCommands(tree: string, path: string, target: string): string[] {
  const mf = makefilePath(tree, path);
  if (!mf) return [];
  const rules = parseMakefileRules(readText(mf));
  const seen = new Set<string>();
  const out: string[] = [];
  const visit = (t: string) => {
    if (seen.has(t)) return;
    seen.add(t);
    const rule = rules.get(t);
    if (!rule) return;
    for (const dep of rule.deps) visit(dep);
    for (const line of rule.recipe) {
      for (const part of line.split(/\s*(?:&&|;)\s*/).map((s) => s.trim()).filter(Boolean)) out.push(part);
    }
  };
  visit(target);
  return out;
}

const TEST_TARGET_NAME = /(^|[-_/:.])(test|tests|spec|specs|check|verify|unit|ci)([-_/:.]|$)/i;
const STRONG_TEST_NAME = /(^|[-_/:.])(test|tests|spec|specs|unit)([-_/:.]|$)/i;
const NON_TEST_TARGET = /(^|[-_/:.])(lint|fmt|format|style|clean|build|compile|install|restore|deps|docs|publish|release|deploy|docker|bench|setup|bootstrap|prepare|codegen|generate)([-_/:.]|$)/i;
const MAKE_CMD = /^make(?:\s+(?:-[CfIoW]\s+\S+|-j\d*|-[a-zA-Z]+|--[\w-]+(?:=\S+)?|[A-Za-z_]\w*=\S+))*(?:\s+([\w./-]+))?(?:\s|$)/;

// Finds a runnable `make <target>` test command in CI for `path`.
export function ciMakeTest(steps: CiCommand[], tree: string, path: string, runnerRe?: RegExp): { command: string; target: string; source: string; env: Record<string, string> } | null {
  const mf = makefilePath(tree, path);
  if (!mf) return null;
  const rules = parseMakefileRules(readText(mf));
  const defaultTarget = [...rules.keys()].find((k) => !k.startsWith(".") && !k.includes("%")) ?? null;
  for (const c of steps) {
    if (workflowRank(c.file) >= 3) continue;
    if (!isRunnableCiCommand(c.command)) continue;
    const { body } = splitLeadingEnv(c.command);
    const m = body.match(MAKE_CMD);
    if (!m) continue;
    const target = m[1] ?? defaultTarget;
    if (!target || !hasRule(rules, target)) continue;
    const nameMatch = TEST_TARGET_NAME.test(target) && (!NON_TEST_TARGET.test(target) || STRONG_TEST_NAME.test(target));
    const recipeMatch = runnerRe ? targetRuns(rules, target, runnerRe) : false;
    if (!nameMatch && !recipeMatch) continue;
    return { command: c.command.trim(), target, source: `${c.file}:${c.line}`, env: c.env };
  }
  return null;
}

function makefileHasTestRule(tree: string, path: string, runnerRe?: RegExp): boolean {
  const mf = makefilePath(tree, path);
  if (!mf) return false;
  const rules = parseMakefileRules(readText(mf));
  for (const target of rules.keys()) {
    if (target.startsWith(".")) continue;
    const nameMatch = TEST_TARGET_NAME.test(target) && (!NON_TEST_TARGET.test(target) || STRONG_TEST_NAME.test(target));
    const recipeMatch = runnerRe ? targetRuns(rules, target, runnerRe) : false;
    if (nameMatch || recipeMatch) return true;
  }
  return false;
}

const TASK_RUNNER_TEST = /^(?:make|just|task|mage|rake|cake|dotnet\s+cake|nuke|pwsh|powershell|(?:\.\/)?(?:build|test|run-tests?|ci)\.(?:sh|ps1|cmd|bat)|(?:ba)?sh\s+(?:\.\/)?[\w./-]*(?:build|test|ci)[\w./-]*\.sh)\b/i;

// Detects when CI specifies a task-runner test entry point (such as `make ...`, `just ...`,
// `./build.sh test`, `pwsh ...`) — even if it uses expressions or isn't runnable as-is — so
// a generic SDK fallback never seals false Level 0.
export function ciTaskRunnerTest(steps: CiCommand[], tree: string, path: string, runnerRe?: RegExp): { command: string; runnable: boolean; source: string; env: Record<string, string> } | null {
  const make = ciMakeTest(steps, tree, path, runnerRe);
  if (make) return { command: make.command, runnable: true, source: make.source, env: make.env };
  const hasMakeTests = makefileHasTestRule(tree, path, runnerRe);
  for (const c of steps) {
    if (workflowRank(c.file) >= 3) continue;
    const { body } = splitLeadingEnv(c.command);
    if (!TASK_RUNNER_TEST.test(body)) continue;
    const dynamicMake = /^make\b/.test(body) && !isRunnableCiCommand(c.command) && hasMakeTests;
    // Must look like a test invocation (or a dynamic `make` target on a Makefile with test targets).
    if (!dynamicMake && !/(^|[\s/:._-])(test|tests|spec|check|verify|unit|ci)([\s/:._=-]|$)/i.test(body)) continue;
    if (/\b(lint|format|fmt|style|clean|publish|release|deploy|docs|bench)\b/i.test(body) && !/\b(test|tests|spec|unit|verify)\b/i.test(body)) continue;
    const runnable = isRunnableCiCommand(c.command) && isLocalScriptPresent(body, tree, path);
    return { command: c.command.trim(), runnable, source: `${c.file}:${c.line}`, env: c.env };
  }
  return null;
}

function isLocalScriptPresent(body: string, tree: string, path: string): boolean {
  const direct = body.match(/^(\.\/[\w./-]+\.sh)(?:\s|$)/);
  if (direct) return exists(join(tree, path, direct[1].slice(2)));
  const viaSh = body.match(/^(?:ba)?sh\s+(?:\.\/)?([\w./-]+\.sh)(?:\s|$)/);
  if (viaSh) return exists(join(tree, path, viaSh[1]));
  if (/^make\b/.test(body)) return makefilePath(tree, path) !== null;
  // Other task runners (just, cake, nuke, pwsh, build.ps1) are usually not shipped in SDK base images.
  return false;
}

export interface WorkflowEnvEntry {
  name: string;
  raw: string;
  line: number;
  dynamic: boolean;
}

export interface WorkflowStepInfo {
  line: number;
  endLine: number;
  cwd: string | null;
  uses?: string;
  with: Record<string, string>;
  run: { line: number; text: string; cwd: string }[];
  env: Record<string, string>;
  dynamicEnv: WorkflowEnvEntry[];
}

export interface WorkflowJobInfo {
  file: string;
  job: string;
  startLine: number;
  endLine: number;
  nonLinux: boolean;
  services: string[];
  containerImage: string | null;
  matrix: Record<string, string[]>;
  env: Record<string, string>;
  dynamicEnv: WorkflowEnvEntry[];
  steps: WorkflowStepInfo[];
}

function readEnvBlock(lines: string[], at: number, col: number): { literal: Record<string, string>; dynamic: WorkflowEnvEntry[] } {
  const literal: Record<string, string> = {};
  const dynamic: WorkflowEnvEntry[] = [];
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (indentOf(l) <= col) break;
    const m = l.match(VAR);
    if (!m) continue;
    const raw = unquote(m[2].replace(/\s+#.*$/, ""));
    if (!raw) continue;
    if (/[$`|>]/.test(raw.charAt(0)) || raw.includes("$")) {
      dynamic.push({ name: m[1], raw, line: j + 1, dynamic: true });
    } else {
      literal[m[1]] = raw;
    }
  }
  return { literal, dynamic };
}

function readYamlMapping(lines: string[], at: number, col: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (indentOf(l) <= col) break;
    const m = l.match(/^\s*([\w.-]+):\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = unquote(m[2].replace(/\s+#.*$/, ""));
  }
  return out;
}

function parseJobMatrix(lines: string[], jobStart: number, end: number): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (key: string, val: string) => {
    const cleaned = unquote(val.replace(/\s+#.*$/, ""));
    if (!cleaned) return;
    (out[key] ??= []);
    if (!out[key].includes(cleaned)) out[key].push(cleaned);
  };
  for (let i = jobStart + 1; i < end; i++) {
    const m = lines[i].match(/^(\s*)matrix:\s*$/);
    if (!m) continue;
    const matrixIndent = m[1].length;
    for (let j = i + 1; j < end; j++) {
      const l = lines[j];
      if (!l.trim() || l.trim().startsWith("#")) continue;
      const ind = indentOf(l);
      if (ind <= matrixIndent) break;
      const kv = l.match(/^(\s*)([\w-]+):\s*(.*)$/);
      if (!kv) continue;
      const keyIndent = kv[1].length;
      const key = kv[2];
      const rhs = kv[3].trim();
      if (key === "exclude") {
        while (j + 1 < end && (!lines[j + 1].trim() || lines[j + 1].trim().startsWith("#") || indentOf(lines[j + 1]) > keyIndent)) j++;
        continue;
      }
      if (key === "include") {
        for (let k = j + 1; k < end; k++) {
          const il = lines[k];
          if (!il.trim() || il.trim().startsWith("#")) continue;
          if (indentOf(il) <= keyIndent) break;
          const pair = il.match(/^\s*(?:-\s+)?([\w-]+):\s*(.+?)\s*$/);
          if (pair) add(pair[1], pair[2]);
          j = k;
        }
        continue;
      }
      if (rhs.startsWith("[")) {
        const inside = rhs.replace(/^\[/, "").replace(/\].*$/, "");
        for (const item of inside.split(",")) add(key, item.trim());
        continue;
      }
      if (!rhs) {
        for (let k = j + 1; k < end; k++) {
          const il = lines[k];
          if (!il.trim() || il.trim().startsWith("#")) continue;
          if (indentOf(il) <= keyIndent) break;
          const item = il.match(/^\s*-\s*(.+?)\s*$/);
          if (item) add(key, item[1]);
          j = k;
        }
      }
    }
  }
  return out;
}

function readDefaultWorkdir(lines: string[], from: number, to: number, baseIndent: number): string | null {
  for (let j = from; j < to; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (indentOf(l) === baseIndent && /^\s*defaults:\s*$/.test(l)) {
      for (let k = j + 1; k < to; k++) {
        if (lines[k].trim() && indentOf(lines[k]) <= baseIndent) break;
        if (!/^\s*run:\s*$/.test(lines[k])) continue;
        const runIndent = indentOf(lines[k]);
        for (let r = k + 1; r < to; r++) {
          if (lines[r].trim() && indentOf(lines[r]) <= runIndent) break;
          const m = lines[r].match(WORKDIR);
          if (m) return cleanDir(m[1]);
        }
      }
    }
  }
  return null;
}

export function parseWorkflowJobs(tree: string, ciFiles?: string[]): WorkflowJobInfo[] {
  const files = (
    ciFiles
      ? ciFiles.filter((f) => f.startsWith(".github/workflows/"))
      : exists(join(tree, ".github", "workflows"))
        ? listFiles(join(tree, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`)
        : []
  ).sort();
  const out: WorkflowJobInfo[] = [];
  for (const file of files) {
    const full = join(tree, file);
    if (!exists(full)) continue;
    const lines = readText(full).split("\n");
    const wfEnv: Record<string, string> = {};
    const wfDynamic: WorkflowEnvEntry[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (/^env:\s*$/.test(lines[i])) {
        const parsed = readEnvBlock(lines, i, 0);
        Object.assign(wfEnv, parsed.literal);
        wfDynamic.push(...parsed.dynamic);
      }
    }
    const wfDefaultDir = readDefaultWorkdir(lines, 0, lines.length, 0);
    let jobsLine = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^jobs:\s*$/.test(lines[i])) {
        jobsLine = i;
        break;
      }
    }
    if (jobsLine === -1) continue;
    let jobIndent = -1;
    for (let i = jobsLine + 1; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim() || l.trim().startsWith("#")) continue;
      if (indentOf(l) === 0) break;
      if (jobIndent === -1) jobIndent = indentOf(l);
      if (indentOf(l) !== jobIndent) continue;
      const jm = l.match(/^\s*([\w-]+):\s*$/);
      if (!jm) continue;
      const job = jm[1];
      const end = jobEnd(lines, i, jobIndent);
      const jobPropIndent = (() => {
        for (let k = i + 1; k < end; k++) {
          if (lines[k].trim() && !lines[k].trim().startsWith("#")) return indentOf(lines[k]);
        }
        return jobIndent + 2;
      })();
      let nonLinux = false;
      const services: string[] = [];
      let containerImage: string | null = null;
      const env: Record<string, string> = { ...wfEnv };
      const dynamicEnv: WorkflowEnvEntry[] = [...wfDynamic];
      let stepsLine = -1;
      for (let k = i + 1; k < end; k++) {
        const kl = lines[k];
        if (!kl.trim() || kl.trim().startsWith("#")) continue;
        if (indentOf(kl) !== jobPropIndent) continue;
        const ro = kl.match(/^\s*runs-on:\s*(.+?)\s*$/);
        if (ro) {
          const val = unquote(ro[1].replace(/\s+#.*$/, ""));
          if (/\b(windows|macos)\b/i.test(val) && !/\b(ubuntu|linux)\b|\$\{\{/i.test(val)) nonLinux = true;
          continue;
        }
        if (/^\s*services:\s*$/.test(kl)) {
          let svcIndent = -1;
          for (let s = k + 1; s < end; s++) {
            const sl = lines[s];
            if (!sl.trim() || sl.trim().startsWith("#")) continue;
            const ind = indentOf(sl);
            if (ind <= jobPropIndent) break;
            if (svcIndent === -1) svcIndent = ind;
            if (ind === svcIndent) {
              const sm = sl.match(/^\s*([\w.-]+):\s*/);
              if (sm && !services.includes(sm[1])) services.push(sm[1]);
            }
          }
          continue;
        }
        const cm = kl.match(/^\s*container:\s*(.*?)\s*$/);
        if (cm) {
          const inline = unquote(cm[1].replace(/\s+#.*$/, ""));
          if (inline) containerImage = inline;
          else {
            const map = readYamlMapping(lines, k, jobPropIndent);
            if (map.image) containerImage = map.image;
          }
          continue;
        }
        if (/^\s*env:\s*$/.test(kl)) {
          const parsed = readEnvBlock(lines, k, jobPropIndent);
          Object.assign(env, parsed.literal);
          dynamicEnv.push(...parsed.dynamic);
          continue;
        }
        if (/^\s*steps:\s*$/.test(kl)) stepsLine = k;
      }
      const jobDefaultDir = readDefaultWorkdir(lines, i + 1, end, jobPropIndent) ?? wfDefaultDir ?? ".";
      const matrix = parseJobMatrix(lines, i, end);
      const steps: WorkflowStepInfo[] = [];
      if (stepsLine !== -1) {
        let stepDashIndent = -1;
        for (let k = stepsLine + 1; k < end; k++) {
          const kl = lines[k];
          if (!kl.trim() || kl.trim().startsWith("#")) continue;
          const ind = indentOf(kl);
          if (ind <= jobPropIndent) break;
          if (stepDashIndent === -1 && /^\s*-\s/.test(kl)) stepDashIndent = ind;
          if (ind !== stepDashIndent || !/^\s*-\s/.test(kl)) continue;
          let sEnd = end;
          for (let n = k + 1; n < end; n++) {
            const nl = lines[n];
            if (!nl.trim() || nl.trim().startsWith("#")) continue;
            const nInd = indentOf(nl);
            if (nInd < stepDashIndent || (nInd === stepDashIndent && /^\s*-\s/.test(nl))) {
              sEnd = n;
              break;
            }
          }
          const keyCol = stepDashIndent + 2;
          let cwd: string | null = jobDefaultDir;
          let uses: string | undefined;
          let withMap: Record<string, string> = {};
          const stepLitEnv: Record<string, string> = {};
          const stepDynEnv: WorkflowEnvEntry[] = [];
          const runCmds: { line: number; text: string; cwd: string }[] = [];
          for (let s = k; s < sEnd; s++) {
            const sl = lines[s];
            const isFirst = s === k;
            const atKey = isFirst || indentOf(sl) === keyCol;
            if (!atKey) continue;
            const wd = sl.match(WORKDIR);
            if (wd && (!isFirst || /^\s*-\s+working-directory:/.test(sl))) cwd = cleanDir(wd[1]);
            const um = sl.match(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/);
            if (um) uses = unquote(um[1].replace(/\s+#.*$/, ""));
            if (/^\s*(?:-\s+)?with:\s*$/.test(sl)) withMap = readYamlMapping(lines, s, keyCol);
            if (ENV.test(sl)) {
              const parsed = readEnvBlock(lines, s, keyCol);
              Object.assign(stepLitEnv, parsed.literal);
              stepDynEnv.push(...parsed.dynamic);
            }
          }
          for (let s = k; s < sEnd; s++) {
            const sl = lines[s];
            const isFirst = s === k;
            const atKey = isFirst || indentOf(sl) === keyCol;
            if (!atKey) continue;
            const rm = sl.match(RUN);
            if (rm && cwd !== null) {
              let curCwd: string | null = cwd;
              for (const c of stepCommands(lines, s, keyCol, rm[3])) {
                if (curCwd === null) break;
                const { text: lineText, subshell } = unwrapSubshell(c.text);
                let localCwd: string = curCwd;
                for (const part of splitShellCommands(lineText)) {
                  const cd = part.match(/^\(?\s*cd\s+(.+)$/);
                  if (cd) {
                    const target = unquote(cd[1].trim());
                    const next: string | null = !target || target === "-" || target.startsWith("-") ? null : cleanDir(join(localCwd, target));
                    if (next === null) {
                      if (!subshell) curCwd = null;
                      break;
                    }
                    localCwd = next;
                    if (!subshell) curCwd = next;
                    continue;
                  }
                  runCmds.push({ line: c.line, text: part, cwd: localCwd });
                }
              }
            }
          }
          steps.push({ line: k + 1, endLine: sEnd, cwd, ...(uses ? { uses } : {}), with: withMap, run: runCmds, env: stepLitEnv, dynamicEnv: stepDynEnv });
        }
      }
      out.push({ file, job, startLine: i + 1, endLine: end, nonLinux, services, containerImage, matrix, env, dynamicEnv, steps });
    }
  }
  return out;
}
