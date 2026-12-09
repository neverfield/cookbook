// Canonical test-file rules shared across Node, Python, diff weakening, mutation targeting,
// and run-plan test counting.
export const NODE_TEST_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const NODE_IGNORED = /(?:^|\/)node_modules\//;
const NODE_DECLARATION = /\.d\.[cm]?ts$/;
const NODE_TEST_PATH = /(?:^|\/)(?:(?:__tests__|tests?)\/|[^/]*\.(?:test|spec)\.|tests?\.(?:[cm]?[jt]s|[jt]sx)$)/;

export function isNodeTestFile(path: string): boolean {
  if (NODE_IGNORED.test(path) || NODE_DECLARATION.test(path)) return false;
  return NODE_TEST_EXT.test(path) && NODE_TEST_PATH.test(path);
}

const PY_IGNORED = /(?:^|\/)(?:\.?venv|\.readiness-venv|__pycache__|\.tox|\.nox|\.pytest_cache|node_modules)\//;
const PY_TEST_PATH = /(?:^|\/)(?:tests?\/.+\.py|tests?\.py|test_[^/]*\.py|[^/]*_test\.py)$/;

export function isPythonTestFile(path: string): boolean {
  if (PY_IGNORED.test(path)) return false;
  return PY_TEST_PATH.test(path);
}

// Path-based test-file rule for language-agnostic callers (mutate.ts, imports.ts, static.ts, signals.ts).
// Matches canonical Node, Python, Go, Ruby, and E2E test files as well as generic test/testing paths.
const GENERIC_TEST_FILE = /(\.test\.|\.spec\.|(^|\/)(?:tests?|__tests__|testing|e2e[-_][^/]+|[^/]+[-_]e2e)\/|(^|\/)tests?\.(?:[cm]?[jt]s|[jt]sx|py)$|(^|\/)test_[^/]*\.py$|_test\.(?:py|go)$|_spec\.rb$)/i;

export function isTestFile(path: string): boolean {
  if (NODE_IGNORED.test(path)) return false;
  return isNodeTestFile(path) || isPythonTestFile(path) || GENERIC_TEST_FILE.test(path);
}

// Folders that hold code the product doesn't ship: runnable examples, demos and samples and the
// docs with their code snippets at the top of a component, and test data / E2E suites at any depth.
// Planted faults, sensitive-path ownership and toolchain manifests read only what the product is
// built from, so none of them reads these. A package path such as Java's src/main/java/com/example/
// is product code, so the first kind counts only at the top.
const NON_PRODUCT_TOP = /^(?:examples?|demos?|samples?|docs?(?:[-._]v?\d+)?|docs_src|documentation|codelabs?)\//i;
const TEST_DATA_DIR = /(?:^|\/)(?:testdata|test[-_]data|e2e[-_][^/]+|[^/]+[-_]e2e)\//i;

// `rel` is relative to the component (or the repo), so a component rooted in examples/ still counts.
export function isNonProductPath(rel: string): boolean {
  return NON_PRODUCT_TOP.test(rel) || TEST_DATA_DIR.test(rel);
}
