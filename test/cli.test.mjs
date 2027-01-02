// Pure-helper coverage for the config-as-code CLI (arg parsing + result
// rendering). Runtime-agnostic: uses node:test so it runs under `node --test`
// and `bun test` without any dependency install. The last tests run the commands
// as a process against a small local server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, formatResult, formatApplyResponse, formatDeleteResponse, formatProblem, VERSION, DEFAULT_API_URL, resolveBaseUrl, insecureBaseUrlWarning, apiKeyProblem, READS_KEYBOARD } from "../cli.mjs";

test("VERSION is a semver string", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
});

test("parseArgs: apply with file + flags", () => {
  const a = parseArgs(["apply", "-f", "observer.yaml", "--dry-run", "--prune"]);
  assert.equal(a.cmd, "apply");
  assert.equal(a.file, "observer.yaml");
  assert.equal(a.dryRun, true);
  assert.equal(a.prune, true);
  assert.deepEqual(a.unknown, []);
});

test("parseArgs: accepts a positional file", () => {
  assert.equal(parseArgs(["apply", "observer.yaml"]).file, "observer.yaml");
});

test("parseArgs: export with --all + format + out", () => {
  const a = parseArgs(["export", "--all", "--format", "yaml", "-o", "out.yaml"]);
  assert.equal(a.cmd, "export");
  assert.equal(a.all, true);
  assert.equal(a.format, "yaml");
  assert.equal(a.out, "out.yaml");
});

test("parseArgs: collects unknown / typo'd flags instead of ignoring them", () => {
  const a = parseArgs(["apply", "--prnue", "foo.yaml"]);
  assert.equal(a.file, "foo.yaml");
  assert.equal(a.prune, false);
  assert.deepEqual(a.unknown, ["--prnue"]);
});

test("parseArgs: a value-flag refuses to swallow a following flag", () => {
  const a = parseArgs(["apply", "-f", "--dry-run"]);
  assert.equal(a.dryRun, true);
  assert.equal(a.file, null);
  assert.ok(a.unknown.some((u) => u.includes("-f")));
});

test("parseArgs: lone '-' is a valid stdin file marker, not unknown", () => {
  const a = parseArgs(["apply", "-f", "-"]);
  assert.equal(a.file, "-");
  assert.deepEqual(a.unknown, []);
});

test("formatResult: renders a validation-error result", () => {
  const out = formatResult({ errors: [{ path: "metrics[0].key", message: "missing" }] });
  assert.ok(out.includes("Config invalid (1 error)"));
  assert.ok(out.includes("metrics[0].key: missing"));
});

test("formatResult: plan summary with per-object lines (skips unchanged)", () => {
  const out = formatResult({
    dry_run: true,
    summary: { created: 1, updated: 1, unchanged: 1, pruned: 0 },
    diff: {
      metrics: [{ key: "m1", action: "create" }, { key: "m2", action: "unchanged" }],
      services: [{ key: "s1", action: "update" }],
      slos: [],
      pages: [],
    },
  });
  assert.ok(out.includes("Plan: 1 created, 1 updated, 1 unchanged"));
  assert.ok(out.includes("+ metric m1"));
  assert.ok(out.includes("~ service s1"));
  assert.ok(!out.includes("m2")); // unchanged hidden
});

test("formatResult: labels applied vs plan and shows pruned", () => {
  const out = formatResult({ dry_run: false, summary: { created: 0, updated: 0, unchanged: 0, pruned: 2 }, diff: {} });
  assert.ok(out.includes("Applied:"));
  assert.ok(out.includes("2 pruned"));
});

test("formatResult: counts existing metrics the document only references", () => {
  const out = formatResult({ dry_run: true, summary: { created: 0, updated: 0, unchanged: 2, referenced: 3 }, diff: {} });
  assert.ok(out.startsWith("Plan: 0 created, 0 updated, 2 unchanged, 3 existing referenced"));
  assert.ok(!formatResult({ dry_run: true, summary: { created: 1 }, diff: {} }).includes("referenced"));
});

test("formatResult: prints non-fatal warnings on plan and on validation errors", () => {
  const warnings = [{ path: "incidents", message: "incidents are not managed by config; manage incidents via the API" }];
  const plan = formatResult({ dry_run: true, summary: { created: 0, updated: 0, unchanged: 1 }, diff: {}, warnings });
  assert.ok(plan.startsWith("Plan:"));
  assert.ok(plan.includes("Warnings:\n  ! incidents: incidents are not managed by config"));
  const bad = formatResult({ errors: [{ path: "metrics[0].key", message: "missing" }], warnings });
  assert.ok(bad.includes("Config invalid (1 error)"));
  assert.ok(bad.includes("! incidents:"));
  assert.ok(!formatResult({ dry_run: true, summary: {}, diff: {}, warnings: [] }).includes("Warnings"));
});

