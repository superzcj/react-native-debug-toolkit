# Domain Glossary

## Core concepts

- **Feature** — An in-app debug capability such as Network, Console, Native, Navigation, Track, State, Environment, Accounts, or Clipboard.
- **HubClient** — The App-side transport. It opens the current runtime Session, batches events, and retries in memory with sequence/ACK protection.
- **Session** — One App runtime connected to a Hub.
- **Event** — A normalized debug record with a sequence number.
- **Hub** — The local HTTP process that persists sessions in SQLite (`node:sqlite`), exposes CLI APIs, and serves the human Web Console. Developers usually run it locally with `hub dev`.

## Architecture

- **Host & Feature Registry** (`src/core/`) manages configuration normalization, feature lifecycle, snapshots, and subscriptions.
- **Feature Factories** (`src/features/`) create independent Toolkit features such as `createNetworkFeature`, `createStateFeature`, and `createLogChannelFeature`.
- **HubClient** (`src/utils/HubClient.ts`) manages App-to-Hub session transport over protocol v3.
- **Hub** (`node/hub/`) owns the HTTP/SSE protocol, SQLite session storage (`session.db`), retention, CLI commands, and Web Console. Storage selects bounded evidence from the event window using occurrence time.
- **CLI** (`debug-toolkit diagnose`) discovers Hubs, resolves one target, and advances one resumable action at a time, with `inspect` and bounded `tail` supporting targeted evidence reads.
- **Repository Skill** is the AI entry point. The canonical file is `node/hub/skills/react-native-debug-toolkit/SKILL.md`. `debug-toolkit init` copies it to `.agents/skills/react-native-debug-toolkit/SKILL.md` and maintains a marked section in `AGENTS.md`.

## Module boundaries

- `src/core/` — Toolkit host initialization, configuration validation, and feature orchestration.
- `src/features/` — Independent feature factories and tab UIs.
- `src/presets/` — Optional standalone channel presets (e.g. `./presets/vehicle`).
- `src/utils/` — Runtime utilities, storage adapters, HTTP interception, and Hub transport.
- `node/hub/` — Hub server, SQLite storage, CLI, and Web Console.
