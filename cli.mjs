#!/usr/bin/env node
// Observer config-as-code CLI — apply/export an Observer config document
// through the public API. Zero runtime dependencies (Node built-in fetch + fs).
//
//   observer apply  -f observer.yaml [--dry-run] [--prune]
//   observer export [--all] [--format yaml] [-o observer.yaml]
//   observer delete <metric|service|slo|page> <key or id> [--cascade] [--console-made]
//   observer --version | --help
//
// Env:
//   OBSERVER_API_URL   base URL (default https://use.observer)
//   OBSERVER_API_KEY   obs_pub_… key with write:config / read:config
//
// Exit codes: 0 ok · 1 validation failure / error · 2 usage error.

import { readFileSync, writeFileSync } from "node:fs";
import pkg from "./package.json" with { type: "json" };

export const VERSION = pkg.version;

// Canonical API host, matching the OpenAPI spec and the docs. The legacy
// https://api.use.observer host still serves the same API, so an
// OBSERVER_API_URL pinned to it keeps working.
export const DEFAULT_API_URL = "https://use.observer";

// Base URL for API calls: OBSERVER_API_URL when set (any host, including the
// legacy api. one), else the default. Trailing slashes are dropped so the
// `${base}/api/v1/...` join never doubles them.
export function resolveBaseUrl(envValue) {
  const v = envValue == null || envValue === "" ? DEFAULT_API_URL : envValue;
  return v.replace(/\/+$/, "");
}

// A warning for a base URL that would send the API key in cleartext: anything
// that is not https, except a loopback host. Not an error, so existing setups
// (a self-hosted server on a private http address) keep working.
export function insecureBaseUrlWarning(base) {
  let u;
  try {
    u = new URL(base);
  } catch {
    return `OBSERVER_API_URL is not a valid URL: ${base}`;
  }
  if (u.protocol === "https:") return null;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || /^127\./.test(host)) return null;
  return `warning: OBSERVER_API_URL (${u.protocol}//${u.host}) is not https; your API key is sent unencrypted.`;
}

// What is wrong with the API key before anything is sent, or null.
export function apiKeyProblem(key) {
  if (!key) return "OBSERVER_API_KEY is not set. Create a key in the console under Developers (keys come with Starter and every larger plan), then: export OBSERVER_API_KEY=obs_pub_...";
  if (key.startsWith("obs_live_")) return "OBSERVER_API_KEY holds an agent's key (obs_live_), which only lets an agent report in. Create an API key in the console under Developers.";
  return null;
}

// `observer apply` with nothing to read waits for somebody to type, which looks like it hangs.
export const READS_KEYBOARD = "Reading the document from your keyboard; end it with Ctrl-D. Did you mean: observer apply -f observer.yaml?";

// What `observer delete` takes, and the API path of each. The plural works too.
const DELETE_KINDS = { metric: "metrics", service: "services", slo: "slos", page: "pages" };

// Pure arg parser. Never throws / exits — collects unrecognized tokens into
// `unknown` so main() can reject them. Flags that consume a value refuse to
// swallow a following flag (so `apply -f --dry-run` is a usage error, not a
// readFileSync('--dry-run') ENOENT). `-` is the explicit stdin marker.
export function parseArgs(argv) {
  const a = { cmd: argv[0], file: null, out: null, dryRun: false, prune: false, all: false, format: "json", unknown: [] };
  if (a.cmd === "delete") return parseDeleteArgs(argv, a);
  for (let i = 1; i < argv.length; i++) {
    const t = argv[i];
    if (t === "-f" || t === "--file" || t === "-o" || t === "--out" || t === "--format") {
      const v = argv[i + 1];
      if (v === undefined || (v.startsWith("-") && v !== "-")) {
        a.unknown.push(`${t} (missing value)`);
        continue;
      }
      i++;
      if (t === "-f" || t === "--file") a.file = v;
      else if (t === "-o" || t === "--out") a.out = v;
      else a.format = v;
    } else if (t === "--dry-run") a.dryRun = true;
    else if (t === "--prune") a.prune = true;
    else if (t === "--all") a.all = true;
    else if (t === "-" || !t.startsWith("-")) {
      if (!a.file) a.file = t;
      else a.unknown.push(t);
    } else a.unknown.push(t);
  }
  return a;
}

