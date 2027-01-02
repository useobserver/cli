# Changelog

What changed in the Observer CLI. Versions follow [semver](https://semver.org). The notes of
1.1.2 and older are on the [Releases page](https://github.com/useobserver/cli/releases).

## Unreleased

### Clearer answers

- `observer apply` without a file says that it reads from your keyboard, and how to name a file. Before, it waited and said nothing.
- When `OBSERVER_API_KEY` is missing, the CLI says where to create a key. When it holds an agent's key, it says so before anything is sent.

## 1.2.0 (2026-12-31)

This release makes the program much smaller, adds a way to delete a single thing, and fixes two faults of the downloaded program. There is nothing to change when you upgrade.

### A smaller program

- The program takes about 35 MB on Linux, where it took about 100, and 32 to 35 MB on a Mac, where it took about 60. On Windows it is 67 MB instead of 113.
- The install script downloads a compressed copy of about 14 MB. For Windows there is now a zip of 22 MB.
- The Linux program for Intel and AMD also runs on processors from before 2013. The old one stopped there with "Illegal instruction".

### Delete one thing

- `observer delete` removes one metric, service, SLO or page by its key, for example `observer delete metric api-latency`. Before, the only way was `apply --prune`, which removes everything the document no longer names.
- If something else depends on it, the CLI says what and waits for `--cascade`. Things made in the console need `--console-made`.

### Fixed in the downloaded program

- Each command is sent once. Before, the program sent it twice, so every `observer apply` reached Observer two times.
- A long `observer export` into a pipe arrives whole. Before, its end could be missing. An export written with `-o` was always complete.

### Clearer answers

- When a file is missing or the server can't be reached, the CLI says so in one sentence. Before, it printed a stack trace.
- When something other than Observer answers, such as a proxy or a login page, `observer apply` says that nothing was applied. Before, it could look like a success.
- The CLI warns you when `OBSERVER_API_URL` is not https, because your API key would travel unencrypted.

### Installing

- The install script checks the download against the release's checksums and stops if they differ.