test("resolveBaseUrl: defaults to the canonical https://use.observer host", () => {
  assert.equal(DEFAULT_API_URL, "https://use.observer");
  assert.equal(resolveBaseUrl(undefined), "https://use.observer");
  assert.equal(resolveBaseUrl(""), "https://use.observer");
});

test("resolveBaseUrl: OBSERVER_API_URL overrides, legacy api. host still accepted", () => {
  assert.equal(resolveBaseUrl("https://api.use.observer"), "https://api.use.observer");
  assert.equal(resolveBaseUrl("https://api.use.observer/"), "https://api.use.observer");
  assert.equal(resolveBaseUrl("http://localhost:3000//"), "http://localhost:3000");
});

test("formatApplyResponse: a 403 is the problem, not 'Config invalid' or 'Applied: 0'", () => {
  const out = formatApplyResponse(
    { ok: false, status: 403 },
    {
      title: "item_suspended_plan",
      status: 403,
      detail: "This configuration changes items that are suspended.",
      errors: [{ path: "metrics.api", message: "suspended" }],
    },
  );
  assert.ok(out.startsWith("Error 403: item_suspended_plan — This configuration changes items"));
  assert.ok(out.includes("metrics.api: suspended"));
  assert.ok(!out.includes("Config invalid"));
  assert.ok(!out.includes("Applied"));
});

test("formatApplyResponse: 429 says when to retry (body or Retry-After)", () => {
  assert.ok(formatApplyResponse({ ok: false, status: 429 }, { title: "rate_limited", status: 429, retry_after: 17 }).includes("retry after 17s"));
  assert.ok(formatApplyResponse({ ok: false, status: 429, retryAfter: "9" }, null).includes("retry after 9s"));
});

test("formatApplyResponse: 413 and a non-JSON 502 report the status", () => {
  assert.equal(
    formatApplyResponse({ ok: false, status: 413 }, { title: "payload_too_large", status: 413, detail: "config body exceeds 1 MB" }),
    "Error 413: payload_too_large — config body exceeds 1 MB",
  );
  assert.equal(formatApplyResponse({ ok: false, status: 502, statusText: "Bad Gateway" }, null), "Error 502: Bad Gateway");
});

test("formatApplyResponse: 422 config_invalid and success keep the old rendering", () => {
  const invalid = formatApplyResponse({ ok: false, status: 422 }, { title: "config_invalid", errors: [{ path: "x", message: "y" }] });
  assert.ok(invalid.includes("Config invalid (1 error)"));
  assert.ok(formatApplyResponse({ ok: true, status: 200 }, { dry_run: true, summary: { created: 1 } }).startsWith("Plan: 1 created"));
});

test("formatProblem: carries the upgrade link", () => {
  const out = formatProblem({ status: 403 }, { title: "quota_exceeded", upgrade: { label: "Pro", url: "https://use.observer/pricing" } });
  assert.ok(out.includes("Upgrade to Pro: https://use.observer/pricing"));
});

