import { join } from "node:path";
import { tmpdir } from "node:os";
import { toolchainFile } from "./languages/rust.ts";
import { VM_DETECT_ENV } from "./proofenv.ts";
import type { Executor } from "./replay.ts";
import type { RunOutcome } from "./run.ts";
import type { BootstrappedTool, ContractCommand, Profile } from "./types.ts";
import { ensureDir, exists, shellQuote } from "./util.ts";

export const AUTO_BOOTSTRAP_ENV = "SA_READINESS_AUTO_BOOTSTRAP";

const UV_INSTALL_URL = "https://astral.sh/uv/install.sh";
const UV_COMMAND_RE = /(?:^|[\s;&|(])(?:env\s+(?:\S+=\S+\s+)*)?uv\s+(?:sync|run|pip|lock|export|tool|python)\b/;
const MISSING_UV_RE = /(?:^|\n)(?:[^\n:]*: line \d+: |[^\n:]*: \d+: |(?:ba)?sh: )?uv: (?:command )?not found\b|\buv\b[^\n]{0,30}\b(?:was |is )?not (?:found|installed|available)\b/i;
const MISSING_PYTHON_VENV_RE = /ensurepip is not\s+available|No module named venv\b/i;
const EDITION_2024_RE = /feature [`'"]edition2024[`'"] is required|the Cargo feature called [`'"]edition2024[`'"]/i;
const CARGO_LOCK_V4_RE = /lock file version [`'"]?4[`'"]? (?:was found, but this version of Cargo does not understand|requires [`'"]?-Znext-lockfile-bump)/i;
const RUST_MSRV_RE = /cannot be built because it requires rustc ([\d.]+) or newer|rustc [\d.]+ is not supported by the following packages?[\s\S]{0,300}?requires rustc ([\d.]+)/i;

const UV_SETUP_HINT = "Preinstall `uv` in `.cursor/environment.json` (for example `curl -LsSf https://astral.sh/uv/install.sh | sh`) so Cloud Agents start warm.";
const VENV_SETUP_HINT = "Install `python3-venv` (for example `apt-get install -y python3-venv`) or `uv` in `.cursor/environment.json` so Python virtual environments work without runtime bootstrapping.";
const RUST_SETUP_HINT = "Pin the Rust toolchain in `rust-toolchain.toml` and preinstall it in `.cursor/environment.json` so Cloud Agents start warm with the required `rustc`.";

// Auto-bootstrap runs ONLY in disposable-VM clean-replay mode (never read-only, never developer
// hosts, never containers, and never when SA_READINESS_VM_DETECT=off or SA_READINESS_AUTO_BOOTSTRAP=off).
export function isAutoBootstrapEnabled(
  ex: Pick<Executor, "where" | "strength" | "unavailable">,
  env: NodeJS.ProcessEnv = process.env,
  tier?: string,
): boolean {
  if (tier === "read-only") return false;
  if (ex.unavailable) return false;
  if (ex.where !== "disposable_vm" || ex.strength !== "clean_replay") return false;
  if (env[VM_DETECT_ENV] === "off") return false;
  const raw = env[AUTO_BOOTSTRAP_ENV]?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return false;
  return true;
}

export function commandRequiresUv(command: string): boolean {
  return UV_COMMAND_RE.test(command);
}

export function componentNeedsUv(
  copyDir: string,
  profile: Profile,
  contract: ContractCommand[],
  components: Set<string>,
): boolean {
  const targeted = profile.components.filter((c) => c.assessed && (components.size === 0 || components.has(c.id)));
  const hasPython = targeted.some((c) => c.language === "py");
  for (const c of targeted) {
    if (c.packageManager === "uv" || c.stack === "uv" || c.stack === "uv-workspace") return true;
    if (c.language === "py" && exists(join(copyDir, c.path, "uv.lock"))) return true;
  }
  if (hasPython && exists(join(copyDir, "uv.lock"))) return true;
  return contract.some(
    (cmd) =>
      (cmd.component === "*" || components.size === 0 || components.has(cmd.component)) &&
      cmd.kind !== "doctor" &&
      commandRequiresUv(cmd.command),
  );
}

export function isMissingUvError(output: string): boolean {
  return MISSING_UV_RE.test(output);
}

export function isMissingPythonVenvError(output: string): boolean {
  return MISSING_PYTHON_VENV_RE.test(output);
}

// Rewrites a direct `python3 -m venv [flags] <dir>` command to `uv venv` when `ensurepip` is
// absent on a bare disposable VM, clearing any half-created directory left behind by the failed run.
export function rewritePythonVenvToUv(command: string): string | null {
  if (/\buv\s+venv\b/.test(command)) return command;
  const re = /\bpython(?:3(?:\.\d+)?)?\s+-m\s+venv\b((?:\s+--[a-z-]+)*)\s+([^\s;&|)]+)/;
  const m = command.match(re);
  if (!m) return null;
  const flags = m[1] ?? "";
  const dir = m[2];
  const withoutPip = /\b--without-pip\b/.test(flags);
  const keptFlags = flags
    .split(/\s+/)
    .filter((f) => f === "--system-site-packages")
    .join(" ");
  const uvFlags = ["--clear", ...(withoutPip ? [] : ["--seed"]), ...(keptFlags ? [keptFlags] : [])].join(" ");
  return command.replace(re, `(rm -rf ${dir} && uv venv ${uvFlags} ${dir})`);
}

export function outdatedRustReason(output: string): string | null {
  if (EDITION_2024_RE.test(output)) {
    const req = output.match(/requires rustc ([\d.]+)/i)?.[1];
    return `VM rustc was too old for Cargo edition2024 (requires rustc ${req ?? "1.85"}+); installed rustup stable toolchain`;
  }
  if (CARGO_LOCK_V4_RE.test(output)) {
    return "VM cargo was too old for Cargo.lock version 4; installed rustup stable toolchain";
  }
  const msrv = output.match(RUST_MSRV_RE);
  if (msrv) {
    const req = msrv[1] ?? msrv[2];
    return `VM rustc was too old for crate MSRV (requires rustc ${req}+); installed rustup stable toolchain`;
  }
  return null;
}

export interface VmBootstrapDeps {
  env?: NodeJS.ProcessEnv;
  tier?: string;
  log?: (s: string) => void;
  now?: () => number;
  onRecord?: (entry: BootstrappedTool) => void;
  // Injectable command runner for deterministic offline tests; defaults to executing inside `ex`.
  run?: (ex: Executor, command: string, timeoutSec: number) => Promise<RunOutcome>;
  hasToolchainFile?: (tree: string, cwd: string) => boolean;
}

export interface BootstrapRecovery {
  retryCommand: string;
  note: string;
}

export class DisposableVmBootstrapper {
  private readonly env: NodeJS.ProcessEnv;
  private readonly tier?: string;
  private readonly log: (s: string) => void;
  private readonly now: () => number;
  private readonly onRecord?: (entry: BootstrappedTool) => void;
  private readonly runCmd: (ex: Executor, command: string, timeoutSec: number) => Promise<RunOutcome>;
  private readonly hasToolchainFile: (tree: string, cwd: string) => boolean;
  private readonly attempted = new Set<string>();
  readonly records: BootstrappedTool[] = [];

  constructor(deps: VmBootstrapDeps = {}) {
    this.env = deps.env ?? process.env;
    this.tier = deps.tier;
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? (() => Date.now());
    this.onRecord = deps.onRecord;
    this.runCmd = deps.run ?? ((ex, command, timeoutSec) => ex.exec(command, ".", timeoutSec, { registry: true }));
    this.hasToolchainFile = deps.hasToolchainFile ?? ((tree, cwd) => toolchainFile(tree, cwd) !== null);
  }

  enabled(ex: Executor, allowOffline = false): boolean {
    if (!isAutoBootstrapEnabled(ex, this.env, this.tier)) return false;
    if (!allowOffline && ex.networkOff === true) return false;
    return true;
  }

  private record(entry: BootstrappedTool): void {
    this.records.push(entry);
    this.onRecord?.(entry);
    const sec = Math.max(1, Math.round(entry.durationMs / 1000));
    this.log(`  bootstrap ${entry.tool} (${sec}s): ${entry.reason}`);
  }

  private uvBinDir(ex: Executor): string {
    if (ex.homeDir) {
      const dir = join(ex.homeDir, "bin");
      ensureDir(dir);
      return dir;
    }
    const dir = join(tmpdir(), "readiness-uv-bin");
    ensureDir(dir);
    return dir;
  }

  async ensureProactive(
    ex: Executor,
    copyDir: string,
    profile: Profile,
    contract: ContractCommand[],
    components: Set<string>,
  ): Promise<void> {
    if (!this.enabled(ex)) return;
    if (componentNeedsUv(copyDir, profile, contract, components)) {
      await this.ensureUv(ex, "Python component requires `uv` (`uv.lock` or `uv` command) and `uv` was not on PATH on this disposable VM");
    }
  }

  async ensureUv(ex: Executor, reason: string, opts: { record?: boolean } = {}): Promise<{ ok: boolean; installed: boolean; durationMs: number }> {
    if (!this.enabled(ex)) return { ok: false, installed: false, durationMs: 0 };
    const probe = await this.runCmd(ex, "command -v uv >/dev/null 2>&1", 10);
    if (probe.exitCode === 0 && !probe.timedOut) return { ok: true, installed: false, durationMs: 0 };
    if (this.attempted.has("uv")) return { ok: false, installed: false, durationMs: 0 };
    this.attempted.add("uv");

    const started = this.now();
    const binDir = this.uvBinDir(ex);
    const installCmd = `(command -v curl >/dev/null 2>&1 && curl -LsSf ${UV_INSTALL_URL} || wget -qO- ${UV_INSTALL_URL}) | env UV_UNMANAGED_INSTALL=${shellQuote(binDir)} INSTALLER_NO_MODIFY_PATH=1 sh`;
    const installRes = await this.runCmd(ex, installCmd, 120);
    if (installRes.exitCode !== 0 || installRes.timedOut) {
      this.log(`  bootstrap uv failed (${installRes.timedOut ? "timed out" : `exit ${installRes.exitCode ?? "null"}`}): proceeding without uv`);
      return { ok: false, installed: false, durationMs: 0 };
    }
    ex.prependPath?.(binDir);
    const verify = await this.runCmd(ex, "uv --version", 15);
    if (verify.exitCode !== 0 || verify.timedOut) {
      this.log("  bootstrap uv verification failed: uv is still not executable on PATH");
      return { ok: false, installed: false, durationMs: 0 };
    }
    const durationMs = Math.max(0, this.now() - started || installRes.durationMs);
    if (opts.record !== false) {
      this.record({
        tool: "uv",
        reason,
        durationMs,
        setupHint: UV_SETUP_HINT,
        method: "uv-unmanaged-install",
      });
    }
    return { ok: true, installed: true, durationMs };
  }

  private async recoverPythonVenv(ex: Executor, cmd: ContractCommand): Promise<BootstrapRecovery | null> {
    if (!this.enabled(ex)) return null;
    if (this.attempted.has("python3-venv")) return null;
    this.attempted.add("python3-venv");

    const rewritten = rewritePythonVenvToUv(cmd.command);
    if (rewritten) {
      const uvRes = await this.ensureUv(ex, "python3 -m venv failed (ensurepip unavailable); bootstrapped uv for uv venv fallback", { record: false });
      if (uvRes.ok) {
        this.record({
          tool: "python3-venv",
          reason: uvRes.installed
            ? "python3 -m venv failed (ensurepip unavailable); bootstrapped uv and recovered using uv venv"
            : "python3 -m venv failed (ensurepip unavailable); recovered using uv venv",
          durationMs: uvRes.durationMs,
          setupHint: VENV_SETUP_HINT,
          method: "uv-venv",
        });
        return { retryCommand: rewritten, note: "recovered missing python3-venv via uv venv on disposable VM" };
      }
    }

    if (ex.allowSudo) {
      const hasApt = await this.runCmd(ex, "command -v apt-get >/dev/null 2>&1", 10);
      if (hasApt.exitCode === 0 && !hasApt.timedOut) {
        const aptStart = this.now();
        const aptRes = await this.runCmd(
          ex,
          "sudo -n apt-get update -qq && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-venv",
          120,
        );
        if (aptRes.exitCode === 0 && !aptRes.timedOut) {
          const durationMs = Math.max(0, this.now() - aptStart || aptRes.durationMs);
          this.record({
            tool: "python3-venv",
            reason: "python3 -m venv failed (ensurepip unavailable); installed python3-venv via apt-get",
            durationMs,
            setupHint: VENV_SETUP_HINT,
            method: "apt-get",
          });
          return { retryCommand: cmd.command, note: "auto-installed python3-venv via apt-get on disposable VM and retried" };
        }
        this.log(`  bootstrap python3-venv via apt-get failed (${aptRes.timedOut ? "timed out" : `exit ${aptRes.exitCode ?? "null"}`})`);
      }
    }
    return null;
  }

  private async recoverOutdatedRust(
    ex: Executor,
    cmd: ContractCommand,
    reason: string,
    tree: string,
    contract: ContractCommand[],
  ): Promise<BootstrapRecovery | null> {
    if (!this.enabled(ex, true)) return null;
    // Respect repos that already pin a toolchain via rust-toolchain.toml / rust-toolchain.
    if (this.hasToolchainFile(tree, cmd.cwd)) return null;
    if (this.attempted.has("rustc-stable")) return null;
    this.attempted.add("rustc-stable");

    const wasOffline = ex.networkOff === true;
    if (wasOffline) {
      if (!ex.online?.()) return null;
    }
    try {
      const hasRustup = await this.runCmd(ex, "command -v rustup >/dev/null 2>&1", 10);
      if (hasRustup.exitCode !== 0 || hasRustup.timedOut) return null;

      const started = this.now();
      const installRes = await this.runCmd(ex, "rustup toolchain install stable --profile minimal --no-self-update", 180);
      if (installRes.exitCode !== 0 || installRes.timedOut) {
        this.log(`  bootstrap rustc stable failed (${installRes.timedOut ? "timed out" : `exit ${installRes.exitCode ?? "null"}`})`);
        return null;
      }

      const needsClippy = contract.some(
        (c) => (c.component === cmd.component || c.component === "*") && /\bcargo\b[^\n]*\bclippy\b/.test(c.command),
      );
      if (needsClippy) {
        await this.runCmd(ex, "rustup component add clippy --toolchain stable", 60);
      }

      ex.setEnv?.({ RUSTUP_TOOLCHAIN: "stable" });
      const durationMs = Math.max(0, this.now() - started || installRes.durationMs);
      this.record({
        tool: "rustc (stable via rustup)",
        reason,
        durationMs,
        setupHint: RUST_SETUP_HINT,
        method: "rustup-stable",
      });
      return { retryCommand: cmd.command, note: "auto-installed rustup stable toolchain on disposable VM and retried with RUSTUP_TOOLCHAIN=stable" };
    } finally {
      if (wasOffline) ex.offline();
    }
  }

  async recoverCommandFailure(
    ex: Executor,
    cmd: ContractCommand,
    out: RunOutcome,
    tree: string,
    contract: ContractCommand[],
  ): Promise<BootstrapRecovery | null> {
    if (out.exitCode === 0 || out.timedOut) return null;

    if (cmd.kind === "install" && this.enabled(ex) && isMissingPythonVenvError(out.output)) {
      return this.recoverPythonVenv(ex, cmd);
    }

    if ((cmd.kind === "install" || cmd.kind === "build" || cmd.kind === "lint") && this.enabled(ex) && isMissingUvError(out.output)) {
      const res = await this.ensureUv(ex, `${cmd.kind} command needed \`uv\` and \`uv\` was not on PATH on this disposable VM`);
      if (res.ok) return { retryCommand: cmd.command, note: "auto-bootstrapped uv on disposable VM and retried" };
      return null;
    }

    if (cmd.kind === "install" || cmd.kind === "build" || cmd.kind === "lint" || cmd.kind === "typecheck" || cmd.kind === "test") {
      const rustReason = outdatedRustReason(out.output);
      if (rustReason) return this.recoverOutdatedRust(ex, cmd, rustReason, tree, contract);
    }

    return null;
  }
}
