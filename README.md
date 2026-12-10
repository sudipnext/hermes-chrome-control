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

### Hermes

`install.sh` ends by printing the MCP server entry for `~/.hermes/config.yaml`; it
never edits that file. `scripts/install.sh --print-config` prints just the snippet:

```yaml
mcp_servers:
  chrome:
    command: "/usr/bin/node"
    args: ["/path/to/hermes-chrome-control/mcp-server/dist/main.js"]
```

Check it with `hermes mcp test chrome`, then start a new Hermes session (or `/reload mcp`).
The server connects to the socket on the first tool call and reconnects after Chrome
restarts. If the extension isn't running, tools fail with "Chrome extension not
connected: open Chrome with the Hermes extension enabled".

| Tool | What it does |
| --- | --- |
| `status` | Socket path, whether the extension answers, its version |
| `tabs_list` | Tabs in the "Hermes" group: id, url, title, active |
| `tab_create` | Opens a tab in the "Hermes" group (creating the group if needed), optionally at a URL, and waits for it to load |
| `tab_close`, `tab_select` | Close or activate a Hermes tab |
| `navigate` | Load a URL, or `back` / `forward` / `reload`, and wait for the load (with a timeout) |
| `screenshot` | JPEG/PNG of the viewport, long side <= 1568 px, as image content plus width, height, scale, CSS viewport and devicePixelRatio; `region` returns a zoomed crop |
| `click`, `mouse_move`, `drag`, `scroll` | Mouse input at screenshot coordinates or at an element `ref` (button, double/triple click, modifiers; wheel deltas) |
| `type`, `key` | Insert text (optionally clicking a `ref` first); press combos like `Enter`, `ctrl+a`, `shift+Tab` |
| `read_page` | Accessibility tree as compact text: role, name, value, state per line; controls and landmarks carry refs like `[e12]`. `filter` `all` / `interactive`, `max_chars` (default 20 000) |
| `find` | Text and/or role search over the latest `read_page` snapshot; returns refs |
| `get_text` | Readable text of the page (main/article region when present), truncated |
| `form_input` | Set a select, checkbox, radio, input or textarea by `ref` |
| `js` | Run JavaScript in the page (`Runtime.evaluate`, promises awaited, top-level await); returns the value as JSON, truncated at `max_chars`; `timeoutMs` up to 30 s |
| `dialog` | Accept or dismiss the open `alert` / `confirm` / `prompt` (with `text` for a prompt) |
| `wait` | Sleep up to 10 s |

Tab tools refuse tabs outside the "Hermes" group (`tab_not_allowed`), and URLs other
than http, https, file and data (data only through `tab_create`, because
`chrome.tabs.update` ignores it).

Input and screenshots go through `chrome.debugger` (CDP 1.3), attached to a tab on
first use and detached when it leaves the group. Coordinates are pixels of the tab's
latest full screenshot; the extension maps them to CSS pixels (devicePixelRatio and
downscale). If the user clicks Cancel on Chrome's debugging banner, the next call
fails with `debugger_canceled` rather than silently reattaching.

`read_page` builds its tree from `Accessibility.getFullAXTree` for the main frame and
every same-process iframe (cross-origin iframes are marked "not expanded"), measures
interactive nodes with `DOM.getBoxModel` to drop hidden and zero-size ones, and
stores a per-tab ref table. Acting on a ref scrolls the element into view
(`DOM.scrollIntoViewIfNeeded`) and sends the same mouse events as coordinates, at
the centre of its box. Refs belong to the document they were read from: after a
navigation, or once the element is removed, they fail with `stale_ref` until the
next `read_page`.

## Development

```sh
npm run build       # esbuild → extension/dist, native-host/dist, mcp-server/dist
npm run typecheck
npm test            # build, unit tests, and the Chrome integration tests
npm run test:unit   # unit tests only
```