// `delete` names exactly one thing: `kind` is the API path, `target` its key or
// id. What is missing or not a kind lands in `unknown`, like a wrong flag.
function parseDeleteArgs(argv, a) {
  const words = [];
  for (const t of argv.slice(1)) {
    if (t === "--cascade") a.cascade = true;
    else if (t === "--console-made") a.consoleMade = true;
    else if (t.startsWith("-") || words.length === 2) a.unknown.push(t);
    else words.push(t);
  }
  const [kind, target] = words;
  const noun = Object.keys(DELETE_KINDS).find((k) => k === kind || DELETE_KINDS[k] === kind);
  if (kind && !noun) a.unknown.push(`${kind} (one of ${Object.keys(DELETE_KINDS).join(", ")})`);
  else if (!kind || !target) a.unknown.push(`delete (missing ${kind ? `the ${noun}'s key or id` : "what to delete"})`);
  else Object.assign(a, { noun, kind: DELETE_KINDS[noun], target });
  return a;
}

// The answer to a delete. The API names its own options in a refusal; here
// they are flags. Pure (testable).
export function formatDeleteResponse(res, json, { noun, target }) {
  if (res?.ok && json?.deleted !== true) return NOT_OBSERVER.replace("applied", "deleted");
  if (res?.ok) return `Deleted ${noun} ${json.config_key ?? target}`;
  return formatProblem(res, json).replaceAll("cascade=true", "--cascade").replaceAll("console_made=true", "--console-made");
}

// A failed request (any non-2xx) as one readable block: the RFC 7807 title,
// status and detail, the per-item `errors` when there are any, and when to
// retry for a 429. Pure (testable). `res` is { status, statusText }.
export function formatProblem(res, json) {
  const status = res?.status ?? 0;
  const p = json && typeof json === "object" ? json : null;
  const title = p?.title ?? (res?.statusText || "request failed");
  const lines = [`Error ${status}: ${title}${p?.detail ? ` — ${p.detail}` : ""}`];
  if (Array.isArray(p?.errors)) for (const e of p.errors) lines.push(`  ✗ ${e.path}: ${e.message}`);
  if (status === 429) {
    const after = p?.retry_after ?? res?.retryAfter;
    if (after != null && after !== "") lines.push(`Rate limited: retry after ${after}s.`);
  }
  if (p?.upgrade?.url) lines.push(`Upgrade${p.upgrade.label ? ` to ${p.upgrade.label}` : ""}: ${p.upgrade.url}`);
  return lines.join("\n");
}

// A 2xx answer that is not JSON did not come from the API (a proxy, a login
// page, a wrong OBSERVER_API_URL), so nothing was applied.
const NOT_OBSERVER = "The server's answer is not from the Observer API. Nothing was applied; check OBSERVER_API_URL.";

// The output for an apply response: the plan / result on success, the config
// validation errors on a 422 config_invalid, and the problem otherwise (a 403
// or 429 is not a validation failure and must not read as "Applied: 0").
export function formatApplyResponse(res, json) {
  if (res?.ok && !json) return NOT_OBSERVER;
  if (res?.ok) return formatResult(json);
  if (res?.status === 422 && json?.title === "config_invalid") return formatResult(json);
  return formatProblem(res, json);
}

// Human-readable rendering of an apply response. Pure (testable).
export function formatResult(json) {
  if (!json) return "no response";
  // Non-fatal server warnings (e.g. an unmanaged top-level key like
  // `incidents`) are appended to both the error and the plan/apply output.
  const warnings = Array.isArray(json.warnings) && json.warnings.length
    ? `\nWarnings:\n${json.warnings.map((w) => `  ! ${w.path}: ${w.message}`).join("\n")}`
    : "";
  if (json.errors) {
    const lines = json.errors.map((e) => `  ✗ ${e.path}: ${e.message}`);
    return `Config invalid (${json.errors.length} error${json.errors.length === 1 ? "" : "s"}):\n${lines.join("\n")}${warnings}`;
  }
  const s = json.summary ?? {};
  // `referenced`: existing metrics the document names without defining them
  // (never created or changed), reported by servers that support references.
  const head = `${json.dry_run ? "Plan" : "Applied"}: ${s.created ?? 0} created, ${s.updated ?? 0} updated, ${s.unchanged ?? 0} unchanged${s.pruned ? `, ${s.pruned} pruned` : ""}${s.referenced ? `, ${s.referenced} existing referenced` : ""}`;
  const detail = [];
  for (const [bucket, items] of Object.entries(json.diff ?? {})) {
    for (const it of items) {
      if (it.action === "unchanged") continue;
      const sym = it.action === "create" ? "+" : it.action === "prune" ? "-" : "~";
      detail.push(`  ${sym} ${bucket.replace(/s$/, "")} ${it.key}`);
    }
  }
  return (detail.length ? `${head}\n${detail.join("\n")}` : head) + warnings;
}

// What went wrong when no answer came at all: a file that can't be read or
// written, or a server that can't be reached. One line, no stack trace. Pure.
export function formatFailure(e, base) {
  if (e?.unreachable) {
    const why = e.cause?.code || e.cause?.message || e.code;
    return `Cannot reach ${base}${why ? ` (${why})` : ""}. Check OBSERVER_API_URL and your network.`;
  }
  if (e?.syscall && e?.path) return `Cannot ${e.syscall === "open" || e.syscall === "read" ? "open" : e.syscall} ${e.path}: ${e.code === "ENOENT" ? "no such file" : e.code}`;
  return `Error: ${e?.message ?? e}`;
}

const HELP = `observer ${VERSION} — Observer config-as-code CLI

Usage:
  observer apply  -f <file> [--dry-run] [--prune]            apply (or plan) a config document
  observer export [--all] [--format yaml|json] [-o <file>]   dump current config
  observer delete <kind> <key or id> [--cascade] [--console-made]
                                                             delete one metric, service, slo or page
  observer --version                                         print version
  observer --help                                            print this help

Delete:
  --cascade        also delete or detach what depends on it (a metric's SLOs, a page's subscribers)
  --console-made   also when it was made in the console, not by a config document
  export --all lists the keys, console-made ones included.

Environment:
  OBSERVER_API_URL   API base URL (default ${DEFAULT_API_URL})
  OBSERVER_API_KEY   obs_pub_… key with write:config / read:config

Exit codes: 0 ok · 1 validation/error · 2 usage error.`;

// Text for console.log and console.error, which add the last newline themselves.
const line = (text) => text.replace(/\n$/, "");

// A request that got no answer. Node and Bun word that differently, so it is
// marked here and formatFailure needs to know neither wording.
async function request(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    throw Object.assign(e, { unreachable: true });
  }
}

