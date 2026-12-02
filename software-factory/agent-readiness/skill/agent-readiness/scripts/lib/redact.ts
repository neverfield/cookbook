import { SECRET_ASSIGNMENT_NAME } from "./patterns.ts";

// Redaction is recall-biased: hiding something that wasn't a secret costs nothing. The findings that
// become advice are precision-biased and live in secrets.ts, which reuses these patterns.
export const PATTERNS: { type: string; re: RegExp; keyShaped?: (match: string) => boolean }[] = [
  { type: "AWS access key", re: /(?<![\w-])AKIA[0-9A-Z]{16}(?![\w-])/g },
  { type: "GitHub token", re: /(?<![\w-])gh[pousr]_[A-Za-z0-9]{36,}(?![\w-])/g },
  { type: "GitHub fine-grained token", re: /(?<![\w-])github_pat_[A-Za-z0-9_]{60,}(?![\w-])/g },
  { type: "Slack token", re: /(?<![\w-])xox[abprs]-(?:\d{1,15}-)+[A-Za-z0-9]{16,}(?![\w-])/g, keyShaped: slackKeyShaped },
  { type: "Stripe live key", re: /(?<![\w-])[sr]k_live_[A-Za-z0-9]{24,}(?![\w-])/g },
  // The whole key, through its END line; with no END line in sight, as in a cut-off tail, every
  // base64 line after the header.
  { type: "Private key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----|(?:\s|\\n|[A-Za-z0-9+/=:,-])*)/g },
  { type: "Cursor API key", re: /(?<![\w-])crsr_[A-Za-z0-9]{20,}(?![\w-])/g },
  // Not inside a hyphenated name (`k3-am68-sk-base-board-csi2-dual-imx219-dtbs`) or a path/base64
  // run. Prefixed keys allow base64url characters; bare legacy `sk-` keys are strictly 48 alnum chars.
  { type: "OpenAI API key", re: /(?<![\w./+-])sk-(?:(?:proj|svcacct|admin|None|ant-api\d\d)-[A-Za-z0-9_-]{32,}|[A-Za-z0-9]{48})(?![\w-])/g, keyShaped: randomLooking },
  { type: "npm token", re: /(?<![\w-])npm_[A-Za-z0-9]{36}(?![\w-])/g },
];

export const TOKEN_PLACEHOLDER = /example|placeholder|dummy|sample|changeme|redacted|your[_-]?key|your[_-]?token|your[_-]?api|goes[_-]?here|xxxx|00000000|1234567890|0123456789/i;

export function shannonEntropy(s: string): number {
  if (!s.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

// Generated keys mix upper case, lower case and digits with high entropy; hyphenated words,
// repeated runs and obvious placeholders don't.
function randomLooking(match: string): boolean {
  const body = match.replace(/^sk-(?:(?:proj|svcacct|admin|None|ant-api\d\d)-)?/, "");
  if (!(/[A-Z]/.test(body) && /[a-z]/.test(body) && /\d/.test(body))) return false;
  if (/(.)\1{7,}/.test(body) || TOKEN_PLACEHOLDER.test(body)) return false;
  const parts = body.split(/[-_]/).filter(Boolean);
  if (parts.length >= 4 && parts.filter((p) => /^[a-z]+$/.test(p)).length >= 3) return false;
  return shannonEntropy(body) >= 3.5;
}

// Slack tokens end in a random secret segment (base62 or hex), not repeated chars or words.
function slackKeyShaped(match: string): boolean {
  const tail = match.slice(match.lastIndexOf("-") + 1);
  const classes = Number(/[A-Z]/.test(tail)) + Number(/[a-z]/.test(tail)) + Number(/\d/.test(tail));
  if (classes < 2) return false;
  if (/(.)\1{7,}/.test(tail) || TOKEN_PLACEHOLDER.test(tail)) return false;
  return shannonEntropy(tail) >= 2.5;
}

// Keys published in vendor documentation as examples. They match a real key's shape and grant nothing.
// Assembled, so this file doesn't itself read as holding a key when a repo commits the skill.
export const EXAMPLE_KEYS = new Set([
  ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
  ["AKIA", "I44QH8DHBEXAMPLE"].join(""),
  "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  "je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY",
]);

export const ASSIGNMENT = /\b(api[_-]?key|secret|token|password|passwd)\b\s*[:=]\s*["']([^"'\s]{12,})["']/gi;
// A .env line, shell export or Compose environment entry: `API_KEY=abc...`, `export DB_PASSWORD=...`,
// `JWT_SECRET="..."`, `- SECRET_KEY=...`, `JWT_SECRET: "..."`. None puts spaces around `=`; code and
// Terraform (`X_API_KEY = local.arn`) do. A leading `#` covers a commented line and the TAP output of
// `node --test`, which prints a test's stdout that way. Groups: head, name, quote, value.
const ENV_VALUE = String.raw`(?:(["'])([^"'\s]{12,})\3|()([^\s"'#$\x60{][^\s"'#]{11,}))`;
export const ENV_ASSIGNMENT = new RegExp(String.raw`^([^\S\n]*(?:#[^\S\n]*)?(?:-[^\S\n]+)?(?:export[^\S\n]+)?([A-Z][A-Z0-9_]*)(?:=|:[^\S\n]+(?=["'])))` + ENV_VALUE, "gm");
// Output is redacted wherever the assignment starts a word, as in `env API_KEY=... node app.js` or
// `app_1  | API_KEY=...`, not only at the start of a line.
const ENV_IN_OUTPUT = new RegExp(String.raw`((?:^|(?<=[\s#|>]))(?:export\s+)?([A-Z][A-Z0-9_]*)(?:=|:[^\S\n]+(?=["'])))` + ENV_VALUE, "gm");
// Names that point at a secret rather than hold one: CURSOR_API_KEY_SECRET_NAME, DB_PASSWORD_FILE.
const REFERENCE_NAME = /_(NAME|ARN|ID|PATH|FILE|URL|URI|REF|VERSION|REGION)$/;
// Placeholder text in examples and docs: replace-with-your-key, YOURSECRETKEYGOESHERE.
export const ENV_PLACEHOLDER = /replace|your|goes_?here|here$|todo|sample|redacted|<|\.\.\./i;
// What redact() writes in place of a secret. Scanning redacted text must not find it again.
const REDACTED = /\[redacted:[^\]]*\]/;

// A value that describes itself instead of being random: lower-case words that say what it is
// (`astronomy_password`, `something-with-a-#-hash`, Symfony's `not-a-secret--read-the-doc!`, ruby-jwt's
// `secretkeyforsigning`), or the last words of its own name.
function namesItself(name: string, value: string): boolean {
  return describesItself(value) || name.toLowerCase().replace(/-/g, "_").endsWith(value.toLowerCase().replace(/[!?.]+$/, "").replace(/-/g, "_"));
}

// `proxy_password`, `DB_PASSWORD`, `db-pass`, `MyPassword`, `secretkeyforsigning`: words that say
// what the value stands for rather than holding random secret material.
export function describesItself(value: string): boolean {
  const trimmed = value.replace(/[!?.]+$/, "");
  const v = trimmed.toLowerCase();
  const isLower = trimmed === v;
  const isUpper = trimmed === trimmed.toUpperCase();
  if (/^[a-z]+(?:[-_.#]+[a-z]+)+$/.test(v) && (isLower || isUpper) && /(^|[-_.#])(password|passwd|pass|pwd|secret|token|key|hash|auth|credential)([-_.#]|$)/.test(v)) return true;
  if (/^[a-z]+$/.test(trimmed) && /password|passwd|secret|token/.test(trimmed)) return true;
  if (/^[A-Z]+$/.test(trimmed) && /PASSWORD|PASSWD|SECRET|TOKEN/.test(trimmed)) return true;
  return /^[A-Za-z]+$/.test(trimmed) && /^(?:my|your|the|db|app|api|auth|proxy|redis|mongo|postgres|admin|root|user|client|service|test|dev|local|default|sample|example|dummy|fake|insert|enter|replace|new|old|some)?(?:password|passwd|pass|pwd|secret|token|key)$/i.test(trimmed);
}

export function placeholderValue(name: string, value: string): boolean {
  return PLACEHOLDER.test(value) || REDACTED.test(value) || namesItself(name, value);
}

export function envSecret(name: string, value: string): boolean {
  return SECRET_ASSIGNMENT_NAME.test(name) && !REFERENCE_NAME.test(name) && !placeholderValue(name, value) && !ENV_PLACEHOLDER.test(value);
}
// The password in a URL, as connection strings and proxy settings carry it: scheme://user:password@host,
// and scheme://:password@host, as Redis URLs carry it with no user. RFC 3986 authority ends before
// `/`, `?`, or `#`, so those characters cannot appear unencoded in userinfo.
export const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@?"'#`|<>]*:)([^\s@/"'?#`|<>]+)(@[^\s/"'`]+)/gi;
// A Symfony parameter reference (`%env(APP_SECRET)%`, `%kernel.secret%`) names where the value comes
// from; a committed literal such as `APP_SECRET=not-a-secret--read-the-doc!` is still flagged. So do
// a shell or template variable (`$DB_PASS`, `${...}`) and an Ant or Maven filter token (`$next-version$`, `@version@`).
export const PLACEHOLDER = /example|xxx|changeme|placeholder|dummy|fake|test|<|\$\{|your[-_]|^%(env\([\w:.-]+\)|[\w.-]+)%$|^\$[\w.-]+\$?$|^@[\w.-]+@$/i;
// Values in a URL's password slot that stand for a password rather than being one.
export const URL_PLACEHOLDER = /^(password|pass|passwd|secret|pwd|\*+|\$\w+|\$\{[^}]*\}|<[^>]*>|%[A-Z_]+%|x+|\[redacted:[^\]]*\])$/i;

// Local development URLs (postgres://postgres:postgres@db:5432, user:pass@localhost) and RFC 5737 /
// RFC 3849 documentation addresses are committed on purpose; a password for a host on a real domain is the leak.
export const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|host\.docker\.internal|192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+|\[2001:db8:[0-9a-f:]*\]|[^.]+|.+\.(local|localhost|localdomain|internal|test|example|invalid|home\.arpa)|(.+\.)?example\.(com|org|net))$/i;

export function redact(text: string, extraValues: string[] = []): string {
  let out = text;
  for (const value of extraValues) {
    if (value && value.length >= 4) out = out.split(value).join("[redacted:env]");
  }
  for (const p of PATTERNS) out = out.replace(p.re, (whole) => (!p.keyShaped || p.keyShaped(whole) ? `[redacted:${p.type}]` : whole));
  out = out.replace(ASSIGNMENT, (whole, key: string, value: string) => (placeholderValue(key, value) ? whole : whole.replace(value, "[redacted:secret]")));
  out = out.replace(ENV_IN_OUTPUT, (whole, head: string, name: string, quote: string | undefined, quoted: string | undefined, _bare: string, bare: string | undefined) => {
    const value = quoted ?? bare ?? "";
    return envSecret(name, value) ? `${head}${quote ?? ""}[redacted:secret]${quote ?? ""}` : whole;
  });
  out = out.replace(URL_CREDENTIAL, (whole, head: string, password: string, rest: string) => (URL_PLACEHOLDER.test(password) ? whole : `${head}[redacted:password]${rest}`));
  return out;
}

// The passwords inside proxy settings, so output that echoes one is redacted even when the proxy
// URL is printed in a shape the URL pattern doesn't catch.
export function proxyPasswords(env: Record<string, string | undefined>, names: string[]): string[] {
  return names.flatMap((k) => {
    const v = env[k];
    if (!v) return [];
    try {
      const u = new URL(v);
      return u.password ? [decodeURIComponent(u.password), u.password] : [];
    } catch {
      return [];
    }
  });
}

export function tail(text: string, maxChars = 4000): string {
  return text.length <= maxChars ? text : "…" + text.slice(text.length - maxChars);
}
