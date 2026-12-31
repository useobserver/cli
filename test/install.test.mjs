// install.sh with stubbed curl, sudo and uname on PATH: checksum verification
// of the plain and the compressed file, and the root-owned install in the sudo
// branch.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// install.sh is for Linux and macOS; the release also runs these tests on Windows.
const test = (name, options, fn = options) => nodeTest(name, { skip: process.platform === "win32" || options.skip }, fn);

const script = new URL("../install.sh", import.meta.url).pathname;
const BINARY = "#!/bin/sh\necho observer 9.9.9\n";

function setup({ sums, writable = true, gz = null }) {
  const root = mkdtempSync(join(tmpdir(), "obs-install-"));
  const stubs = join(root, "stubs");
  const dest = join(root, "dest");
  mkdirSync(stubs);
  mkdirSync(dest);
  writeFileSync(join(root, "binary"), BINARY);
  if (gz) writeFileSync(join(root, "binary.gz"), gz);
  if (sums !== null) writeFileSync(join(root, "sums"), sums);
  const sh = (name, body) => {
    writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(stubs, name), 0o755);
  };
  // curl ... URL -o OUT
  sh(
    "curl",
    `url=""; out=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; http*) url="$1"; shift;; *) shift;; esac; done
case "$url" in
  *SHA256SUMS.txt) [ -f "${root}/sums" ] || exit 22; cp "${root}/sums" "$out";;
  *.gz) [ -f "${root}/binary.gz" ] || exit 22; cp "${root}/binary.gz" "$out";;
  *) echo plain >> "${root}/curl.log"; cp "${root}/binary" "$out";;
esac`,
  );
  // Pretend to be root: log the call, then let it write into the directory.
  sh("sudo", `echo "$@" >> "${root}/sudo.log"\nchmod 755 "${dest}"\nexec "$@"`);
  if (!writable) chmodSync(dest, 0o555);
  const run = () =>
    spawnSync("/bin/sh", [script], {
      env: { PATH: `${stubs}:${process.env.PATH}`, HOME: root, OBSERVER_INSTALL_DIR: dest },
      encoding: "utf8",
    });
  return { root, dest, run };
}

const digest = createHash("sha256").update(BINARY).digest("hex");
const asset = () => `observer-${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;

test("install.sh installs when the digest matches SHA256SUMS.txt", () => {
  const t = setup({ sums: `${digest}  ${asset()}\n` });
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(t.dest, "observer")));
});

test("install.sh refuses a binary whose digest is not in SHA256SUMS.txt", () => {
  const t = setup({ sums: `${"0".repeat(64)}  ${asset()}\n` });
  const r = t.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /mismatch/);
  assert.equal(existsSync(join(t.dest, "observer")), false);
});

test("install.sh takes the compressed file when the release has one", () => {
  const gz = gzipSync(BINARY);
  const sum = createHash("sha256").update(gz).digest("hex");
  const t = setup({ gz, sums: `${digest}  ${asset()}\n${sum}  ${asset()}.gz\n` });
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Checksum verified/);
  assert.equal(readFileSync(join(t.dest, "observer"), "utf8"), BINARY);
  assert.equal(existsSync(join(t.root, "curl.log")), false, "the plain file was downloaded too");
});

test("install.sh refuses a compressed file whose digest is not in SHA256SUMS.txt", () => {
  const t = setup({ gz: gzipSync(BINARY), sums: `${digest}  ${asset()}\n${"0".repeat(64)}  ${asset()}.gz\n` });
  const r = t.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /mismatch/);
  assert.equal(existsSync(join(t.dest, "observer")), false);
});

test("install.sh refuses when SHA256SUMS.txt has no line for the asset", () => {
  const t = setup({ sums: `${digest}  observer-other\n` });
  const r = t.run();
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(join(t.dest, "observer")), false);
});

test("install.sh warns and continues when the release has no SHA256SUMS.txt, unless required", () => {
  const t = setup({ sums: null });
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /could not verify/i);
});

test("install.sh uses sudo install, not mv, when the directory is not writable", { skip: process.getuid?.() === 0 }, () => {
  const t = setup({ sums: `${digest}  ${asset()}\n`, writable: false });
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  const log = readFileSync(join(t.root, "sudo.log"), "utf8");
  assert.match(log, /install -m 0755/);
  assert.doesNotMatch(log, /\bmv\b/);
});
