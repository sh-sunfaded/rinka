# rinka English AMO listing

- Status: approved wording, not submitted to AMO
- Category: `Web Development` (only category)
- name and Add-on URL availability: unconfirmed; check before submission
- release gate: move privacy links to an approved release tag, then pass the real Nix build, Firefox observation, AMO validator, and reviewer manual review

## English listing

### Name

rinka

### Summary

Bridge Firefox to Vibe Work through a native host and MCP. OFF/READ/WRITE modes, 27 tools, and saved macros. Manual native-host setup required. Linux/NixOS and Firefox 140+.

### Description

Rinka connects Firefox to a Vibe Work Custom MCP Connector through a required native host.

- Switch OFF, READ, and WRITE from the toolbar to control 13 read tools, 13 write tools, and one macro tool
- Manage named macros through the local CLI and MCP, with dry runs and per-step guards
- Supports Generic Linux and Nix/NixOS. Windows, macOS, and Android are outside this release's scope
- Requires Firefox 140 or later and manual native-host installation and configuration
- Tab data, page text, screenshots, and storage values can reach the native host and Vibe Work when the corresponding tools are called
- Remote connections through Funnel or an HTTPS proxy send page data away from your machine
- `page_fill`, `Authorization`, `fetch_page`, and all four storage areas are OFF by default and require individual opt-in
- No arbitrary JavaScript evaluation tool is provided. WRITE target and origin guards remain in place, and page bodies are excluded from audit logs

Synthetic events have `isTrusted:false` and may not work on every site. Macro response limits and paging do not cancel execution or roll back side effects.

Privacy, support, and license:

- [English privacy policy](https://github.com/sh-sunfaded/rinka/blob/883f40affab346c4f4206bad2b05d2dddc65bfa0/docs/PRIVACY.en.md)
- [Support: GitHub Issues](https://github.com/sh-sunfaded/rinka/issues)
- Apache-2.0
