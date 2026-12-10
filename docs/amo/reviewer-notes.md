# Notes for the AMO reviewer

Lets Hermes Agent (an AI agent the user runs locally) use Firefox: open tabs, read pages, click, type. Open source (MIT): https://github.com/sudipnext/hermes-chrome-control. The add-on talks only to a native messaging host installed by the project's installer; it makes no network requests of its own. Full guide: docs/amo/reviewer-guide.md in the source zip.

BUILD: Node.js 22 (20+ works), npm 10, Linux/macOS.
    npm ci
    npm run build:amo
Output extension/dist/firefox-amo/ = the .xpi contents. esbuild bundle, not minified. Sources: extension/src/, extension/popup/, shared/src/.
Version: listed X.Y.Z.N = release vX.Y.Z plus a listed revision N (the project also self-signs X.Y.Z as unlisted). build:amo writes N=1; for N>1 use AMO_LISTED_REVISION=N npm run build:amo.

PERMISSIONS
- nativeMessaging: the only channel to Hermes (host com.sudipnext.hermes_chrome_control, which relays over a local 0600 Unix socket).
- tabs / tabGroups: manage and screenshot tabs of the "Hermes" tab group only; every request is checked against the group.
- scripting: inject the overlay (control bar, pointer) and the page agent into Hermes tabs to read the page and dispatch the agent's input.
- storage: local settings (approved sites, blocklist, "Allow all sites").
- <all_urls>: Hermes works on whatever site the user asks. Safeguards: nothing outside the Hermes group; first action on a site needs the user's click (Allow once / Always / Deny); blocklisted sites (browser pages, password managers, banking, payment, crypto) refused; password, one-time-code and card fields refuse input.

LINTER WARNINGS
- eval in background.js: the agent's js tool. The function is passed to scripting.executeScript({world: "MAIN"}) and runs in the page's world, like the DevTools console, never in the extension context. Code comes only from the user's local Hermes Agent, only in Hermes-group tabs on approved sites. No remote code is loaded.
- innerHTML in overlay.js: a constant template (styles, SVG icons, buttons) in the overlay's closed shadow root; no page or agent data.

TEST: without the native host the popup shows "Disconnected"; that is expected.
1. curl -fsSL https://github.com/sudipnext/hermes-chrome-control/releases/latest/download/install.sh | bash -s -- --no-open --no-hermes
2. Load the add-on (about:debugging > Load Temporary Add-on); allow all sites in about:addons if asked.
3. ~/.local/bin/hermes-chrome-control doctor shows "extension (Firefox): connected"; the popup shows "Connected".
4. npx @modelcontextprotocol/inspector node ~/.local/share/hermes-chrome-control/current/mcp-server.js, then call tab_create {"url":"https://example.com","browser":"firefox"}, screenshot, read_page, click with a ref (answer the approval prompt in the control bar). Stop in the control bar cancels requests.
