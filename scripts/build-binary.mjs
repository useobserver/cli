#!/usr/bin/env bun
// Observer CLI — Bun single-binary build script.
//
// `bun compile --trim` turns the entry point and everything it imports into
// machine code and leaves out the parts of Bun the CLI never uses, so the file
// is far smaller than from a plain `bun build --compile` (Linux x64: 35 MB, not
// 109).
// See https://bun.com/docs/compiler/size.
//
// It only builds for the system it runs on. The release workflow
// (tools/mirror-cli/templates/release.yml in the monorepo) therefore runs this
// once on each system, and runs the tests against the file it made: `--trim` is
// marked experimental, and a part that is missing only shows when it is used.
//
// Usage:
//   bun run build:binary
//   OBSERVER_CLI_BIN=dist/observer-<os>-<arch> node --test   # test that file
//
// Output: dist/observer-<os>-<arch>[.exe]

import { mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = resolve(ROOT, "dist");

// `bun compile` came with this version.
const MIN_BUN = "1.5.0";

const OUTPUTS = {
  "linux/x64": "observer-linux-x64",
  "linux/arm64": "observer-linux-arm64",
  "darwin/x64": "observer-darwin-x64",
  "darwin/arm64": "observer-darwin-arm64",
  "win32/x64": "observer-windows-x64.exe",
};

const host = `${process.platform}/${process.arch}`;
const out = OUTPUTS[host];
if (!out) {
  console.error(`Unsupported system: ${host}. Supported: ${Object.keys(OUTPUTS).join(", ")}`);
  process.exit(2);
}
if (!Bun.semver.satisfies(Bun.version, `>=${MIN_BUN}`)) {
  console.error(`Bun ${MIN_BUN} or newer is needed to build the binary (this is ${Bun.version}).`);
  process.exit(2);
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

const outPath = join(DIST, out);
const { exitCode } = Bun.spawnSync(
  [
    process.execPath,
    "compile",
    "--trim",
    "--minify",
    "--sourcemap=none",
    // On before `bun compile` too, where it was the default: a `.env` beside
    // the document may hold OBSERVER_API_KEY.
    "--compile-autoload-dotenv",
    join(ROOT, "bin.mjs"),
    `--outfile=${outPath}`,
  ],
  { cwd: ROOT, stdout: "inherit", stderr: "inherit" },
);
if (exitCode !== 0) process.exit(exitCode ?? 1);
console.log(`✓ ${outPath} (${(statSync(outPath).size / 1e6).toFixed(1)} MB)`);
