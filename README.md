# rinka

English | [日本語](README.ja.md)

An MCP server that lets an AI read and operate Firefox. Connect it to [Vibe Work](https://vibe.mistral.ai) as a Custom MCP Connector to work with the tabs and history of the Firefox you already use.

## What it can do

- **Read**: list tabs, read page text, take screenshots, search history, inspect tables and forms
- **Write**: open and close tabs, navigate, click, fill in forms, scroll
- **Macros**: run several operations in one call

All 27 tools are listed in the [reference](docs/REFERENCE.en.md).

## The three states

Each click on the toolbar icon moves to the next state.

| State | What the AI can do |
| --- | --- |
| OFF | Nothing. The server is not running |
| READ | Read only |
| WRITE | Read and write. Returns to READ after 30 minutes without a write |

Writes run immediately and cannot be undone. Only tabs opened by rinka, plus the tab that was active when you switched to WRITE, can be written to.

## Setup

You need Linux and Firefox 140 or later. The native host is a Go binary, so Node.js is not required at runtime. Building from source requires Go 1.23 or later; extension and packaging tools use Node.js 22 without npm dependencies.

1. Install the host.

   ```sh
   git clone https://github.com/sh-sunfaded/rinka
   cd rinka
   bash tools/install-host.sh
   ```

2. In Firefox, open `about:debugging`, choose "This Firefox", then "Load Temporary Add-on", and select `extension/manifest.json`. An extension loaded this way disappears when Firefox restarts.
3. In `about:addons`, open rinka's Permissions tab and allow access to all websites.
4. Click the icon to switch to READ.
5. Register `http://127.0.0.1:8765/mcp` in your MCP client. Use the Bearer token stored in `~/.config/rinka/token`.

A client running in the cloud also needs an HTTPS route such as Tailscale Funnel. If the connection fails, run `~/.local/bin/rinka-host check`.

## Before you use it

- Page content that is read goes to the AI service you connected. See the privacy document ([English](docs/PRIVACY.en.md) / [日本語](docs/PRIVACY.ja.md)).
- Form filling, in-page fetch and reading stored site data stay disabled until you allow them on the extension's options page.
- Private windows are excluded.
- Clicks and key presses are synthetic events, so some sites ignore them.

## Development

```sh
bash tools/test.sh
```

Environment variables, Nix installation and packaging are covered in the [reference](docs/REFERENCE.en.md). `tools/test.sh` runs the retained Node tests and style checks once. Go tests and distribution checks are separate CI gates, with the coverage boundary documented in [Go host testing](docs/GO-HOST-TESTING.md).

## License

[Apache-2.0](LICENSE)
