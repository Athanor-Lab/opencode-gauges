# Contributing

Bugs and ideas are welcome in the [issues](https://github.com/Athanor-Lab/opencode-gauges/issues). For a security problem, see [SECURITY.md](SECURITY.md) instead.

To change the code:

1. Set it up as in [docs/development.md](docs/development.md).
2. Make one change at a time, with a test that fails without it.
3. Add a line to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) when people who use the plugin will notice.
4. Open a pull request against `master`. The tests run on Linux, macOS and Windows, and they have to pass. `bun run test:live` tries the plugin in your own OpenCode, without an account.

> [!NOTE]
> GitHub has been [short of Macs](https://github.com/orgs/community/discussions/211885) since November 2026, and the tests that need one often never start. Until that's over, we run the macOS tests ourselves. No pull request skips them: once we have read your code, the result shows up as `Test (macOS)`. You don't need a Mac.

For a big change, open an issue first, so that nobody works for nothing. The rules for versions and releases are in [AGENTS.md](AGENTS.md).
