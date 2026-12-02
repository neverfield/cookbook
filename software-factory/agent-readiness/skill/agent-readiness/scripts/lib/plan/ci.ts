import { join, normalize } from "node:path";
import { isNonHermeticScript, workflowRank } from "../languages/ci-helpers.ts";
import { exists, readText } from "../util.ts";

// The commands a repo's CI runs, read from the run steps of its GitHub workflows line by line. The
// skill has no YAML parser, so only `run:` steps are read, each with its working directory and the
// line it starts on, and a step whose directory is a workflow expression is left out.

export interface CiCommand {
  file: string;
  line: number;
  cwd: string;
  command: string;
  // The literal variables the workflow, its job and the step set; values that read secrets,
  // expressions or other variables are left out.
  env: Record<string, string>;
  // True when the enclosing job's `runs-on` targets only Windows or macOS, not Linux.
  nonLinux?: boolean;
}

const RUN = /^(\s*)(-\s+)?run:\s*(.*)$/;
const WORKDIR = /^\s*(?:-\s+)?working-directory:\s*(.+?)\s*$/;

const indentOf = (l: string) => l.length - l.trimStart().length;
const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2").trim();

function cleanDir(dir: string): string | null {
  const d = unquote(dir.replace(/\s+#.*$/, ""));
  if (!d || d.includes("${{") || d.includes("$")) return null;
  const n = normalize(d).replace(/\/+$/, "");
  return n === "" || n === "." || n === "./" ? "." : n.replace(/^\.\//, "");
}

const ENV = /^(\s*)(?:-\s+)?env:\s*$/;
const VAR = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/;

// The literal entries of the `env:` map that starts on line `at`.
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

// The variables a run step gets: the workflow's, then its job's, then its own.
function stepEnv(lines: string[], at: number, keyCol: number): Record<string, string> {
  const start = stepStart(lines, at, keyCol);
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  const env: Record<string, string> = {};
  lines.forEach((l, i) => {
    if (/^env:\s*$/.test(l)) Object.assign(env, envMap(lines, i, 0));
  });
  for (let j = job + 1; j < start; j++) if (/^ {4}env:\s*$/.test(lines[j])) Object.assign(env, envMap(lines, j, 4));
  for (let j = start; j < lines.length; j++) {
    if (j > start && lines[j].trim() && indentOf(lines[j]) <= keyCol - 2) break;
    const m = lines[j].match(ENV);
    if (m && (indentOf(lines[j]) === keyCol || j === start)) Object.assign(env, envMap(lines, j, keyCol));
  }
  return env;
}

function stepStart(lines: string[], at: number, keyCol: number): number {
  let start = at;
  const dashCol = keyCol - 2;
  while (start > 0 && !(indentOf(lines[start]) === dashCol && /^\s*-\s/.test(lines[start]))) start--;
  return start;
}

const RUNS_ON = /^ {4}runs-on:\s*(.+?)\s*$/;

// True when the enclosing job declares a non-Linux runner (Windows or macOS) without Linux or a matrix expression.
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

// The run step's working directory: its own, or its job's `defaults.run.working-directory`.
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
    const m = lines[j].match(WORKDIR);
    if (m && /^\s*run:\s*$/.test(lines[j - 1] ?? "") && /^\s*defaults:\s*$/.test(lines[j - 2] ?? "")) return cleanDir(m[1]);
  }
  return ".";
}

// The commands of one run step: a one-line value, or a block's lines with continuations joined.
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

// Every command the workflows' run steps run, split at `&&` and `;`, with a leading `cd dir` applied.
export function ciCommands(tree: string, ciFiles: string[]): CiCommand[] {
  const out: CiCommand[] = [];
  for (const file of [...ciFiles].filter((f) => f.startsWith(".github/workflows/")).sort()) {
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
      for (const c of stepCommands(lines, i, keyCol, m[3])) {
        let cwd = dir;
        for (const part of c.text.split(/\s*(?:&&|;)\s*/).filter(Boolean)) {
          const cd = part.match(/^\(?\s*cd\s+(\S+)$/);
          if (cd) {
            const next = cleanDir(join(cwd, unquote(cd[1])));
            if (next === null) break;
            cwd = next;
            continue;
          }
          out.push({ file, line: c.line, cwd, command: part, env, ...(nonLinux ? { nonLinux: true } : {}) });
        }
      }
    });
  }
  return out;
}