The integration tests (`test/integration/`) launch Chrome for Testing headless with
`--load-extension=extension/dist` and a throwaway profile under `.test-profiles/`,
and install the host manifest into that profile. `ping.test.ts` talks to the socket
directly; `mcp-tabs.test.ts` drives `tab_create` → `navigate` → `tabs_list` through
the built MCP server with an MCP client; `mcp-input.test.ts` takes screenshots, clicks,
types, scrolls and drags on a local page at devicePixelRatio 2; `mcp-page.test.ts` reads a
form page with a hidden button and iframes, and clicks, types and fills it by ref;
`mcp-overlay.test.ts` checks the agent pointer (inside the overlay's closed shadow root),
that the agent's screenshots carry no overlay pixels, and Pause/Stop from the control bar
and the popup; `mcp-safety.test.ts` covers site approval (clicking Allow in the in-page
prompt), the blocklist, the sensitive-field guard, dialogs and `js`. Tests that aren't about
approval pre-approve their local origin through extension storage. They check the page
over a `--remote-debugging-port` DevTools connection. They use `CHROME_PATH` (default: the
Hermes-managed Chrome for Testing) and are skipped if that binary is missing.
Branded Google Chrome ignores `--load-extension`, so use Chrome for Testing. The tests
never touch your real browser profile.

## Safety model

- The agent acts only on tabs in the "Hermes" tab group.
- A control bar with a Stop button is visible on every controlled tab; Chrome's own
  "started debugging this browser" banner also shows while attached. The overlay
  (control bar, animated agent pointer, a glow around the viewport while a request
  runs) is injected only into tabs the agent has attached to, renders in a closed
  shadow root, and is hidden while the agent takes a screenshot.
- **Stop** (control bar or toolbar popup) answers every running and queued request
  with a `stopped_by_user` error, detaches the debugger from all tabs, and fails the
  agent's next call the same way so it learns about it; later calls work again.
  **Pause** holds new requests until Resume; a call held longer than 25 s fails with
  `paused_by_user` (telling the agent to wait for Resume), before the MCP server's 30 s
  request timeout would. The toolbar badge shows on / off / `||` (connected, disconnected,
  paused); the popup lists the Hermes tabs and has Stop all.
- **Site approval.** Reading (`screenshot`, `read_page`, `find`, `get_text`,
  `tabs_list`) needs none. The first action (`click`, `type`, `key`, `scroll`, `drag`,
  `mouse_move`, `form_input`, `js`) on a new origin shows a prompt in the tab's control
  bar and in the popup: *Allow once* (until Stop or the browser closes), *Always allow
  this site* (`chrome.storage.local`), or *Deny*. The call waits up to 60 s, then fails
  with `approval_timeout` ("waiting for user approval"). The prompt only takes real user
  clicks (`isTrusted`), and the popup lists approved sites with Revoke. An origin is
  scheme + host + port; every `file:` page is one origin, every `data:` page another;
  `about:blank` needs none. The agent can dismiss a dialog anywhere, but can accept one
  only on an approved site.
- **Blocklist.** Opening, reading or acting on a blocked page fails with
  `site_blocked`, also after a redirect. The default list covers `chrome://` and other
  browser pages, `chrome-extension://`, the Chrome Web Store, Google account security
  and sign-in challenge pages, password managers, and payment, banking and crypto
  sites. Edit it in the popup (one `host`, `*.host`, `host/path` or `scheme://*` per
  line). Nothing on the agent side can change it.
- **Sensitive fields.** `type`, character keys and `form_input` into
  `input[type=password]` or a field whose `autocomplete` is `cc-*`, `one-time-code`,
  `current-password` or `new-password` fail with `sensitive_field`: "ask the user to fill
  this field themselves".
- **Dialogs.** `Page.javascriptDialogOpening` reaches the MCP server as a
  `dialog.opened` event. Every tool result then ends with a note naming the open
  dialog, and an action that opens one returns the dialog in its result. Other calls
  on that tab fail with `dialog_open` until the `dialog` tool handles it.

## Status

Work in progress — see the open pull requests.
