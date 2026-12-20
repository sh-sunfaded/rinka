# rinka support

Support is provided best-effort through [GitHub Issues](https://github.com/sh-sunfaded/rinka/issues). This is not a paid support contract and no response-time SLA is promised.

Before opening an issue, collect the following:

- rinka version, Firefox version, OS, and whether the setup uses Generic Linux, Nix, or NixOS
- OFF/READ/WRITE mode, the tool or macro step involved, and the structured error code if present
- the output of `rinka-host.sh check` and `rinka-host.sh diagnose`, with URLs and other sensitive values redacted
- minimal reproduction steps and the expected versus actual result

Please do not post Bearer tokens, private keys, cookies, passwords, page data, saved macro contents, audit logs, or screenshots containing personal information. Redact them before attaching text or images. Never attach `~/.config/rinka/token`, `~/.config/rinka/macros.json`, or private key files.

For connection failures, first switch the toolbar to OFF and then READ, run the generic diagnostic, and check the Vibe Work Custom MCP Connector registration. Funnel and generic HTTPS proxy configuration are separate from the extension itself.

Privacy questions can use the same issue tracker after removing sensitive data. See [Japanese privacy](../docs/PRIVACY.ja.md), [English privacy](../docs/PRIVACY.en.md), and [Apache-2.0 license](../LICENSE).
