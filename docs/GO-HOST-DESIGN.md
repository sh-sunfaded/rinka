# rinka native host Go replacement (short design)

## Goal

Replace the 15 TypeScript files in `native-host/src` with Go implementations and produce one native host binary. Firefox extension JavaScript remains unchanged. Runtime Node.js is removed.

## Compatibility boundary

- Native Messaging: 4-byte little-endian length + UTF-8 JSON, 32 MiB frame limit.
- HTTP: POST `/mcp` only, Bearer auth, Origin allowlist, 1 MiB body limit.
- MCP: protocol `2025-06-18`, server `rinka` version `0.5.0`, 27 tools.
- READ/WRITE and macro-admin guards, optional capability and storage-area consent.
- Fail-closed addon response validation, untrusted-content wrapping, audit redaction and rotation.
- Named macro file format, locking, atomic replacement, masking and local CLI.

## Implementation

- Go standard library only; root `go.mod` uses Go 1.23.
- Files under `native-host/src` keep the existing responsibility split, with `.go` suffixes.
- Tool definitions are extracted verbatim from the current TypeScript into embedded JSON to avoid transcription drift.
- Backend transport has a small generic interface. Response validation remains in the host before tool execution.
- The launcher executes the compiled Go binary. Nix and distribution builds compile it; TypeScript is retained only for unrelated extension and packaging tools.

## Verification

1. RED: add Go tests and CI wiring without implementation; confirm the expected compile failure.
2. GREEN: add the Go implementation, replace host TypeScript and migrate host-dependent tests; run the same CI.
3. Verify branch readback and CI status. Do not merge without separate approval.

Local sandbox has no Go toolchain, so compile and test evidence comes from GitHub Actions, not from an unrun local claim. The consolidated test entrypoint and the explicit coverage boundary are recorded in `docs/GO-HOST-TESTING.md`; removed TypeScript host suites are not represented as ported tests.
