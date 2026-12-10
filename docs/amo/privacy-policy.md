# Privacy policy: Browser Control for Hermes Agent

Browser Control for Hermes Agent collects no data. It has no analytics, no telemetry, no crash reporting and no account, and it sends nothing to its developer or to any server.

What it handles: when you ask Hermes Agent to do something in Firefox, the add-on reads the pages in your "Hermes" tab group (screenshots, page text, the accessibility tree, script results) and performs the clicks and typing Hermes asks for. The content of tabs outside the "Hermes" tab group is never read; the add-on only checks which tabs belong to the group.

Where that data goes: only to the Hermes native messaging host on your own computer (installed by the project's installer), which passes it to your own Hermes Agent over a local Unix socket that only your user account can open. The add-on itself makes no network requests.

What Hermes Agent does with it is up to your Hermes setup: if you configured Hermes to use a hosted AI model, Hermes sends its prompts, which can include page content, to the model provider you chose, under that provider's terms. The add-on is not involved in that and adds no other recipient.

What it stores in Firefox (local extension storage, never synced or sent anywhere): the sites you approved, your edits to the blocklist, and the "Allow all sites" setting. Removing the add-on deletes them.

Questions: https://github.com/sudipnext/hermes-chrome-control/issues
