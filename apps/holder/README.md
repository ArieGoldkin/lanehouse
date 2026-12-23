# Lanehouse terminal holder

Run the holder on macOS with Bun 1.4.5. The state directory must be private and its Unix socket path must fit within 103 bytes.

```sh
bun run holder --state-dir /tmp/lanehouse-holder-test
bun test apps/holder/test
bun --no-env-file apps/holder/scripts/soak.ts --seconds 3600 --runs 3
```

Use a fresh state directory for a standalone holder you intend to stop. The soak creates its own state, starts 20 noninteractive shell fixtures and kills only the client processes it starts. It emits JSON counters and resource samples. Use `--seconds 600 --runs 2` for the shorter iterations. The soak waits for final output and one exit for every terminal before shutting down its holder.

## Server integration

- `ensureHolder(stateDir)` authenticates against the published generation or starts a detached candidate. A compatible running holder keeps its PTYs. `HolderClient.connect(stateDir)` connects without starting a holder. An incompatible handshake returns `UNSUPPORTED_VERSION`, and the owner-only launch record supplies the running version.
- Register an `onFrame` handler before `inventory(true)`. Stage live inventory changes until the returned snapshot is applied. Ignore sequences covered by that snapshot and re-list on `inventory-resync`. Submit spawn ordinals in increasing order for each holder epoch. Following an ambiguous spawn result, reconcile the retained ID and admitted high-water mark.
- Pass `env` on each spawn. Build it from the login environment captured at server entry and omit keys the server marks private. The holder supplies `TERM=xterm-256color` and keeps environment values out of descriptors and inventory. A legacy request with no `env` starts with only the holder-supplied `TERM`.
- Register terminal listeners before `attach`. A fresh renderer starts on the returned grid. Apply each output write before the next resize and before acknowledging the resulting sequence. With protocol 1.1 the server attaches read-only and calls `claim` on the existing subscription after the holder's `live` marker and applied replay ACK. This lets a waiting viewer take control without replacing its replay stream. After a truncated fresh replay, request `redraw` once the cut is applied and retain the incomplete-history indicator.
- Pass the last applied sequence only while the same renderer is available. On `resync`, attach again with the appropriate cursor. The holder gives one subscription write authority per terminal. Release it with `detach`.
- Use `client.closed` and `reconnectHolder` to discover a reconnect or generation change. Re-list and resume on the same epoch, and mark old terminal identities lost on a changed epoch. A disconnect during a mutation can raise `HolderDisconnected` with `outcomeUnknown`. Reconcile durable operations by ID and inventory. Leave input and signals for the caller to issue again.
- For a planned holder change, authenticate and request `drain` with `action: "begin"`. Wait for existing sessions or explicitly stop them. Request `drain` with `action: "shutdown"` once the active count reaches zero.

## Design choices

The separate Bun process preserves PTYs across server changes. It holds raw output and ordered grid changes in memory so replay can preserve geometry and avoid persistent terminal content. The private Unix connection authenticates every operation with a launch-scoped token. The macOS process adapter checks the start identity and session before signaling an owned process. [The architecture page](../../docs/architecture.md) says how it fits with the server; the message shapes and limits are in `packages/contracts/src/holder.ts`.
