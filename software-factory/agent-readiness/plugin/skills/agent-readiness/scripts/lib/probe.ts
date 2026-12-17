import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { dockerAvailable } from "./container.ts";
import { SKIP_SEGMENT } from "./discover/inventory.ts";
import { classifyMachine } from "./proofenv.ts";
import { budgetFloors } from "./replay.ts";
import type { Rubric } from "./rubric.ts";
import { capCutFolders, capCutReason } from "./scope.ts";
import type { Audit } from "./types.ts";
import { git, windowStart } from "./util.ts";
import { repoName } from "./workspace.ts";

export const PROBE_SCHEMA = "agent-readiness/probe@1";

export type ProbeRecommendation = "full_repo" | "recommend_scope" | "env_setup_likely" | "unsupported_majority";

export interface ScopeCandidate {
  path: string;
  changeShare: number;
  manifests: number;
  stacks: string[];
  supported: boolean;
}

export interface ProbeEnvSignals {
  hasEnvironmentJson: boolean;
  hasDockerfile: boolean;
  hasCompose: boolean;
  nativeDepHints: string[];
  privateRegistryHints: string[];
  bazel: boolean;
  unsupportedStacks: string[];
  agentPrHistory: string | null;
  machine: {
    verdict: "detected" | "unclear" | "host";
    kind: string | null;
    label: string | null;
    dockerAvailable: boolean;
  };
}

export interface ProbeReport {
  schema: typeof PROBE_SCHEMA;
  repo: {
    name: string;
    commit: string | null;
    trackedFiles: number;
    gitObjectsMb: number;
    shallow: boolean;
    submodules: number;
    lfsPointers: boolean;
    dirtyTree: boolean;
  };
  recommendation: ProbeRecommendation;
  reasons: string[];
  scopeCandidates: ScopeCandidate[];
  envSignals: ProbeEnvSignals;
  durationMs: number;
}

export interface ProbeOptions {
  checkDocker?: boolean;
  maxLogCommits?: number;
}

export type ScanAdvisoryAction = "reinit_scope" | "narrow_component";

export interface ScanAdvisory {
  action: ScanAdvisoryAction;
  reasons: string[];
  suggestedScopes: string[];
  suggestedComponents: string[];
  budgetMinutes: {
    estimatedTotal: number;
    totalLimit: number;
    componentLimit: number;
  };
}

const SCOPE_FILE_THRESHOLD = 50_000;
const SCOPE_MANIFEST_THRESHOLD = 10;
const SCOPE_GIT_OBJECTS_MB_THRESHOLD = 1024;
const UNSUPPORTED_SIBLING_RATIO = 0.25;
const UNSUPPORTED_MAJORITY_RATIO = 0.7;

const MONOREPO_CONTAINERS = new Set([
  "apps",
  "services",
  "packages",
  "libs",
  "modules",
  "crates",
  "cmd",
  "backend",
  "frontend",
  "clients",
  "workers",
  "tools",
  "projects",
]);

const WORKSPACE_ROOT_FILES = new Set([
  "pnpm-workspace.yaml",
  "turbo.json",
  "nx.json",
  "lerna.json",
  "go.work",
]);

const PRIVATE_REGISTRY_FILES = new Set([
  ".npmrc",
  ".yarnrc.yml",
  "pip.conf",
  "uv.toml",
  "nuget.config",
  "settings.xml",
]);

const NATIVE_DEP_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: "apt-get install", re: /\bapt-get\s+(?:-[a-z]+\s+)*install\b/i },
  { label: "apk add", re: /\bapk\s+add\b/i },
  { label: "brew install", re: /\bbrew\s+install\b/i },
  { label: "yum/dnf install", re: /\b(?:yum|dnf)\s+(?:-[a-z]+\s+)*install\b/i },
  { label: "playwright install-deps", re: /\bplaywright\s+install-deps\b/i },
  { label: "native OS packages", re: /\b(?:libpq-dev|libssl-dev|libffi-dev|build-essential|ffmpeg|imagemagick|chromium|google-chrome)\b/i },
];

