# Papilot 3

Papilot is an AI workspace for writing LaTeX papers with coding agents. Papilot 3 is a full
rewrite of [Papilot](https://github.com/PapilotAI/papilot) and is under active development. It
is not ready for everyday use yet. Use [Papilot 0.x](https://github.com/PapilotAI/papilot/releases)
until this repository publishes a release.

> [!NOTE]
> Papilot 3 is an unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code)
> source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. See
> [TRADEMARK.md](./TRADEMARK.md).

## Status and plans

- [Migration guide and separation rules](./docs/papilot/README.md)
- [Feature parity checklist](./docs/papilot/parity.md)
- [Target architecture](./docs/papilot/architecture.md)
- [Development, CI and upstream sync](./docs/papilot/development.md)
- [Self-hosted relay](./docs/papilot/relay.md)

Papilot-specific code lives under `papilot/`. The rest of the tree tracks upstream T3 Code and
is merged regularly, so most upstream documentation under `docs/` still applies.

## License

The source code is available under the [MIT License](./LICENSE), which also covers the upstream
T3 Code source. The license does not grant rights to T3 Tools, Inc.'s names or logos.
