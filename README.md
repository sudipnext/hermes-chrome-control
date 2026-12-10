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

Shared message shapes (`shared/`): request `{id, method, params}`, response
`{id, result}` or `{id, error: {code, message}}`, event `{event, data}`. Between the
extension and the host they travel as native messaging frames (4-byte little-endian
length + UTF-8 JSON, at most 1 MB host → extension); on the socket, as
newline-delimited JSON. The host serves one socket client at a time and maps
request ids so responses reach the client that asked.

## Build and install

Requires Node 20+ and npm.

```sh
npm install
scripts/install.sh            # builds, registers the native host for Chrome and Chromium
```

`install.sh` writes `com.sudipnext.hermes_chrome_control.json` and a small launcher
(pinning the current `node`) into `~/.config/google-chrome/NativeMessagingHosts/`
and `~/.config/chromium/NativeMessagingHosts/`. It is safe to re-run;
`scripts/install.sh --uninstall` removes what it wrote. `--user-data-dir DIR`
registers for a single browser profile directory instead (used by the tests).

Then load the extension: `chrome://extensions` → Developer mode → Load unpacked →
`extension/dist`. Its ID is fixed by the `key` in `extension/manifest.json`
(`dempbkmlkdjninmhjbdmbjpclfegjkaf`), which is what the host manifest allows;
`scripts/gen-key.sh` documents how that key was made. The private `.pem` is never
committed.

Once the extension is loaded it starts the host, which listens on
`$XDG_RUNTIME_DIR/hermes-chrome-control.sock` (mode 0600) and logs to
`~/.local/state/hermes-chrome-control/native-host.log`. Overrides:
`HERMES_CHROME_CONTROL_SOCKET`, `HERMES_CHROME_CONTROL_LOG`. Quick check:

```sh
echo '{"id":1,"method":"ping"}' | nc -U -q1 "$XDG_RUNTIME_DIR/hermes-chrome-control.sock"
# {"id":1,"result":{"pong":true,"version":"0.1.0"}}
```

## Development

```sh
npm run build       # esbuild → extension/dist, native-host/dist
npm run typecheck
npm test            # build, unit tests, and the Chrome round-trip test
npm run test:unit   # unit tests only
```

The integration test (`test/integration/`) launches Chrome for Testing headless with
`--load-extension=extension/dist` and a throwaway profile under `.test-profiles/`,
installs the host manifest into that profile, and sends `ping` over the socket. It
uses `CHROME_PATH` (default: the Hermes-managed Chrome for Testing) and is skipped if
that binary is missing. Branded Google Chrome ignores `--load-extension`, so use
Chrome for Testing. It never touches your real browser profile.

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