test("apiKeyProblem: says where a key comes from, and knows an agent's key", () => {
  assert.match(apiKeyProblem(undefined), /OBSERVER_API_KEY is not set\. Create a key in the console under Developers/);
  assert.match(apiKeyProblem("obs_live_x"), /holds an agent's key/);
  assert.equal(apiKeyProblem("obs_pub_x"), null);
  assert.match(READS_KEYBOARD, /observer apply -f observer\.yaml/);
});

test("insecureBaseUrlWarning: warns on non-https hosts, not on https or loopback", () => {
  assert.equal(insecureBaseUrlWarning("https://use.observer"), null);
  assert.equal(insecureBaseUrlWarning("http://localhost:3000"), null);
  assert.equal(insecureBaseUrlWarning("http://127.0.0.1:3000"), null);
  assert.equal(insecureBaseUrlWarning("http://[::1]:3000"), null);
  assert.match(insecureBaseUrlWarning("http://example.com"), /not https/);
  assert.match(insecureBaseUrlWarning("ftp//bad"), /not a valid URL/);
});

test("formatApplyResponse: a 2xx that is not from the API is not an apply", () => {
  assert.match(formatApplyResponse({ ok: true, status: 200 }, null), /Nothing was applied/);
});

test("parseArgs: delete names one thing, singular or plural, flags anywhere", () => {
  const a = parseArgs(["delete", "--cascade", "metric", "api-latency", "--console-made"]);
  assert.deepEqual([a.kind, a.noun, a.target, a.cascade, a.consoleMade, a.unknown], ["metrics", "metric", "api-latency", true, true, []]);
  assert.equal(parseArgs(["delete", "pages", "status"]).kind, "pages");
  assert.equal(parseArgs(["delete", "slo", "x"]).cascade, undefined);
});

test("parseArgs: a delete that names nothing, two things or no known kind is a usage error", () => {
  for (const args of [[], ["metric"], ["metric", "a", "b"], ["monitor", "a"], ["metric", "a", "--force"], ["constructor", "a"]])
    assert.notDeepEqual(parseArgs(["delete", ...args]).unknown, [], args.join(" "));
});

test("formatDeleteResponse: says what went, and a refusal names the CLI's flags", () => {
  const args = { noun: "metric", target: "9b1c" };
  assert.equal(formatDeleteResponse({ ok: true, status: 200 }, { deleted: true, id: "9b1c", config_key: "api" }, args), "Deleted metric api");
  assert.equal(formatDeleteResponse({ ok: true, status: 200 }, { deleted: true, id: "9b1c", config_key: null }, args), "Deleted metric 9b1c");
  assert.match(formatDeleteResponse({ ok: true, status: 200 }, null, args), /Nothing was deleted/);
  const no = formatDeleteResponse({ status: 409 }, { title: "in_use", detail: "Remove the references first, or repeat with cascade=true." }, args);
  assert.equal(no, "Error 409: in_use — Remove the references first, or repeat with --cascade.");
  assert.match(formatDeleteResponse({ status: 409 }, { title: "not_config_managed", detail: "repeat with console_made=true." }, args), /with --console-made\./);
});

// The commands run as a process against a small local server.
async function withServer(handler, fn) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.method === "GET" || req.method === "POST" ? req.url : `${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, seen);
  } finally {
    server.close();
  }
}

// OBSERVER_CLI_BIN runs the same commands with a compiled binary instead of
// Node. The release does that on every system before it publishes the file.
const binary = process.env.OBSERVER_CLI_BIN;
const script = (name) => [process.execPath, fileURLToPath(new URL(`../${name}`, import.meta.url))];
const bin = binary ? [resolve(binary)] : script("bin.mjs");
const direct = script("cli.mjs");

function runCli([program, ...entry], args, base, { readAfter = 300, env = { OBSERVER_API_KEY: "obs_pub_test" }, cwd } = {}) {
  const { OBSERVER_API_KEY: _key, ...rest } = process.env;
  const child = spawn(program, [...entry, ...args], {
    env: { ...rest, OBSERVER_API_URL: base, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    cwd,
  });
  let out = "";
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  // A slow reader, as in `observer export | gzip`: the pipe fills up first.
  setTimeout(() => child.stdout.on("data", (d) => (out += d)), readAfter);
  child.stdin.on("error", () => {}); // a command that reads no input may end first
  child.stdin.end("version: 1\n");
  return new Promise((r, reject) => child.on("error", reject).on("close", (code) => r({ code, out, err })));
}

test("--version and --help answer on their own", async () => {
  const v = await runCli(bin, ["--version"], "", { readAfter: 0 });
  assert.deepEqual(v, { code: 0, out: `${VERSION}\n`, err: "" });
  const h = await runCli(bin, ["--help"], "", { readAfter: 0 });
  assert.equal(h.code, 0);
  assert.match(h.out, /^observer \d.*\n\nUsage:\n/);
  assert.equal((await runCli(bin, [], "", { readAfter: 0 })).code, 2);
});

test("a plan prints what the server says, accents and marks included", async () => {
  const answer = { dry_run: true, summary: { created: 1 }, diff: { metrics: [{ key: "a", action: "create" }] }, warnings: [{ path: "métrique", message: "“new”" }] };
  await withServer(
    (_req, res) => res.setHeader("content-type", "application/json").end(JSON.stringify(answer)),
    async (base, seen) => {
      const dir = mkdtempSync(join(tmpdir(), "obs-cli-"));
      writeFileSync(join(dir, "observer.yaml"), "metrics: []\n");
      const r = await runCli(bin, ["apply", "-f", "observer.yaml", "--dry-run", "--prune"], base, { cwd: dir, readAfter: 0 });
      assert.deepEqual(r, { code: 0, out: "Plan: 1 created, 0 updated, 0 unchanged\n  + metric a\nWarnings:\n  ! métrique: “new”\n", err: "" });
      assert.deepEqual(seen, ["/api/v1/config/apply?dryRun=true&prune=true"]);
    },
  );
});

test("export writes the file it is told to", async () => {
  await withServer(
    (_req, res) => res.setHeader("content-type", "application/json").end('{"metrics":[{"key":"é"}]}'),
    async (base) => {
      const dir = mkdtempSync(join(tmpdir(), "obs-cli-"));
      assert.deepEqual(await runCli(bin, ["export", "-o", "out.json"], base, { cwd: dir, readAfter: 0 }), { code: 0, out: "", err: "" });
      assert.deepEqual(JSON.parse(readFileSync(join(dir, "out.json"), "utf8")), { metrics: [{ key: "é" }] });
    },
  );
});

test("the binary takes the key from a .env beside the document", { skip: !binary }, async () => {
  await withServer(
    (req, res) => res.setHeader("content-type", "text/yaml").end(`key: ${req.headers.authorization}\n`),
    async (base) => {
      const dir = mkdtempSync(join(tmpdir(), "obs-cli-"));
      writeFileSync(join(dir, ".env"), "OBSERVER_API_KEY=obs_pub_dotenv\n");
      const r = await runCli(bin, ["export", "--format", "yaml"], base, { cwd: dir, env: {}, readAfter: 0 });
      assert.deepEqual(r, { code: 0, out: "key: Bearer obs_pub_dotenv\n", err: "" });
    },
  );
});

// The only way to see that the trimmed binary kept what https needs. Answers
// 401 without a valid key; off unless the release asks for it.
test("the binary reaches Observer over https", { skip: !process.env.OBSERVER_CLI_TEST_ONLINE }, async () => {
  const r = await runCli(bin, ["export"], "https://use.observer", { env: { OBSERVER_API_KEY: "not-a-key" } });
  assert.equal(r.code, 1);
  assert.match(r.err, /^export failed\. Error 401: /);
});

test("a long export reaches a pipe whole", async () => {
  const body = "service: web\n".repeat(40_000);
  await withServer(
    (_req, res) => res.setHeader("content-type", "text/yaml").end(body),
    async (base) => {
      const r = await runCli(bin, ["export", "--format", "yaml"], base);
      assert.equal(r.code, 0);
      assert.equal(r.out.length, body.length);
    },
  );
});

test("one command sends one request, from both entries", async () => {
  await withServer(
    (_req, res) => res.setHeader("content-type", "application/json").end('{"summary":{"created":1}}'),
    async (base, seen) => {
      assert.equal((await runCli(bin, ["apply", "-f", "-"], base)).code, 0);
      assert.equal(seen.length, 1);
      assert.equal((await runCli(direct, ["apply", "-f", "-"], base)).code, 0);
      assert.equal(seen.length, 2);
    },
  );
});

test("delete sends one DELETE for the named thing, and fails when it is refused", async () => {
  await withServer(
    (_req, res) => res.setHeader("content-type", "application/json").end('{"deleted":true,"id":"1","config_key":"api"}'),
    async (base, seen) => {
      assert.deepEqual(await runCli(bin, ["delete", "metric", "api", "--cascade"], base, { readAfter: 0 }), { code: 0, out: "Deleted metric api\n", err: "" });
      assert.equal((await runCli(bin, ["delete", "page", "hello", "--console-made"], base)).code, 0);
      assert.equal((await runCli(bin, ["delete", "page"], base)).code, 2);
      assert.deepEqual(seen, ["DELETE /api/v1/metrics/api?cascade=true", "DELETE /api/v1/pages/hello?console_made=true"]);
    },
  );
  await withServer(
    (_req, res) => res.writeHead(409, { "content-type": "application/problem+json" }).end('{"title":"in_use"}'),
    async (base) => assert.equal((await runCli(bin, ["delete", "metric", "api"], base)).code, 1),
  );
});

test("an apply answered by something else fails", async () => {
  await withServer(
    (_req, res) => res.setHeader("content-type", "text/html").end("<html></html>"),
    async (base) => assert.equal((await runCli(bin, ["apply", "-f", "-"], base)).code, 1),
  );
});

test("a missing file and an unreachable server are one line each, not a stack trace", async () => {
  const base = "http://127.0.0.1:9";
  const missing = await runCli(bin, ["apply", "-f", "/no/such/observer.yaml"], base);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /^Cannot open .*observer\.yaml: no such file\n$/); // Windows names the whole path
  const r = await runCli(bin, ["export"], base);
  assert.equal(r.code, 1);
  assert.match(r.err, /^Cannot reach http:\/\/127\.0\.0\.1:9 \(.+\)\. Check OBSERVER_API_URL and your network\.\n$/);
});
