# rinka native host Go replacement

## Goal

Replace the 15 TypeScript runtime files under `native-host/src` with a Go native host and remove runtime Node.js from the host launch path. Firefox extension JavaScript remains in place. Node.js 22 is still used for extension tests and packaging tools.

## Implementation layout

- `native-host/go.mod` declares Go 1.23 and no third-party modules.
- `native-host/cmd/rinka-host/main.go` is the single executable entrypoint.
- `native-host/internal` separates configuration, Native Messaging framing, MCP/HTTP, backend transport, capabilities, audit, macros, errors, and tool execution.
- The implementation has 15 non-test Go files. The reviewed 27-tool catalog is embedded from `native-host/internal/tools/definitions.json` rather than transcribed into Go literals.
- `tools/build-host.sh` builds `native-host/bin/rinka-host` with `CGO_ENABLED=0`, `-trimpath`, and fixed build metadata. The binary directory is ignored by Git and excluded from the reviewable source ZIP.

## Compatibility boundary

- Native Messaging uses a 4-byte little-endian length plus UTF-8 JSON, with a 32 MiB frame limit.
- HTTP accepts `POST /mcp`, Bearer authentication, the Origin allowlist, and a 1 MiB request-body limit.
- MCP reports protocol `2025-06-18`, server `rinka` version `0.5.0`, and the existing 27 tools.
- READ/WRITE, macro-admin, optional capability, and storage-area consent checks remain fail-closed.
- Addon response validation, untrusted-content wrapping, audit redaction and rotation, and structured errors remain host-side responsibilities.
- Saved macro naming, locking, atomic replacement, masking, deletion, and the local CLI remain supported.

## Launch and installation

The shell launcher resolves the installed tree and executes the Go binary. `RINKA_HOST_BIN` can select an absolute executable path for repo-direct execution; the launcher consumes and unsets it before starting the host. Legacy `RINKA_NODE` is not a runtime configuration option.

The Generic Linux installer, Nix wrapper, and distribution builder all use the compiled binary. Runtime host launch does not invoke Node.js. Building from source still requires Go 1.23 or later, and packaging or retained Node tests require Node.js 22.

## Verification boundary

Go tests and retained Node tests cover different layers. Removed host-dependent TypeScript suites are not represented as ported tests, and one-to-one behavioral parity is not claimed. See [GO-HOST-TESTING.md](GO-HOST-TESTING.md) for current counts, local evidence, and CI gates. Merge and release remain separate approvals.