function env(name, fallback) {
  const v = process.env[name];
  return v == null || v === "" ? fallback : v;
}

// version/help are only honored as the LEADING token. Matching them anywhere
// in argv would let `observer apply -f prod.yaml --version` print the version
// and exit 0 WITHOUT applying — a silent no-op apply that reads as success.
const isVersionToken = (t) => t === "version" || t === "--version" || t === "-v";
const isHelpToken = (t) => t === "help" || t === "--help" || t === "-h";

export async function main(argv = process.argv.slice(2)) {
  // exitCode, never process.exit(): that drops what a pipe has not read yet, and
  // only the first 64 KB of a long export got through.
  try {
    process.exitCode = await run(argv);
  } catch (e) {
    console.error(formatFailure(e, resolveBaseUrl(process.env.OBSERVER_API_URL)));
    process.exitCode = 1;
  }
}

// Runs one command and returns its exit code.
async function run(argv) {
  const first = argv[0];
  if (isVersionToken(first)) {
    console.log(VERSION);
    return 0;
  }
  if (argv.length === 0) {
    console.log(HELP);
    return 2;
  }
  if (isHelpToken(first)) {
    console.log(HELP);
    return 0;
  }

  const args = parseArgs(argv);
  if (args.unknown.length) {
    console.error(`unrecognized argument(s): ${args.unknown.join(", ")}\n`);
    console.error(HELP);
    return 2;
  }

  const base = resolveBaseUrl(process.env.OBSERVER_API_URL);
  const insecure = insecureBaseUrlWarning(base);
  if (insecure) console.error(insecure);
  const key = env("OBSERVER_API_KEY");
  const keyIssue = apiKeyProblem(key);
  if (keyIssue) {
    console.error(keyIssue);
    return 2;
  }
  const authHeaders = { Authorization: `Bearer ${key}` };

  if (args.cmd === "apply") {
    if (!args.file && process.stdin.isTTY) console.error(READS_KEYBOARD);
    const body = readFileSync(args.file && args.file !== "-" ? args.file : 0, "utf8"); // file, or stdin for none or "-"
    const qs = new URLSearchParams();
    if (args.dryRun) qs.set("dryRun", "true");
    if (args.prune) qs.set("prune", "true");
    const res = await request(`${base}/api/v1/config/apply?${qs}`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "text/yaml" },
      body,
    });
    const json = await res.json().catch(() => null);
    const out = formatApplyResponse({ ok: res.ok, status: res.status, statusText: res.statusText, retryAfter: res.headers.get("retry-after") }, json);
    // Plans and validation errors go to stdout as before; other failures
    // (auth, plan, rate limit, server) to stderr.
    const applied = res.ok && json !== null;
    if (applied || json?.title === "config_invalid") console.log(line(out));
    else console.error(line(out));
    return applied ? 0 : 1;
  }

  if (args.cmd === "export") {
    const qs = new URLSearchParams();
    if (args.all) qs.set("all", "true");
    qs.set("format", args.format === "yaml" ? "yaml" : "json");
    const res = await request(`${base}/api/v1/config/export?${qs}`, { headers: authHeaders });
    if (!res.ok) {
      const json = await res.json().catch(() => null);
      console.error(`export failed. ${formatProblem({ status: res.status, statusText: res.statusText, retryAfter: res.headers.get("retry-after") }, json)}`);
      return 1;
    }
    const text = args.format === "yaml" ? await res.text() : JSON.stringify(await res.json(), null, 2);
    if (args.out) writeFileSync(args.out, text);
    else console.log(line(text));
    return 0;
  }

  if (args.cmd === "delete") {
    const qs = new URLSearchParams();
    if (args.cascade) qs.set("cascade", "true");
    if (args.consoleMade) qs.set("console_made", "true");
    const res = await request(`${base}/api/v1/${args.kind}/${encodeURIComponent(args.target)}?${qs}`, { method: "DELETE", headers: authHeaders });
    const json = await res.json().catch(() => null);
    const deleted = res.ok && json?.deleted === true;
    const out = formatDeleteResponse({ ok: res.ok, status: res.status, statusText: res.statusText, retryAfter: res.headers.get("retry-after") }, json, args);
    if (deleted) console.log(line(out));
    else console.error(line(out));
    return deleted ? 0 : 1;
  }

  console.error(`unknown command: ${args.cmd}\n`);
  console.error(HELP);
  return 2;
}

// Only run when invoked directly as `node cli.mjs` (so tests can import the pure
// helpers). The compiled binary + npx entry is bin.mjs, which calls main(). In
// that binary every module has the entry's URL, so the URL alone is not enough:
// it ran each command twice, two applies at the same moment. By name, because
// importing node:url for a full comparison makes the binary 5 MB bigger.
if (process.argv[1]?.endsWith("cli.mjs") && import.meta.url.endsWith("/cli.mjs")) main();
