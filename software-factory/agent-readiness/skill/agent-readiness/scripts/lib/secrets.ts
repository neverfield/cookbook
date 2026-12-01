import type { SecretClass } from "./types.ts";
import { rustTestLines } from "./languages/rust.ts";
import { ASSIGNMENT, ENV_ASSIGNMENT, ENV_PLACEHOLDER, EXAMPLE_KEYS, LOCAL_HOST, PATTERNS, PLACEHOLDER, TOKEN_PLACEHOLDER, URL_CREDENTIAL, URL_PLACEHOLDER, describesItself, envSecret, placeholderValue, shannonEntropy } from "./redact.ts";

// Findings become advice, so they are precision-biased: redact.ts hides anything that might be a
// secret, and this file decides which of those are worth a reader's action.
//
// provider_token: a value in a vendor's own token shape (AWS, GitHub, Stripe, ...).
// private_key: a PEM private key header.
// url_credential: a literal password in a URL for a host on a real domain.
// generic_assignment: a long value assigned to a name that sounds secret. Public client keys the app
// ships on purpose, test values and placeholders all look like this, so on its own it proves nothing.
export const SECRET_CLASSES: readonly SecretClass[] = ["provider_token", "private_key", "url_credential", "generic_assignment"];

export interface SecretHit {
  type: string;
  class: SecretClass;
  line: number;
  // A key vendors publish in their docs as an example, such as AWS's documented access key. It is
  // still redacted from output; whether it blocks is the static check's decision.
  example?: boolean;
  // For a generic assignment: the name the value is assigned to, and the value's length. The value
  // itself is never kept.
  name?: string;
  length?: number;
  // For a URL credential: the host is a private or reserved address.
  privateHost?: boolean;
}

// How many patterns the scan tries, for the safety condition's statement of what it covered.
export const SECRET_PATTERN_COUNT = PATTERNS.length + 3;

// A template slot standing in for a URL's user, password or host: `{user}`, `{0}`, `{{ password }}`,
// `%(password)s`, `%s`, `${PASS}`, `$(PASS)`, `$PASS`, `<password>`, `%PASS%`. Unanchored `$VAR`
// matches only ALL_CAPS env vars so a real password like `my$ecretPass123` is still flagged; `%d`
// requires a non-hex follow so URL percent-encoding (`%d0`) is not confused with a format verb.
const TEMPLATE_SLOT = /\{[^{}]*\}|%\([\w.]+\)[sdr]|%(?:\d+\$)?(?:[svq]|d(?![0-9a-fA-F]))|\$\{[^}]*\}|\$\([^)]*\)|^\$[A-Za-z_]\w*$|(?<![A-Za-z0-9])\$[A-Z][A-Z0-9_]{1,}(?![a-z])|<[^>]*>|%[A-Za-z_][\w.-]*%/;

// Schemes that never carry URL login credentials (or use `a:b@c` for digests/versions/paths).
const NON_CREDENTIAL_SCHEME = /^(?:file|data|blob|about|javascript|mailto|tel|urn|oci|docker|pkg|nix|cargo|crate|chrome|chrome-extension|moz-extension|vscode|view-source)$/i;

