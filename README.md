# hermes-chrome-control

Lets [Hermes](https://hermes-agent.nousresearch.com) drive your real Chrome: a
visible pointer, screenshots, clicks, typing, scrolling and page reading, in the
browser you already use and are signed in to.

Built from public Chrome extension APIs. The design takes ideas from how Claude in
Chrome and the Codex browser extension behave from the outside; it contains no code
from either.

## Architecture

```
Hermes ⇄ stdio MCP ⇄ mcp-server ⇄ unix socket (0600) ⇄ native-host ⇄ native messaging ⇄ extension (MV3) ⇄ chrome.debugger ⇄ tabs
```

| Part | Dir | Role |
|---|---|---|
| Extension (Manifest V3) | `extension/` | Attaches `chrome.debugger` to tabs in the "Hermes" tab group, dispatches input and screenshots over CDP, draws the pointer and the control bar |
| Native messaging host | `native-host/` | Started by Chrome; relays messages between the extension and a unix socket under `$XDG_RUNTIME_DIR` |
| MCP server | `mcp-server/` | Started by Hermes over stdio; exposes the browser tools and talks to the native host over the socket |
| Installer | `scripts/install.sh` | Registers the native host manifest for Chrome/Chromium and prints the Hermes MCP config |

Why native messaging and not a localhost WebSocket: Chrome lets only the extension
IDs listed in the host manifest talk to the host, so there is no open port and no
pairing token.

## Safety model

- The agent acts only on tabs in the "Hermes" tab group.
- A control bar with a Stop button is visible on every controlled tab; Chrome's own
  "started debugging this browser" banner also shows while attached.
- Each site needs approval before the agent acts on it; a blocklist covers sensitive
  sites.
- Never types passwords, card numbers or one-time codes.

## Status

Work in progress — see the open pull requests.

## License

[MIT](LICENSE)