const PRIVATE_REGISTRY_PATTERNS: readonly RegExp[] = [
  /_authToken\s*=/i,
  /npmAuthToken\s*:/i,
  /npmRegistryServer\s*:\s*["']?https?:\/\/(?!(?:registry\.npmjs\.org|registry\.yarnpkg\.com)\b)/i,
  /registry\s*=\s*https?:\/\/(?!(?:registry\.npmjs\.org|registry\.yarnpkg\.com)\b)/i,
  /extra-index-url\s*[=:]/i,
  /index-url\s*[=:]\s*["']?https?:\/\/(?!pypi\.org\b)/i,
  /packageSourceCredentials/i,
  /<servers>/i,
];

interface ManifestHit {
  dir: string;
  file: string;
  stack: string;
  supported: boolean;
}

// Signs that agents already open PRs here: agent branch names in merges, or agent co-author trailers.
export function agentHistory(repo: string): string | null {
  const r = git(["log", `--since=${windowStart(90)}`, "--format=%s%n%b", "-n", "500"], repo, 1500);
  if (!r.ok) return null;
  const text = r.stdout;
  const branches = text.match(/\b(cursor|codex|claude|copilot|devin)\/[\w./-]+/gi) ?? [];
  const trailers = text.match(/^Co-authored-by: .*(Cursor|Codex|Claude|Copilot|Devin)/gim) ?? [];
  if (branches.length + trailers.length === 0) return null;
  return [
    branches.length ? `${branches.length} agent branch ${branches.length === 1 ? "merge" : "merges"}` : "",
    trailers.length ? `${trailers.length} agent co-author ${trailers.length === 1 ? "trailer" : "trailers"}` : "",
  ]
    .filter(Boolean)
    .join(" and ");
}

function isSkippedDir(dir: string): boolean {
  if (dir === "." || dir === "") return false;
  return dir.split("/").some((seg) => seg === ".agent-readiness" || SKIP_SEGMENT.test(seg));
}

function readSmallFile(fullPath: string, maxBytes = 65_536): string | null {
  try {
    const st = statSync(fullPath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(fullPath, "utf8");
  } catch {
    return null;
  }
}

function parseGitObjectsMb(repo: string): number {
  const r = git(["count-objects", "-v"], repo, 1500);
  if (!r.ok) return 0;
  let totalKb = 0;
  for (const line of r.stdout.split("\n")) {
    const m = /^(?:size|size-pack):\s*(\d+)\s*$/.exec(line.trim());
    if (m) totalKb += Number(m[1]);
  }
  return Math.round(totalKb / 1024);
}

function listTrackedFiles(repo: string): string[] {
  const r = git(["ls-files"], repo, 2000);
  if (r.ok && r.stdout.trim()) {
    return r.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const tree = git(["ls-tree", "-r", "--name-only", "HEAD"], repo, 2000);
  if (!tree.ok) return [];
  return tree.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function classifyManifests(files: string[]): {
  hits: ManifestHit[];
  bazel: boolean;
  workspaceRoots: string[];
  unsupportedStacks: string[];
} {
  const byDir = new Map<string, Set<string>>();
  let bazel = false;
  const workspaceRoots: string[] = [];
  const xcodeDirs = new Set<string>();
  const terraformDirs = new Set<string>();

  for (const f of files) {
    const segments = f.split("/");
    const xcodeIdx = segments.findIndex((s) => /\.(?:xcodeproj|xcworkspace)$/.test(s));
    if (xcodeIdx >= 0) {
      const dir = xcodeIdx === 0 ? "." : segments.slice(0, xcodeIdx).join("/");
      if (!isSkippedDir(dir)) xcodeDirs.add(dir);
      continue;
    }
    const dir = dirname(f);
    if (isSkippedDir(dir)) continue;
    const base = basename(f);
    if (base === "WORKSPACE" || base === "WORKSPACE.bazel" || base === "MODULE.bazel" || base === "BUILD.bazel") {
      bazel = true;
    }
    if (dir === "." && WORKSPACE_ROOT_FILES.has(base)) {
      workspaceRoots.push(base);
    }
    if (base.endsWith(".tf")) {
      terraformDirs.add(dir);
    }
    let set = byDir.get(dir);
    if (!set) {
      set = new Set<string>();
      byDir.set(dir, set);
    }
    set.add(base);
  }

  const hits: ManifestHit[] = [];
  const unsupportedSummary = new Map<string, Set<string>>();
  const recordUnsupported = (stack: string, dir: string) => {
    let dirs = unsupportedSummary.get(stack);
    if (!dirs) {
      dirs = new Set<string>();
      unsupportedSummary.set(stack, dirs);
    }
    dirs.add(dir);
  };

  const rootHasTsConfig = byDir.get(".")?.has("tsconfig.json") ?? false;

  for (const [dir, names] of byDir) {
    const rel = (n: string) => (dir === "." ? n : `${dir}/${n}`);
    const hasAndroid = names.has("AndroidManifest.xml") || [...names].some((n) => n === "build.gradle" || n === "build.gradle.kts") && [...byDir.keys()].some((d) => (d === dir || d.startsWith(`${dir}/`)) && byDir.get(d)?.has("AndroidManifest.xml"));
    if (names.has("package.json")) {
      const stack = names.has("tsconfig.json") || rootHasTsConfig ? "ts" : "js";
      hits.push({ dir, file: rel("package.json"), stack, supported: true });
      continue;
    }
    if (names.has("pyproject.toml")) {
      hits.push({ dir, file: rel("pyproject.toml"), stack: "py", supported: true });
      continue;
    }
    if (names.has("setup.py")) {
      hits.push({ dir, file: rel("setup.py"), stack: "py", supported: true });
      continue;
    }
    if (names.has("requirements.txt") && [...names].some((n) => n.endsWith(".py"))) {
      hits.push({ dir, file: rel("requirements.txt"), stack: "py", supported: true });
      continue;
    }
    if (names.has("go.mod")) {
      hits.push({ dir, file: rel("go.mod"), stack: "go", supported: true });
      continue;
    }
    if (names.has("Cargo.toml")) {
      hits.push({ dir, file: rel("Cargo.toml"), stack: "rust", supported: true });
      continue;
    }
    if (names.has("pom.xml")) {
      hits.push({ dir, file: rel("pom.xml"), stack: "jvm", supported: true });
      continue;
    }
    if (names.has("build.gradle") || names.has("build.gradle.kts")) {
      const gf = names.has("build.gradle.kts") ? "build.gradle.kts" : "build.gradle";
      if (hasAndroid) {
        hits.push({ dir, file: rel(gf), stack: "android", supported: false });
        recordUnsupported("android", dir);
      } else {
        hits.push({ dir, file: rel(gf), stack: "jvm", supported: true });
      }
      continue;
    }
    const dotnet = [...names].find((n) => /\.(?:csproj|fsproj|vbproj|sln)$/.test(n));
    if (dotnet) {
      hits.push({ dir, file: rel(dotnet), stack: "dotnet", supported: true });
      continue;
    }
    if (names.has("Gemfile")) {
      hits.push({ dir, file: rel("Gemfile"), stack: "ruby", supported: true });
      continue;
    }
    if (names.has("composer.json")) {
      hits.push({ dir, file: rel("composer.json"), stack: "php", supported: true });
      continue;
    }
    if (names.has("Package.swift")) {
      hits.push({ dir, file: rel("Package.swift"), stack: "swift", supported: false });
      recordUnsupported("swift", dir);
      continue;
    }
    if (names.has("pubspec.yaml")) {
      hits.push({ dir, file: rel("pubspec.yaml"), stack: "dart", supported: false });
      recordUnsupported("dart", dir);
      continue;
    }
    if (names.has("mix.exs")) {
      hits.push({ dir, file: rel("mix.exs"), stack: "elixir", supported: false });
      recordUnsupported("elixir", dir);
      continue;
    }
    if (names.has("CMakeLists.txt") || names.has("meson.build")) {
      const cf = names.has("CMakeLists.txt") ? "CMakeLists.txt" : "meson.build";
      hits.push({ dir, file: rel(cf), stack: "c/c++", supported: false });
      recordUnsupported("c/c++", dir);
      continue;
    }
    if (names.has("AndroidManifest.xml")) {
      hits.push({ dir, file: rel("AndroidManifest.xml"), stack: "android", supported: false });
      recordUnsupported("android", dir);
      continue;
    }
  }

  for (const dir of xcodeDirs) {
    if (!hits.some((h) => h.dir === dir)) {
      hits.push({ dir, file: dir === "." ? "Xcode project" : `${dir}/Xcode project`, stack: "swift", supported: false });
    }
    recordUnsupported("swift", dir);
  }
  for (const dir of terraformDirs) {
    if (!hits.some((h) => h.dir === dir)) {
      hits.push({ dir, file: dir === "." ? "*.tf" : `${dir}/*.tf`, stack: "terraform", supported: false });
    }
    recordUnsupported("terraform", dir);
  }

  const unsupportedStacks: string[] = [];
  if (bazel) unsupportedStacks.push("bazel");
  for (const [st, dirs] of [...unsupportedSummary.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sample = [...dirs].sort().slice(0, 2).map((d) => (d === "." ? "." : `${d}/`)).join(", ");
    unsupportedStacks.push(`${st} (${sample})`);
  }

  return { hits, bazel, workspaceRoots, unsupportedStacks };
}

function candidateBucketFor(file: string, manifestDirs: string[]): string | null {
  if (!file.includes("/")) return null;
  if (file.startsWith(".agent-readiness/") || file.startsWith(".git/")) return null;
  // Prefer the deepest non-root manifest directory that owns this file.
  for (const dir of manifestDirs) {
    if (file === dir || file.startsWith(`${dir}/`)) return dir;
  }
  const parts = file.split("/");
  if (parts[0].startsWith(".") || SKIP_SEGMENT.test(parts[0])) return null;
  if (MONOREPO_CONTAINERS.has(parts[0]) && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function collectScopeCandidates(repo: string, hits: ManifestHit[], maxLogCommits: number): ScopeCandidate[] {
  const nonRootDirs = [...new Set(hits.filter((h) => h.dir !== ".").map((h) => h.dir))].sort((a, b) => b.length - a.length);
  const touches = new Map<string, number>();
  let totalTouches = 0;

  const logRes = git(["log", `--since=${windowStart(90)}`, "-n", String(maxLogCommits), "--no-merges", "--name-only", "--format="], repo, 1500);
  if (logRes.ok && logRes.stdout) {
    for (const raw of logRes.stdout.split("\n")) {
      const f = raw.trim();
      if (!f) continue;
      const bucket = candidateBucketFor(f, nonRootDirs);
      if (!bucket) continue;
      touches.set(bucket, (touches.get(bucket) ?? 0) + 1);
      totalTouches++;
    }
  }

  const candidatePaths = new Set<string>(nonRootDirs);
  for (const b of touches.keys()) {
    if (nonRootDirs.length === 0 || hits.some((h) => h.dir === b || h.dir.startsWith(`${b}/`))) {
      candidatePaths.add(b);
    }
  }

  // Collapse nested candidates into top-level or 2-level buckets when there are many sub-manifests.
  const grouped = new Map<string, { touches: number; manifests: number; stacks: Set<string>; supportedCount: number; totalCount: number }>();
  const groupKey = (dir: string): string => {
    const parts = dir.split("/");
    if (parts.length >= 2 && MONOREPO_CONTAINERS.has(parts[0])) return `${parts[0]}/${parts[1]}`;
    return parts[0];
  };

  for (const h of hits) {
    if (h.dir === ".") continue;
    const key = groupKey(h.dir);
    const entry = grouped.get(key) ?? { touches: 0, manifests: 0, stacks: new Set<string>(), supportedCount: 0, totalCount: 0 };
    entry.manifests++;
    entry.stacks.add(h.stack);
    entry.totalCount++;
    if (h.supported) entry.supportedCount++;
    grouped.set(key, entry);
  }

  for (const [bucket, count] of touches) {
    const key = groupKey(bucket);
    const entry = grouped.get(key);
    if (entry) {
      entry.touches += count;
    } else if (candidatePaths.has(bucket)) {
      grouped.set(key, { touches: count, manifests: 0, stacks: new Set<string>(), supportedCount: 0, totalCount: 0 });
    }
  }

  return [...grouped.entries()]
    .map(([path, info]) => ({
      path,
      changeShare: totalTouches > 0 ? Math.round((info.touches / totalTouches) * 1000) / 1000 : 0,
      manifests: info.manifests,
      stacks: [...info.stacks].sort(),
      supported: info.totalCount > 0 ? info.supportedCount > 0 : true,
    }))
    .sort((a, b) => Number(b.supported) - Number(a.supported) || b.changeShare - a.changeShare || b.manifests - a.manifests || a.path.localeCompare(b.path))
    .slice(0, 5);
}

function collectEnvSignals(repo: string, files: string[], bazel: boolean, unsupportedStacks: string[], checkDocker: boolean): ProbeEnvSignals {
  const hasEnvironmentJson = existsSync(join(repo, ".cursor", "environment.json"));
  const hasDockerfile = files.some((f) => /(?:^|\/)Dockerfile(?:\.[^/]+)?$/i.test(f) && f.split("/").length <= 2);
  const hasCompose = files.some((f) => /(?:^|\/)(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i.test(f) && f.split("/").length <= 2);

  const nativeDepHints: string[] = [];
  const nativeScanFiles = files
    .filter((f) => /(?:^|\/)Dockerfile(?:\.[^/]+)?$/i.test(f) || /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f) || /^\.buildkite\/[^/]+\.ya?ml$/i.test(f) || f === ".cursor/Dockerfile")
    .slice(0, 8);
  for (const rel of nativeScanFiles) {
    const content = readSmallFile(join(repo, rel));
    if (!content) continue;
    for (const pat of NATIVE_DEP_PATTERNS) {
      if (pat.re.test(content)) {
        nativeDepHints.push(`${pat.label} in ${rel}`);
        break;
      }
    }
  }

  const privateRegistryHints: string[] = [];
  const registryFiles = files.filter((f) => PRIVATE_REGISTRY_FILES.has(basename(f).toLowerCase()) || f === ".cargo/config.toml").slice(0, 8);
  for (const rel of registryFiles) {
    const content = readSmallFile(join(repo, rel), 32_768);
    if (!content) continue;
    if (PRIVATE_REGISTRY_PATTERNS.some((re) => re.test(content))) {
      privateRegistryHints.push(rel);
    }
  }

  const verdict = classifyMachine();
  const machine = {
    verdict: (verdict === null ? "host" : verdict.outcome) as "detected" | "unclear" | "host",
    kind: verdict?.outcome === "detected" ? verdict.vm.kind : null,
    label: verdict?.outcome === "detected" ? verdict.vm.label : null,
    dockerAvailable: checkDocker ? dockerAvailable(1000) : false,
  };

  return {
    hasEnvironmentJson,
    hasDockerfile,
    hasCompose,
    nativeDepHints,
    privateRegistryHints,
    bazel,
    unsupportedStacks,
    agentPrHistory: agentHistory(repo),
    machine,
  };
}

export function probeRepo(repo: string, opts: ProbeOptions = {}): ProbeReport {
  const started = Date.now();
  const maxLogCommits = opts.maxLogCommits ?? 500;
  const headRes = git(["rev-parse", "HEAD"], repo, 1500);
  const commit = headRes.ok ? headRes.stdout.trim() : null;
  const files = listTrackedFiles(repo);
  const gitObjectsMb = parseGitObjectsMb(repo);
  const shallow = git(["rev-parse", "--is-shallow-repository"], repo, 1000).stdout.trim() === "true";
  const dirtyTree = Boolean(git(["status", "--porcelain", "--untracked-files=no"], repo, 1500).stdout.trim());
  const gitmodulesText = readSmallFile(join(repo, ".gitmodules"), 65_536) ?? "";
  const submodules = (gitmodulesText.match(/^\[submodule\s+/gm) ?? []).length;
  const gitattributesText = readSmallFile(join(repo, ".gitattributes"), 65_536) ?? "";
  const lfsPointers = /\bfilter=lfs\b/.test(gitattributesText);

  const { hits, bazel, unsupportedStacks } = classifyManifests(files);
  const scopeCandidates = collectScopeCandidates(repo, hits, maxLogCommits);
  const envSignals = collectEnvSignals(repo, files, bazel, unsupportedStacks, opts.checkDocker !== false);

  const supportedCount = hits.filter((h) => h.supported).length;
  const unsupportedCount = hits.filter((h) => !h.supported).length;
  const totalManifests = hits.length;
  const reasons: string[] = [];
  let recommendation: ProbeRecommendation = "full_repo";

  const unsupportedMajority =
    (totalManifests > 0 && unsupportedCount / totalManifests > UNSUPPORTED_MAJORITY_RATIO) ||
    (bazel && supportedCount === 0);

  if (unsupportedMajority) {
    recommendation = "unsupported_majority";
    if (bazel && supportedCount === 0) {
      reasons.push("Bazel root build detected with no supported language package manifests");
    }
    if (unsupportedCount > 0) {
      reasons.push(`${unsupportedCount} of ${totalManifests} detected manifests are outside the supported tier (${unsupportedStacks.join(", ")})`);
    }
  } else {
    const scopeTriggers: string[] = [];
    if (totalManifests > SCOPE_MANIFEST_THRESHOLD) {
      scopeTriggers.push(`${totalManifests} package manifests found (exceeds the ${SCOPE_MANIFEST_THRESHOLD}-component full-repo assessment cap)`);
    }
    if (files.length > SCOPE_FILE_THRESHOLD) {
      scopeTriggers.push(`${files.length.toLocaleString("en-US")} tracked files (scoping reduces scan and replay time)`);
    }
    if (gitObjectsMb > SCOPE_GIT_OBJECTS_MB_THRESHOLD) {
      scopeTriggers.push(`repository git objects are ${gitObjectsMb.toLocaleString("en-US")} MB (large checkout)`);
    }
    if (totalManifests >= 3 && unsupportedCount / totalManifests >= UNSUPPORTED_SIBLING_RATIO) {
      scopeTriggers.push(`${unsupportedCount} of ${totalManifests} manifests are unsupported sibling stacks (${unsupportedStacks.join(", ")})`);
    }

    if (scopeTriggers.length > 0) {
      recommendation = "recommend_scope";
      reasons.push(...scopeTriggers);
    } else if (
      totalManifests <= 2 &&
      !envSignals.hasEnvironmentJson &&
      (envSignals.nativeDepHints.length > 0 || envSignals.hasDockerfile || envSignals.privateRegistryHints.length > 0)
    ) {
      recommendation = "env_setup_likely";
      if (envSignals.nativeDepHints.length > 0) {
        reasons.push(`native OS dependency setup detected (${envSignals.nativeDepHints.slice(0, 2).join("; ")}) without .cursor/environment.json`);
      }
      if (envSignals.hasDockerfile) {
        reasons.push("custom Dockerfile found without .cursor/environment.json");
      }
      if (envSignals.privateRegistryHints.length > 0) {
        reasons.push(`private registry configuration detected (${envSignals.privateRegistryHints.join(", ")})`);
      }
    } else {
      recommendation = "full_repo";
      reasons.push(
        totalManifests <= 1
          ? `single-component repository with ${files.length.toLocaleString("en-US")} tracked files`
          : `${totalManifests} manifests and ${files.length.toLocaleString("en-US")} tracked files fit cleanly inside a full-repo audit`,
      );
    }
  }

  return {
    schema: PROBE_SCHEMA,
    repo: {
      name: repoName(repo),
      commit,
      trackedFiles: files.length,
      gitObjectsMb,
      shallow,
      submodules,
      lfsPointers,
      dirtyTree,
    },
    recommendation,
    reasons,
    scopeCandidates,
    envSignals,
    durationMs: Date.now() - started,
  };
}

export function formatProbeReport(r: ProbeReport): string {
  const lines: string[] = [
    `Probe: ${r.repo.name} (${r.repo.trackedFiles.toLocaleString("en-US")} tracked files, ${r.repo.gitObjectsMb} MB git objects, ${r.durationMs} ms)`,
    `Recommendation: ${r.recommendation}`,
  ];
  for (const reason of r.reasons) lines.push(`  - ${reason}`);
  if (r.scopeCandidates.length > 0) {
    lines.push("Scope candidates:");
    for (const c of r.scopeCandidates) {
      const pct = Math.round(c.changeShare * 100);
      const stacks = c.stacks.length ? c.stacks.join(",") : "unknown";
      lines.push(`  - ${c.path} (${pct}% of recent changes, ${c.manifests} ${c.manifests === 1 ? "manifest" : "manifests"}, ${stacks}${c.supported ? "" : ", unsupported"})`);
    }
  }
  const envBits: string[] = [];
  if (r.envSignals.hasEnvironmentJson) envBits.push(".cursor/environment.json present");
  if (r.envSignals.hasDockerfile) envBits.push("Dockerfile present");
  if (r.envSignals.hasCompose) envBits.push("Compose present");
  if (r.envSignals.privateRegistryHints.length) envBits.push(`registry config: ${r.envSignals.privateRegistryHints.join(", ")}`);
  if (r.envSignals.nativeDepHints.length) envBits.push(`native deps: ${r.envSignals.nativeDepHints.join("; ")}`);
  if (r.envSignals.agentPrHistory) envBits.push(`agent PRs: ${r.envSignals.agentPrHistory}`);
  envBits.push(`machine: ${r.envSignals.machine.label ?? r.envSignals.machine.verdict}, docker: ${r.envSignals.machine.dockerAvailable ? "available" : "unavailable"}`);
  lines.push(`Environment: ${envBits.join("; ")}`);
  return lines.join("\n");
}

export function computeScanAdvisory(audit: Audit, rubric: Rubric): ScanAdvisory | null {
  const profile = audit.profile;
  if (!profile) return null;

  const reasons: string[] = [];
  let needsReinitScope = false;
  let needsNarrowComponent = false;

  const cap = profile.scope?.fileCap ?? null;
  if (cap) {
    needsReinitScope = true;
    const cut = capCutFolders(audit);
    reasons.push(
      cut.length
        ? `file scan stopped at ${cap.toLocaleString("en-US")} files before listing all of ${cut.slice(0, 4).join(", ")}`
        : `file scan stopped at its ${cap.toLocaleString("en-US")}-file cap`,
    );
  }

  const maxAssessedDropped = profile.components.filter(
    (c) => !c.assessed && Boolean(c.notAssessedReason?.includes("most active components")),
  );
  if (maxAssessedDropped.length > 0) {
    needsReinitScope = true;
    reasons.push(`${maxAssessedDropped.length} supported ${maxAssessedDropped.length === 1 ? "component was" : "components were"} omitted by the ${rubric.components.maxAssessed}-component cap`);
  }

  const assessed = profile.components.filter((c) => c.assessed);
  const capReason = cap ? capCutReason(cap) : null;
  const alreadyScoped = Boolean(profile.scope?.scopePath || profile.scope?.scopePaths?.length);
  const unsupportedSiblings = profile.components.filter(
    (c) =>
      !c.assessed &&
      Boolean(c.notAssessedReason) &&
      c.notAssessedReason !== capReason &&
      !c.notAssessedReason!.includes("most active components"),
  );
  const unsupportedShare = unsupportedSiblings.reduce((sum, c) => sum + c.changeShare, 0);
  if (!alreadyScoped && assessed.length > 0 && unsupportedSiblings.length > 0 && unsupportedShare >= UNSUPPORTED_SIBLING_RATIO) {
    needsReinitScope = true;
    reasons.push(`unsupported sibling components account for ${Math.round(unsupportedShare * 100)}% of recent changes`);
  }

  const floors = budgetFloors(profile);
  const estimatedTotal = assessed.reduce(
    (sum, c) => sum + Math.max(rubric.budgets.componentMinutes, floors[c.id] ?? 0),
    0,
  );
  if (assessed.length > 1 && estimatedTotal > rubric.budgets.totalMinutes) {
    needsNarrowComponent = true;
    reasons.push(
      `estimated replay budget across ${assessed.length} assessed components (${estimatedTotal} min) exceeds the ${rubric.budgets.totalMinutes}-minute total budget`,
    );
  }

  if (!needsReinitScope && !needsNarrowComponent) return null;

  const scopePool = [
    ...assessed.filter((c) => c.path !== ".").map((c) => ({ path: c.path, share: c.changeShare })),
    ...maxAssessedDropped.filter((c) => c.path !== ".").map((c) => ({ path: c.path, share: c.changeShare })),
    ...capCutFolders(audit).map((path) => ({ path, share: 0 })),
  ].sort((a, b) => b.share - a.share || a.path.localeCompare(b.path));
  const suggestedScopes = [...new Set(scopePool.map((x) => x.path))].slice(0, 5);
  const suggestedComponents = [...assessed]
    .sort((a, b) => b.changeShare - a.changeShare || a.id.localeCompare(b.id))
    .map((c) => c.id)
    .slice(0, 5);

  return {
    action: needsReinitScope ? "reinit_scope" : "narrow_component",
    reasons,
    suggestedScopes,
    suggestedComponents,
    budgetMinutes: {
      estimatedTotal,
      totalLimit: rubric.budgets.totalMinutes,
      componentLimit: rubric.budgets.componentMinutes,
    },
  };
}

export function formatScanAdvisory(advisory: ScanAdvisory): string {
  const heading =
    advisory.action === "reinit_scope"
      ? "Advisory: consider re-running `readiness init --force --scope <path>` before `readiness replay`"
      : "Advisory: consider narrowing replay with `readiness replay --component <id>`";
  const lines = [heading];
  for (const r of advisory.reasons) lines.push(`  - ${r}`);
  if (advisory.action === "reinit_scope" && advisory.suggestedScopes.length > 0) {
    lines.push(`  Suggested scopes: ${advisory.suggestedScopes.join(", ")}`);
  }
  if (advisory.suggestedComponents.length > 0) {
    lines.push(`  Suggested components: ${advisory.suggestedComponents.join(", ")}`);
  }
  return lines.join("\n");
}
