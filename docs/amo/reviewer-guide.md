# Reviewer guide (full version)

Browser Control for Hermes Agent lets Hermes Agent, an AI agent the user runs on their own computer, use Firefox for them: open tabs, read pages, click and type. The add-on is one part of an open source project (MIT): https://github.com/sudipnext/hermes-chrome-control. It talks only to a native messaging host that the project's installer puts on the user's machine; it makes no network requests of its own.

## Build from source

The uploaded source zip is `git archive` of the submitted commit. The add-on is bundled with esbuild (not minified, no obfuscation); the bundling is the only transformation.

Requirements: Linux or macOS, Node.js 22 (any 20+ works; we build with 22) and npm 10.

    npm ci
    npm run build:amo

The output folder `extension/dist/firefox-amo/` is exactly the contents of the submitted .xpi (same files, byte for byte: manifest.json, background.js, overlay.js, dom-agent.js, popup.html, popup.js, icons/). The sources are in `extension/src/` and `extension/popup/`, plus `shared/src/` (message types shared with the native host).

Version numbers: the source zip is release `vX.Y.Z`, and the listed add-on is `X.Y.Z.N` (e.g. release v0.2.2 is listed version 0.2.2.1). The project also signs X.Y.Z itself as an unlisted (self-hosted) add-on for its GitHub installs, and AMO version numbers are unique across channels, so the listed copy adds a 4th part, the listed revision. `npm run build:amo` writes revision 1; if the submitted version ends in a higher N (a resubmission of the same release), build it with `AMO_LISTED_REVISION=N npm run build:amo`. The revision is the only difference it makes.

## Permissions

- nativeMessaging: the only channel to Hermes. The add-on connects to the native host `com.sudipnext.hermes_chrome_control` that the installer registers; the host relays requests from the user's Hermes Agent over a local Unix socket (mode 0600).
- tabs: list, open, navigate, activate and close the tabs of the "Hermes" tab group, and capture the visible tab for the agent's screenshot tool.
- tabGroups: create the "Hermes" tab group and check group membership. The agent only sees and acts on tabs in that group; every request is checked against it.
- scripting: inject the control bar and pointer overlay (overlay.js) and the page agent (dom-agent.js) into Hermes tabs, to read the page (accessibility tree, text) and dispatch the agent's clicks and keystrokes.
- storage: the user's settings, all local: approved sites, the blocklist, and the "Allow all sites" switch.
- host permission <all_urls>: Hermes works on whatever site the user asks it to, so the add-on must be able to inject into and screenshot any page in the Hermes group. Safeguards: nothing happens outside the Hermes group; the first action on each new site needs the user's click in the control bar (Allow once / Always allow / Deny); a blocklist (browser pages, password managers, banking, payment, crypto) can't be opened or read; password, one-time-code and card fields refuse input.

## The `js` tool (eval in background.js)

The linter flags `(0, eval)(code)` in background.js. That function is never run in the extension's own context: it is passed to `scripting.executeScript({ world: "MAIN", func })` and runs in the page's own world with the page's privileges, like the DevTools console. It implements the agent's `js` tool. The code comes only from the user's own Hermes Agent through the local native host (never from a remote server), and it only runs in a tab of the Hermes group, on a site the user approved. The add-on itself loads no remote code. The innerHTML warning in overlay.js is a constant template (styles, the inline SVG icons and the control bar's buttons) assigned into the overlay's closed shadow root; no page or agent data goes into it.

## How to test

Without the native host the add-on does nothing, and the toolbar popup shows "Disconnected" (not connected): that is expected.

1. Install the native host and the command line tool (Linux or macOS, Node.js 20+ on PATH):

       curl -fsSL https://github.com/sudipnext/hermes-chrome-control/releases/latest/download/install.sh | bash -s -- --no-open --no-hermes

   `--no-open` stops it from opening the project's self-hosted copy of the add-on in Firefox (it has the same add-on ID), `--no-hermes` skips registering with Hermes Agent.
2. Load the submitted add-on (about:debugging, This Firefox, Load Temporary Add-on, its manifest.json or the .xpi) and allow it to access all sites in about:addons if Firefox asks.
3. Run `~/.local/bin/hermes-chrome-control doctor`. With Firefox running, its "extension (Firefox)" check reads "connected, version X.Y.Z.N" (the installer's host is X.Y.Z; doctor counts that as the same release), and the toolbar popup shows "Connected".
4. Drive it without Hermes Agent through the MCP server it ships, with the MCP Inspector:

       npx @modelcontextprotocol/inspector node ~/.local/share/hermes-chrome-control/current/mcp-server.js

   In the Inspector, call `tab_create` with `{"url": "https://example.com", "browser": "firefox"}`: a "Hermes" tab group appears with the page, the pointer and the control bar. Then try `screenshot`, `read_page`, and `click` with a `ref` from `read_page`: the click waits for you to answer the approval prompt in the control bar. Stop in the control bar cancels the agent's requests.
5. With Hermes Agent installed, run the installer without `--no-hermes` and ask Hermes to "open example.com in Firefox and take a screenshot".

Uninstall: `curl -fsSL https://github.com/sudipnext/hermes-chrome-control/releases/latest/download/uninstall.sh | bash`
