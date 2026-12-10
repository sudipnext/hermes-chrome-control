# addons.mozilla.org listing

The listing text for **Browser Control for Hermes Agent** on addons.mozilla.org (AMO).
`scripts/amo-submit.mjs` (run by the *AMO listed submission* workflow) sends the
```text blocks below as they are: AMO shows plain text (newlines kept), not Markdown.
Edit them here, not on the developer hub, or the next submission overwrites the hub.

## Name

```text
Browser Control for Hermes Agent
```

## Slug

The add-on's URL: `https://addons.mozilla.org/firefox/addon/<slug>/`.

```text
browser-control-for-hermes-agent
```

## Summary

At most 250 characters.

```text
Lets your local Hermes Agent drive Firefox: open tabs, read pages, click, type and take screenshots, only in a "Hermes" tab group, with a visible pointer, a Stop button and per-site approval. Needs the free Hermes native host (one-line installer).
```

## Description

```text
Browser Control for Hermes Agent connects Firefox to Hermes Agent (https://hermes-agent.nousresearch.com), the AI agent you run on your own computer, so it can use the web for you in the browser you already use.

IMPORTANT: this add-on does nothing on its own. It needs Hermes Agent and the companion native host, which you install with one command (Linux and macOS):

curl -fsSL https://github.com/sudipnext/hermes-chrome-control/releases/latest/download/install.sh | bash

The installer sets up the native messaging host, registers the browser tools with Hermes, and checks that everything is connected (run "hermes-chrome-control doctor" any time). Without it the toolbar popup shows "Disconnected".

What Hermes can do, in its own tabs:
- open, switch, navigate and close tabs
- take screenshots and read pages (text and an accessibility tree with element references)
- click, type, press keys, scroll, drag and fill in forms
- run a script in a page and answer page dialogs

How you stay in control:
- Hermes only sees and acts on tabs in a tab group named "Hermes". Your other tabs are invisible to it; drag a tab out of the group to take it back.
- A controlled tab shows the agent's pointer and a control bar with Pause and Stop. Stop cancels everything the agent is doing, at once.
- The first action on each new site asks you first: Allow once, Always allow this site, or Deny. Approved sites are listed in the toolbar popup with Revoke.
- "Allow all sites" (skip those prompts) is off by default and asks you to confirm before it turns on.
- Hermes can't type into password, one-time-code or credit card fields; it asks you to fill those. Browser pages, password managers, payment, banking and crypto sites are blocked by default (you can edit the list).

Privacy: no analytics, no telemetry, no servers. Page content goes only to the native host on your computer and from there to your own Hermes Agent over a local socket.

Free and open source (MIT): https://github.com/sudipnext/hermes-chrome-control
```

## Categories

AMO category slugs, one per line. None of AMO's topic categories (tabs, web
development, privacy & security, ...) describes "lets an AI agent use the browser",
so it goes under Other.

```text
other
```

## Homepage

```text
https://github.com/sudipnext/hermes-chrome-control
```

## Support URL

```text
https://github.com/sudipnext/hermes-chrome-control/issues
```

## License

AMO license slug of the version.

```text
MIT
```

## Screenshot captions

One `file: caption` per line for `docs/amo/screenshots/` (uploaded in file name
order when the listing has no screenshots yet).

```text
1-control-bar.png: Hermes at work in a tab of the "Hermes" group: it typed a search, its pointer is on the button, and the control bar has Pause and Stop
2-site-approval.png: The first action on a new site waits for you: Allow once, Always allow this site, or Deny
3-popup.png: The toolbar popup: connection, the Hermes tabs, approved sites and the Allow all sites switch (off by default)
```