// A test runner run directly, rather than through a package script.
const DIRECT_RUNNER = /\b(pytest|vitest|jest|mocha|ava|tap|tox|nox|phpunit|rspec|uvu|jasmine|karma)\b|\b(go|cargo|dotnet|mix)\s+test\b|\bnode\s+--test\b|\bpython3?\s+-m\s+(pytest|unittest)\b/;
const SCRIPT_CALL = /^(?:corepack\s+)?(?:npm\s+(?:run(?:-script)?\s+)?|pnpm\s+(?:run\s+)?|yarn\s+(?:run\s+)?|bun\s+run\s+)([\w:.-]+)(?:\s|$)/;
const NOT_SCRIPTS = new Set(["install", "i", "ci", "add", "exec", "dlx", "x", "run", "publish", "pack", "link", "version", "audit", "outdated", "why", "list", "ls"]);
const LINKS = /\s*(?:&&|;|\|\|)\s*/;

// The package script a command calls, as `npm test`, `pnpm run test:unit` or `yarn lint` do.
export function scriptCalled(command: string): string | null {
  const m = command.trim().match(SCRIPT_CALL);
  if (!m || NOT_SCRIPTS.has(m[1])) return null;
  return m[1] === "t" ? "test" : m[1];
}

// The script of `scripts` that runs the component's own tests when `name` is called: `name` itself
// when one of its steps runs a test runner, or the one script it calls that does, so a CI step that
// runs format checks, lint and tests in a chain is narrowed to its tests. A step that runs the
// workspace members' scripts (delegates) is never the component's own run. Null when none does.
export function testScriptOf(scripts: Record<string, string>, name: string, delegates: RegExp, depth = 0): string | null {
  const body = scripts[name];
  if (!body || depth > 4 || /no test specified/.test(body)) return null;
  const links = body.split(LINKS).filter((l) => l && !delegates.test(l));
  const own = (l: string) => {
    const s = scriptCalled(l);
    return s !== null && s !== name && scripts[s] !== undefined ? s : null;
  };
  if (links.some((l) => DIRECT_RUNNER.test(l) && !own(l))) return name;
  const reached = [...new Set(links.map(own).filter((s): s is string => s !== null).map((s) => testScriptOf(scripts, s, delegates, depth + 1)).filter((s): s is string => s !== null))];
  return reached.length === 1 ? reached[0] : null;
}

// The test script CI runs for a component in its folder, with the line that runs it. Primary CI
// workflows and hermetic/unit test scripts outrank secondary (e2e, integration, release) ones.
export function ciTestScript(ci: CiCommand[], path: string, scripts: Record<string, string>, delegates: RegExp): { script: string; called: string; source: string } | null {
  const found = ci
    .filter((c) => c.cwd === path && !c.nonLinux)
    .flatMap((c, index) => {
      const called = scriptCalled(c.command);
      const script = called && scripts[called] ? testScriptOf(scripts, called, delegates) : null;
      if (!script) return [];
      return [
        {
          script,
          called: called!,
          source: `${c.file}:${c.line}`,
          rank: workflowRank(c.file),
          nonHermetic: isNonHermeticScript(script) || isNonHermeticScript(called!),
          testNamed: /^test(?:$|[:.-])/.test(script),
          index,
        },
      ];
    })
    .sort((a, b) => a.rank - b.rank || Number(a.nonHermetic) - Number(b.nonHermetic) || Number(!a.testNamed) - Number(!b.testNamed) || a.index - b.index);
  return found[0] ? { script: found[0].script, called: found[0].called, source: found[0].source } : null;
}

// The variables CI sets for the step that runs a component's test command: the step its source line
// names, or a step in the component's folder that calls the same script.
export function ciEnvFor(ci: CiCommand[], path: string, script: string | null, source: string): Record<string, string> {
  const at = source.match(/^(.+):(\d+)$/);
  const step = (at ? ci.find((c) => c.file === at[1] && c.line === Number(at[2]) && c.cwd === path) : undefined) ?? (script ? ci.find((c) => c.cwd === path && scriptCalled(c.command) === script) : undefined);
  return step?.env ?? {};
}