// Regex metacharacters in a URL-matching regex literal (`r"https://([^:]+):([^\s@]+)@([a-z0-9.-]+)"`).
const REGEX_SYNTAX = /\\[sSwWdDbB]|\[\^|\(\?:|\(\?P</;

// An address no machine outside its own network reaches: RFC 1918, link-local and unique-local.
const PRIVATE_HOST = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[f[cd][0-9a-f:]*\])$/i;

const IPV4_HOST = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_HOST = /^\[[0-9a-f:]+\]$/i;
const DNS_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i;

function isValidHost(host: string): boolean {
  if (IPV4_HOST.test(host)) return host.split(".").every((o) => Number(o) <= 255);
  return IPV6_HOST.test(host) || DNS_HOST.test(host);
}

// "real": a literal password for a host on a real domain. "private": the same for a private
// address, listed for review. null: a placeholder, a template, non-URL syntax or a local host.
function urlCredential(head: string, password: string, rest: string): "real" | "private" | null {
  const scheme = head.slice(0, head.indexOf("://"));
  if (NON_CREDENTIAL_SCHEME.test(scheme)) return null;
  const user = head.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/:$/, "");
  let authority = rest.slice(1).split(/[?#]/)[0].replace(/[.,;:)}>]+$/, "");
  if (!authority.startsWith("[")) authority = authority.replace(/\]+$/, "");
  const host = authority.replace(/:(?:\d+|\$\w+|\$\{[^}]*\}|\{[^{}]*\}|<[^>]*>|%[a-zA-Z0-9_]+%|%\w)$/, "");
  if ([user, password, authority].some((s) => TEMPLATE_SLOT.test(s))) return null;
  if (REGEX_SYNTAX.test(user) || REGEX_SYNTAX.test(password)) return null;
  // A port followed by a delimiter (`https://localhost:3000,admin@acme.io`) bridges two tokens.
  if (/^\d{1,5}[,;)\]}]/.test(password)) return null;
  if (/^(.)\1+$/.test(password) || /^[•*x._-]+$/i.test(password) || /^(?:12345678|01234567)/.test(password)) return null;
  if (!(password.length >= 8 && password !== user && !URL_PLACEHOLDER.test(password) && !PLACEHOLDER.test(password) && !ENV_PLACEHOLDER.test(password) && !describesItself(password))) return null;
  if (LOCAL_HOST.test(host) || !isValidHost(host)) return null;
  return PRIVATE_HOST.test(host) ? "private" : "real";
}

// Vendor-shaped tokens that are clearly documentation/placeholder values rather than live secrets.
function isExampleToken(type: string, value: string): boolean {
  if (EXAMPLE_KEYS.has(value)) return true;
  if (type === "Private key") return false;
  if (type === "AWS access key") {
    const body = value.slice(4);
    return /EXAMPLE|PLACEHOLDER|SAMPLE|YOURKEY|YOURACCESS/.test(body) || /^([0-9A-Z])\1{15}$/.test(body) || /^(?:1234567890|0123456789)/.test(body);
  }
  if (type === "Slack token") {
    const tail = value.slice(value.lastIndexOf("-") + 1);
    return /^[0xX]+$/.test(tail) || /^(\d)\1+$/.test(tail) || TOKEN_PLACEHOLDER.test(tail);
  }
  const body = value.replace(/^(?:gh[pousr]_|github_pat_|[sr]k_live_|crsr_|npm_|sk-(?:(?:proj|svcacct|admin|None|ant-api\d\d)-)?)/, "");
  return /^(?:[0xX_]+|(\d)\1+)$/.test(body) || TOKEN_PLACEHOLDER.test(body);
}

export function scanText(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    let specific = false;
    for (const p of PATTERNS) {
      p.re.lastIndex = 0;
      const m = (line.match(p.re) ?? []).filter((v) => !p.keyShaped || p.keyShaped(v));
      if (m.length) {
        hits.push({ type: p.type, class: p.type === "Private key" ? "private_key" : "provider_token", line: i + 1, ...(m.every((v) => isExampleToken(p.type, v)) ? { example: true } : {}) });
        specific = true;
      }
    }
    if (specific) return;
    const generic = (name: string, value: string, example: boolean) => hits.push({ type: "Secret assignment", class: "generic_assignment", line: i + 1, name, length: value.length, ...(example ? { example: true } : {}) });
    ASSIGNMENT.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ASSIGNMENT.exec(line))) {
      if (EXAMPLE_KEYS.has(m[2])) generic(m[1], m[2], true);
      else if (!placeholderValue(m[1], m[2])) generic(m[1], m[2], false);
    }
    if (hits.some((h) => h.line === i + 1)) return;
    ENV_ASSIGNMENT.lastIndex = 0;
    const env = ENV_ASSIGNMENT.exec(line);
    const value = env ? (env[4] ?? env[6]) : "";
    if (env && EXAMPLE_KEYS.has(value)) generic(env[2], value, true);
    else if (env && envSecret(env[2], value)) generic(env[2], value, false);
    URL_CREDENTIAL.lastIndex = 0;
    while ((m = URL_CREDENTIAL.exec(line))) {
      const found = urlCredential(m[1], m[2], m[3]);
      if (found) {
        hits.push({ type: "Connection string with a password", class: "url_credential", line: i + 1, ...(found === "private" ? { privateHost: true } : {}) });
        break;
      }
    }
  });
  return hits;
}

