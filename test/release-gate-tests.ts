/**
 * rinka test/release-gate-tests.ts: 公開前の文言とfile sizeを機械検査する。
 * release-audit と同じ40,000バイト上限を、repo側の回帰testにも固定する。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SIZE_LIMIT = 40000;
const SKIP_DIRS = new Set([".git", "dist", "node_modules", "bin"]);
const BINARY_SUFFIXES = [".png", ".xpi", ".zip", ".gz"];
const FORBIDDEN_WORD = "\u5b9f\u6a5f";
const EM_DASH = "\u2014";

const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    if (entry.isFile()) out.push(path);
  }
  return out;
};

const sourceFiles = (): string[] => walk(ROOT)
  .filter((path) => !BINARY_SUFFIXES.some((suffix) => path.endsWith(suffix)))
  .sort((a, b) => a.localeCompare(b));

test("release gate: 公開textに禁止文言とem dashを残さない", () => {
  const findings: string[] = [];
  for (const path of sourceFiles()) {
    const text = readFileSync(path, "utf8");
    const rel = relative(ROOT, path);
    if (text.includes(FORBIDDEN_WORD)) findings.push(`${rel}: 禁止文言`);
    if (text.includes(EM_DASH)) findings.push(`${rel}: em dash`);
  }
  assert.deepEqual(findings, []);
});

test("release gate: 日英READMEの全角括弧を半角へ統一する", () => {
  const findings: string[] = [];
  for (const name of ["README.md", "README.ja.md"]) {
    const text = readFileSync(join(ROOT, name), "utf8");
    const lines = text.split("\n")
      .map((line, index) => ({ line, number: index + 1 }))
      .filter((entry) => /[（）]/.test(entry.line))
      .map((entry) => `${name}:${String(entry.number)}`);
    findings.push(...lines);
  }
  assert.deepEqual(findings, []);
});

test("release gate: 各source fileを40,000バイト以下に保つ", () => {
  const findings = sourceFiles()
    .map((path) => ({ path, size: readFileSync(path).byteLength }))
    .filter((entry) => entry.size > SIZE_LIMIT)
    .map((entry) => `${relative(ROOT, entry.path)}: ${entry.size}`);
  assert.deepEqual(findings, []);
});

const WORKFLOW = join(ROOT, ".github", "workflows", "ci.yml");
const CHECKOUT_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const SETUP_NODE_SHA = "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";
const SETUP_GO_SHA = "d8cbb8045d7f43706b9177cceb36c1f91a6644d5";
const INSTALL_NIX_SHA = "f0447bf06aa65bf41cbcb8dc59be1676534b620c";

const readWorkflow = (): string =>
  existsSync(WORKFLOW) ? readFileSync(WORKFLOW, "utf8") : "";

const requireTerms = (text: string, terms: readonly string[], what: string): void => {
  for (const term of terms) {
    assert.ok(text.includes(term), `${what}に「${term}」がありません`);
  }
};

const workflowJob = (text: string, name: string): string => {
  const marker = `  ${name}:\n`;
  const start = text.indexOf(marker);
  if (start < 0) return "";
  const rest = text.slice(start + marker.length);
  const next = rest.search(/^  [A-Za-z0-9_-]+:\n/m);
  return next < 0 ? rest : rest.slice(0, next);
};

test("CI workflow: common triggers and least privilege", () => {
  const text = readWorkflow();
  assert.ok(text.length > 0, ".github/workflows/ci.ymlがありません");
  assert.match(text, /  pull_request:\n    branches: \[main\]\n    types: \[opened, synchronize, reopened\]\n/);
  assert.match(text, /  push:\n    branches: \[main\]\n/);
  requireTerms(text, [
    "on:\n",
    "  workflow_dispatch:\n",
    "permissions:\n  contents: read\n",
    "concurrency:\n",
    "  group: ${{ github.workflow }}-${{ github.ref }}\n",
    "  cancel-in-progress: true\n",
  ], "CI workflow共通設定");
});

test("CI workflow: test job runs existing suites", () => {
  const job = workflowJob(readWorkflow(), "test");
  assert.ok(job.length > 0, "test jobがありません");
  requireTerms(job, [
    "    runs-on: ubuntu-latest\n",
    "    timeout-minutes: 30\n",
    `      - uses: actions/checkout@${CHECKOUT_SHA}\n`,
    "          fetch-depth: 0\n",
    `      - uses: actions/setup-node@${SETUP_NODE_SHA}\n`,
    "          node-version: 22\n",
    "      - run: bash tools/test.sh\n",
  ], "test job");
  assert.ok(!job.includes("cache:"), "test jobに依存cacheを追加しないでください");
});

test("CI workflow: test job normalizes Node permissions and uses a fixed safe PATH", () => {
  const job = workflowJob(readWorkflow(), "test");
  const normalize = "      - name: Normalize setup-node permissions for strict test PATH checks\n";
  const suites = "      - run: bash tools/test.sh\n";
  const normalizeAt = job.indexOf(normalize);
  const suitesAt = job.indexOf(suites);
  assert.ok(normalizeAt >= 0, "setup-nodeの権限正規化stepがありません");
  assert.ok(suitesAt >= 0, "test suiteの実行stepがありません");
  assert.ok(normalizeAt < suitesAt, "権限正規化はtest suiteより先に必要です");
  requireTerms(job.slice(normalizeAt, suitesAt), [
    "        shell: bash\n",
    "        run: |\n",
    "          node_path=\"$(command -v node)\"\n",
    "          node_bin=\"$(dirname \"$node_path\")\"\n",
    "          safe_path=\"$node_bin:/usr/bin\"\n",
    "          stat -c '%u %g %a %F %n' \"$node_path\" \"$node_bin\"\n",
    "          stat -c '%u %g %a %F %n' /usr/bin\n",
    "          chmod go-w \"$node_path\" \"$node_bin\"\n",
    "          printf 'PATH=%s\\n' \"$safe_path\" >> \"$GITHUB_ENV\"\n",
  ], "setup-node権限正規化と固定PATH");
});

test("CI workflow: no dangerous triggers or masked exit codes", () => {
  const text = readWorkflow();
  assert.ok(text.length > 0, ".github/workflows/ci.ymlがありません");
  for (const pattern of ["pull_request_target:", "workflow_run:", "secrets", "continue-on-error:", "|| true"]) {
    assert.ok(!text.includes(pattern), `CI workflowに禁止pattern「${pattern}」があります`);
  }
});

test("CI workflow: distribution job builds Go, runs distribution tests, and checks determinism", () => {
  const job = workflowJob(readWorkflow(), "distribution-and-amo");
  assert.ok(job.length > 0, "distribution-and-amo jobがありません");
  requireTerms(job, [
    "    needs: test\n",
    "    runs-on: ubuntu-latest\n",
    "    timeout-minutes: 30\n",
    `      - uses: actions/checkout@${CHECKOUT_SHA}\n`,
    "          fetch-depth: 0\n",
    `      - uses: actions/setup-node@${SETUP_NODE_SHA}\n`,
    "          node-version: 22\n",
    `      - uses: actions/setup-go@${SETUP_GO_SHA}`,
    "          go-version: '1.23.x'\n",
    "          cache: false\n",
    "          bash tools/build-host.sh\n",
    "          node --experimental-strip-types --no-warnings test/distribution-tests.ts\n",
    "          first=\"$(mktemp -d \"$RUNNER_TEMP/rinka-first.XXXXXX\")\"\n",
    "          mv dist \"$first/dist\"\n",
    "          diff -r \"$first/dist\" dist\n",
    "      - run: (cd dist && sha256sum -c SHA256SUMS)\n",
    "          shopt -s nullglob\n",
    "          xpi=(dist/rinka-*.xpi)\n",
    "          test \"${#xpi[@]}\" -eq 1\n",
    "          npm exec --yes --ignore-scripts --package=addons-linter@10.18.0 -- addons-linter \"${xpi[0]}\"\n",
  ], "distribution-and-amo job");
  const setupGo = `      - uses: actions/setup-go@${SETUP_GO_SHA}`;
  const hostBuild = "          bash tools/build-host.sh\n";
  const distributionTests = "          node --experimental-strip-types --no-warnings test/distribution-tests.ts\n";
  const firstBuild = "          node --experimental-strip-types --no-warnings tools/build-distribution.ts\n";
  const setupGoAt = job.indexOf(setupGo);
  const hostBuildAt = job.indexOf(hostBuild);
  const distributionTestsAt = job.indexOf(distributionTests);
  const firstBuildAt = job.indexOf(firstBuild);
  assert.ok(setupGoAt >= 0 && setupGoAt < hostBuildAt, "Go setupはhost buildより先に必要です");
  assert.ok(hostBuildAt < distributionTestsAt, "host buildはdistribution testより先に必要です");
  assert.ok(distributionTestsAt < firstBuildAt, "distribution testは2回のbuildより先に必要です");
  const build = "node --experimental-strip-types --no-warnings tools/build-distribution.ts";
  assert.equal(job.split(build).length - 1, 2, "distribution buildは2回である必要があります");
  assert.equal(job.split("          cache: false\n").length - 1, 1, "Go setupのcacheはfalseへ固定してください");
  for (const pattern of ["upload-artifact", "SONAR_TOKEN", "web-ext sign", "cache: true"]) {
    assert.ok(!job.includes(pattern), `distribution jobに禁止pattern「${pattern}」があります`);
  }
  assert.doesNotMatch(job, /dist\/rinka-[0-9]/, "XPIの版数をworkflowへ固定しないでください");
});

test("CI workflow: nix job checks build and launcher smoke", () => {
  const job = workflowJob(readWorkflow(), "nix");
  assert.ok(job.length > 0, "nix jobがありません");
  requireTerms(job, [
    "    needs: test\n",
    "    runs-on: ubuntu-latest\n",
    "    timeout-minutes: 30\n",
    `      - uses: actions/checkout@${CHECKOUT_SHA}\n`,
    "          fetch-depth: 0\n",
    `      - uses: cachix/install-nix-action@${INSTALL_NIX_SHA}\n`,
    "          nix build .#rinka\n",
    "          git diff --exit-code -- flake.nix flake.lock\n",
    "          home=\"$(mktemp -d \"$RUNNER_TEMP/rinka-home.XXXXXX\")\"\n",
    "          if output=\"$(env -u RINKA_HOST_BIN -u RINKA_NODE HOME=\"$home\" ./result/bin/rinka-host macro list)\"; then\n",
    "            status=0\n",
    "          else\n",
    "            status=$?\n",
    "          fi\n",
    "          test \"$status\" -eq 0\n",
    "          test \"$output\" = \"[]\"\n",
  ], "nix job");
  for (const pattern of ["install_url", "install-url", "extra_conf", "cache:"]) {
    assert.ok(!job.includes(pattern), `nix jobに禁止pattern「${pattern}」があります`);
  }
});
