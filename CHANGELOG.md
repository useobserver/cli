# Changelog

What changed in the Observer CLI. Versions follow [semver](https://semver.org). The notes of
1.1.2 and older are on the [Releases page](https://github.com/useobserver/cli/releases).

## Unreleased

- `observer delete` removes one metric, service, SLO or page by its key, for example `observer delete metric api-latency`. Before, the only way was `apply --prune`, which removes everything the document no longer names. If something else depends on it, the CLI says what and waits for `--cascade`. Things made in the console need `--console-made`.
- When a file is missing or the server can't be reached, the CLI says so in one sentence. Before, it printed a stack trace.