// Values vendors publish in their docs as examples; they appear in many repos and grant nothing.
// Built from parts so this file never holds a value the secret scan matches.
const DOCUMENTED_EXAMPLES = new RegExp(["AKIA" + "IOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCY" + "EXAMPLEKEY"].join("|"));

const PEM_BEGIN_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/;
const PEM_META_HEADER = /^(?:Proc-Type|DEK-Info|Comment|Version):\s*\S/i;

// Strip comment prefixes, quotes, string-concatenation operators and escaped newlines wrapping one
// PEM payload line (e.g. `"MIIE...\n" +`, `# MIIE...`, `b"MIIE...",`).
function unwrapPemLine(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^(?:\/\/+|#+|\*+)\s*/, "");
  s = s.replace(/^(?:[br]|br|rb|cr|c)?(?:#*")|^['"`]/, "");
  s = s.replace(/(?:\\r|\\n|\s)*["'`]#*(?:[\s,;+\\.}\])]*)$/, "");
  s = s.replace(/(?:\\r|\\n|\\)+$/, "");
  return s.trim();
}

function looksLikePemBase64(chunk: string): boolean {
  if (!/^[A-Za-z0-9+/]{40,}={0,2}$/.test(chunk)) return false;
  if (!(/[A-Z]/.test(chunk) && /[a-z]/.test(chunk) && /\d/.test(chunk))) return false;
  if (/(.)\1{7,}/.test(chunk) || TOKEN_PLACEHOLDER.test(chunk)) return false;
  const slashes = (chunk.match(/\//g) ?? []).length;
  if (slashes / chunk.length > 0.1) return false;
  return shannonEntropy(chunk) >= 3.5;
}

// A PEM header counts as a key only when a real base64 body immediately follows it (inline via `\n`
// or space before its END line, or on the immediately following lines after optional RFC 1421
// headers), stopping at its END line or any non-PEM source code line.
function pemHasKey(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  const match = PEM_BEGIN_RE.exec(line);
  if (!match) return false;
  const afterRaw = line.slice(match.index + match[0].length);
  const sameLine = afterRaw.split(/-----END/)[0];
  const hasEndOnLine = /-----END/.test(afterRaw);

  const inlineParts = sameLine.split(/(?:\\+r)?\\+n/).map((p) => p.trim()).filter(Boolean);
  for (const part of inlineParts) {
    const clean = unwrapPemLine(part);
    if (!clean || PEM_META_HEADER.test(clean)) continue;
    const tokens = clean.split(/\s+/);
    if (tokens.length === 1 && looksLikePemBase64(tokens[0])) return true;
    if (hasEndOnLine && tokens.every((t) => /^[A-Za-z0-9+/=]+$/.test(t)) && tokens.some((t) => looksLikePemBase64(t))) return true;
  }
  if (hasEndOnLine) return false;

  const restTrimmed = sameLine.replace(/(?:\\r|\\n)+/g, "").trim();
  if (restTrimmed && !/^["'`#]*\s*[,+\\.]?$/.test(restTrimmed)) return false;

  let b64Combined = "";
  for (let j = index + 1; j < Math.min(lines.length, index + 8); j++) {
    const raw = lines[j];
    if (/-----END/.test(raw)) {
      const beforeEnd = unwrapPemLine(raw.split(/-----END/)[0]);
      if (beforeEnd && /^[A-Za-z0-9+/=]+$/.test(beforeEnd)) b64Combined += beforeEnd;
      break;
    }
    const clean = unwrapPemLine(raw);
    if (!clean || PEM_META_HEADER.test(clean)) continue;
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      if (looksLikePemBase64(clean)) return true;
      b64Combined += clean;
      if (b64Combined.length >= 40 && looksLikePemBase64(b64Combined)) return true;
      continue;
    }
    break;
  }
  return b64Combined.length >= 40 && looksLikePemBase64(b64Combined);
}

export interface SecretFinding {
  class: SecretClass;
  type: string;
  file: string;
  line: number;
  // What the report may show of the value: the name it is assigned to and its length, or nothing.
  masked: string;
  // Every file the scan reads comes from a one-commit clone of the audited commit, so it is tracked.
  tracked: true;
  // Null when shipped; otherwise the kind of file that isn't (test, generated, docs or example).
  notShipped: string | null;
  blocking: boolean;
  // Holds Level 2 until fixed or waived; never set together with blocking.
  review?: boolean;
  // For a generic assignment: the name the value is assigned to.
  name?: string;
  rule: "secret" | "secret-not-shipped" | "secret-example" | "secret-no-key" | "secret-generic" | "secret-private-host";
  detail: string;
}

// The review hold is for the app's own code. CI workflows and scripts, a docs site's config, seed
// data and generated files ship with the repo but not with the app, so a generic value there is
// listed only. A provider-shaped token in them still blocks: this narrows the hold, not notShipped.
const NOT_APP_CODE = /(^|\/)(\.github|\.gitlab|\.circleci|\.buildkite|ci)\/|(^|\/)(seeds?|seeders?)\/|(^|\/)mkdocs\.ya?ml$|[._-]generated\.[a-z]+$|(^|\/)(__)?generated(__)?\//i;

export function appCode(file: string): boolean {
  return !NOT_APP_CODE.test(file) && !/(^|\/)\.gitlab-ci\.ya?ml$/i.test(file);
}

// `blockingClasses`: the classes that block when found in shipped code. Rubrics before 2026-12-beta
// name none, and every class blocks. `reviewClasses`: of the rest, the classes held for review in
// the app's shipped code; test, example, documentation, no-key and non-app findings stay listed only.
export function secretFindings(file: string, text: string, notShipped: string | null, blockingClasses?: readonly SecretClass[], reviewClasses?: readonly SecretClass[]): SecretFinding[] {
  const lines = text.split("\n");
  const inlineTests = !notShipped && file.endsWith(".rs") ? rustTestLines(text) : null;
  return scanText(text).map((hit) => {
    const line = lines[hit.line - 1] ?? "";
    const where = notShipped ?? (inlineTests?.has(hit.line - 1) ? "test" : null);
    const masked = hit.name ? `${hit.name} = "…" (${hit.length} characters)` : "";
    const base = { class: hit.class, type: hit.type, file, line: hit.line, masked, tracked: true as const, notShipped: where, ...(hit.name ? { name: hit.name } : {}) };
    if (where) return { ...base, blocking: false, rule: "secret-not-shipped" as const, detail: `${hit.type} in a ${where} file, listed for review` };
    if (hit.example || DOCUMENTED_EXAMPLES.test(line)) return { ...base, blocking: false, rule: "secret-example" as const, detail: `${hit.type}: a documented example value, listed for review` };
    if (hit.privateHost) return { ...base, blocking: false, rule: "secret-private-host" as const, detail: `${hit.type} for a private address, listed for review` };
    if (hit.class === "private_key" && !pemHasKey(lines, hit.line - 1)) return { ...base, blocking: false, rule: "secret-no-key" as const, detail: "a private key header with no key after it, listed for review" };
    if (blockingClasses && !blockingClasses.includes(hit.class)) {
      if (reviewClasses?.includes(hit.class) && appCode(file)) return { ...base, blocking: false, review: true, rule: "secret-generic" as const, detail: `${masked}: a value assigned to a name that sounds secret, with no provider's token shape, in shipped code; it needs review: fix or waive it` };
      return { ...base, blocking: false, rule: "secret-generic" as const, detail: `${masked}: a value assigned to a name that sounds secret, with no provider's token shape, listed for review` };
    }
    return { ...base, blocking: true, rule: "secret" as const, detail: hit.type };
  });
}

// What a reader is told to do about blocking findings, by where they are. Rotation is advice for
// blocking classes only. Only a dotenv file, which holds nothing but values, is told to leave
// version control; any other tracked file, source or config the app reads, keeps its place and
// loses the value.
const DOTENV = /(^|\/)\.env(\.[\w.-]+)?$|\.env$/i;

export function removalAdvice(files: string[]): string {
  const dotenv = files.filter((f) => DOTENV.test(f));
  const code = files.filter((f) => !DOTENV.test(f));
  const parts: string[] = [];
  if (code.length) parts.push(`In ${code.join(", ")}, read the value from an environment variable or the secret store at run time and delete the literal; the file stays in the repository.`);
  if (dotenv.length) parts.push(`Stop tracking ${dotenv.join(", ")} with \`git rm --cached\`, commit an example with placeholder values in its place, and load the real values from the secret store.`);
  return parts.join(" ");
}
