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

## Install in Google Chrome

Requires Node 20+, npm, and Google Chrome or Chromium on Linux.

1. **Build and register the native host.**

   ```sh
   git clone https://github.com/sudipnext/hermes-chrome-control
   cd hermes-chrome-control
   npm install
   scripts/install.sh
   ```

   `install.sh` runs `npm run build`, then writes `com.sudipnext.hermes_chrome_control.json`
   and a small launcher (pinning the current `node`) into
   `~/.config/google-chrome/NativeMessagingHosts/` and
   `~/.config/chromium/NativeMessagingHosts/`. It is safe to re-run. It ends by printing
   the Hermes config snippet (next section); it never edits your Hermes config.
   Options: `--no-build`, `--user-data-dir DIR` (register for one browser profile
   directory only; the tests use this), `--print-config`, `--uninstall`.

2. **Load the extension.** Open `chrome://extensions`, turn on **Developer mode** (top
   right), click **Load unpacked** and pick the `extension/dist` folder of this checkout.

3. **Check the ID.** The card for "Hermes Chrome Control" must show the ID
   `dempbkmlkdjninmhjbdmbjpclfegjkaf`. It is fixed by the `key` in
   `extension/manifest.json`, and the host manifest only lets that ID in
   (`scripts/gen-key.sh` documents how the key was made; the private `.pem` is never
   committed). A different ID means Chrome loaded another copy; see Troubleshooting.

Once loaded, the extension starts the host, which listens on
`$XDG_RUNTIME_DIR/hermes-chrome-control.sock` (mode 0600) and logs to
`~/.local/state/hermes-chrome-control/native-host.log` (overrides:
`HERMES_CHROME_CONTROL_SOCKET`, `HERMES_CHROME_CONTROL_LOG`). The toolbar icon's badge
shows **on** when the host is connected. Quick check from a shell:

```sh
echo '{"id":1,"method":"ping"}' | nc -U -q1 "$XDG_RUNTIME_DIR/hermes-chrome-control.sock"
# {"id":1,"result":{"pong":true,"version":"0.1.0"}}
```

## Connect Hermes

Add the MCP server to `~/.hermes/config.yaml` (or `$HERMES_HOME/config.yaml` for a
profile). `scripts/install.sh --print-config` prints the snippet with your paths filled in:

```yaml
mcp_servers:
  chrome:
    command: "/usr/bin/node"          # the node install.sh found
    args: ["/path/to/hermes-chrome-control/mcp-server/dist/main.js"]
```

Then restart Hermes (or run `/reload mcp` in a session) and check the connection:

```sh
hermes mcp test chrome     # ✓ Connected, ✓ Tools discovered: 20
```

The tools show up in Hermes as `mcp_chrome_<tool>` (`mcp_chrome_screenshot`, ...). The
server connects to the socket on the first tool call and reconnects after Chrome
restarts; the `status` tool reports whether the extension answers.

## Using it

- **The Hermes tab group.** The agent only sees and controls tabs in a tab group named
  "Hermes". `tab_create` opens one there (creating the group if needed); your other tabs
  are invisible to it. Drag a tab out of the group to take it back.
- **What you see.** A controlled tab shows the agent's pointer, a glow while a request
  runs, and a control bar at the top with Pause and Stop. Chrome also shows its own
  "Hermes Chrome Control started debugging this browser" banner while attached.
- **Approval prompts.** Reading a page needs no approval. The first action (click, type,
  scroll, `js`, ...) on a new site shows a prompt in the control bar and the toolbar
  popup: **Allow once** (until Stop or the browser closes), **Always allow this site**, or
  **Deny**. The agent's call waits up to 60 s for your answer. Approved sites are listed
  in the popup with Revoke.
- **Stop and Pause.** **Stop** (control bar, or the popup's Stop all) cancels everything
  the agent is doing, detaches from all tabs, and tells the agent you stopped it.
  **Pause** holds the agent's next calls until you press Resume (after 25 s they fail with
  `paused_by_user`, so the agent knows to wait).
- **Blocklist and sensitive fields.** Browser pages, the Web Store, account security,
  password managers, payment, banking and crypto sites are blocked by default (edit the
  list in the popup). The agent can't type into password, one-time-code or card fields; it
  asks you to fill those.

## Tool reference

Coordinates (`x`, `y`, ...) are pixels of the tab's latest screenshot; `ref` is an
element ref like `e12` from `read_page` or `find`. `tabId` defaults to the active Hermes
tab.

| Tool | Arguments | What it does |
| --- | --- | --- |
| `status` | | Whether the extension is connected; its version and the socket path |
| `tabs_list` | | Tabs in the "Hermes" group: id, url, title, active |
| `tab_create` | `url?`, `timeoutMs?` | Open a tab in the "Hermes" group (creating the group), optionally at a URL, and wait for it to load |
| `tab_close` | `tabId` | Close a Hermes tab |
| `tab_select` | `tabId` | Make a Hermes tab the active one |
| `navigate` | `url?` or `action?` (`back` / `forward` / `reload`), `tabId?`, `timeoutMs?` | Load a URL or move through history; waits for the load (returns `loaded: false` on timeout) |
| `screenshot` | `tabId?`, `format?` (`jpeg` / `png`), `quality?`, `region?` | Viewport image, long side <= 1568 px, plus width, height, scale, CSS viewport and devicePixelRatio; `region` returns a zoomed crop |
| `click` | `x?`, `y?` or `ref?`, `button?`, `clickCount?`, `modifiers?`, `tabId?` | Click (left/right/middle, double/triple, with modifiers) |
| `mouse_move` | `x?`, `y?` or `ref?`, `tabId?` | Move the mouse (hover) |
| `drag` | `fromX?`, `fromY?` or `fromRef?`; `toX?`, `toY?` or `toRef?`; `steps?`, `tabId?` | Press, move, release |
| `scroll` | `x?`, `y?` or `ref?`, `deltaX?`, `deltaY?`, `tabId?` | Mouse-wheel scroll of whatever is under the point (`deltaY > 0` scrolls down) |
| `type` | `text`, `ref?`, `tabId?` | Insert text, clicking `ref` first if given |
| `key` | `keys`, `tabId?` | Press combos like `Enter`, `ctrl+a`, `shift+Tab` (space-separated for several) |
| `read_page` | `filter?` (`all` / `interactive`), `max_chars?`, `tabId?` | Accessibility tree as compact text, one node per line with role, name, value, state; controls and landmarks carry refs |
| `find` | `query?`, `role?`, `limit?`, `tabId?` | Search the latest `read_page` snapshot by text and/or role; returns refs |
| `get_text` | `max_chars?`, `tabId?` | Readable text of the page (main/article region when present) |
| `form_input` | `ref`, `value`, `tabId?` | Set a select, checkbox, radio, input or textarea, firing input/change events |
| `js` | `code`, `timeoutMs?`, `max_chars?`, `tabId?` | Run JavaScript in the page (promises and top-level await); returns the value as JSON |
| `dialog` | `action` (`accept` / `dismiss`), `text?`, `tabId?` | Answer the open `alert` / `confirm` / `prompt` |
| `wait` | `ms` | Sleep up to 10 s |

Errors come back as tool errors ending in a code in brackets, e.g. `[stale_ref]`,
`[approval_denied]`, `[stopped_by_user]`, `[page_unresponsive]`.

## Uninstall

1. `chrome://extensions` → Hermes Chrome Control → **Remove**.
2. `scripts/install.sh --uninstall` removes the host manifests and launchers it wrote
   (add `--user-data-dir DIR` if you installed that way).
3. Delete the `chrome:` entry under `mcp_servers` in your Hermes config and restart Hermes.
4. Optional: remove the log, `~/.local/state/hermes-chrome-control/`.

## Troubleshooting

- **"Chrome extension not connected"** from every tool, or the badge shows **off**.
  Open the extension's service worker console (`chrome://extensions` → Hermes Chrome
  Control → *service worker*) and look for `native host disconnected`:
  - *Specified native messaging host not found*: the host manifest isn't where this
    Chrome looks. Re-run `scripts/install.sh` (it covers the default Chrome and Chromium
    profiles; for a custom `--user-data-dir` profile pass the same flag). Snap and
    Flatpak browsers use their own config directories and aren't covered.
  - *Native host has exited*: the launcher failed; check
    `~/.local/state/hermes-chrome-control/native-host.log`, and re-run `install.sh` if
    you moved the checkout or changed node versions (the launcher pins both paths).
  - Then reload the extension or restart Chrome.
- **ID mismatch** (*Access to the specified native messaging host is forbidden*, or the
  extension card shows an ID other than `dempbkmlkdjninmhjbdmbjpclfegjkaf`). The host
  manifest only allows that ID. Load unpacked from this checkout's `extension/dist`
  (whose `manifest.json` carries the `key`), not from a copy without it, and remove any
  other copy of the extension.
- **Clicked Cancel on Chrome's debugging banner.** That detaches Hermes; the agent's next
  call on that tab fails with `debugger_canceled` and asks you before retrying. The call
  after that reattaches (the banner shows again).
- **`hermes mcp test chrome` fails to connect.** Check the `command` and `args` paths in
  the config (re-run `scripts/install.sh --print-config`) and that `mcp-server/dist/main.js`
  exists (`npm run build`).
- **A tool returns `page_unresponsive`.** The page's renderer doesn't answer: either a
  navigation never committed (the extension already tried stopping it), or a script is
  stuck. Reload the tab or navigate elsewhere.

## How it works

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
npm run e2e         # opt-in: the agent flow on https://presenton.ai (needs network)
```

`npm run e2e` (`e2e/presenton.test.ts`, not part of `npm test`) drives the real MCP
server through an MCP client against a live site: `tab_create`, `navigate`, approving
the site by clicking *Always allow* in the page's control bar, `screenshot`,
`read_page interactive`, clicking a top-nav link by ref, checking the URL changed,
`scroll`, `screenshot`. No sign-in or form submission. Screenshots and the `read_page`
text go to `e2e/artifacts/` (gitignored). `E2E_SITE` points it at another site.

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
prompt), the blocklist, the sensitive-field guard, dialogs and `js`;
`mcp-pending-nav.test.ts` checks that `get_text`, `screenshot`, `click` and `read_page`
return while a navigation to a server that never answers is pending. Tests that aren't about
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

## License

[MIT](LICENSE)
