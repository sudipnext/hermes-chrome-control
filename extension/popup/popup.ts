// Toolbar popup: the "Allow all sites" switch, connection status, the tabs
// Hermes controls, site approval prompts, approved sites (revocable), the
// blocklist editor, Pause/Resume and Stop all.
//
// "Allow all sites" is written here and nowhere else: the agent has no
// method that changes it. Turning it on takes a confirm step; off is immediate.
import {
  APPROVAL_DECISION_MESSAGE_TYPE,
  CONTROL_MESSAGE_TYPE,
  DEFAULT_BLOCKLIST,
  StorageKeys,
  parseBlockList,
  type ApprovalDecision,
  type ApprovalDecisionMessage,
  type ControlAction,
  type ControlMessage,
  type ControlStatus,
} from "@hermes-chrome-control/shared";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusEl = $<HTMLElement>("status");
const list = $<HTMLUListElement>("tabs");
const empty = $<HTMLElement>("empty");
const pause = $<HTMLButtonElement>("pause");
const stop = $<HTMLButtonElement>("stop");
const approvalsSection = $<HTMLElement>("approvals-section");
const approvals = $<HTMLUListElement>("approvals");
const sites = $<HTMLUListElement>("sites");
const noSites = $<HTMLElement>("no-sites");
const blocklist = $<HTMLTextAreaElement>("blocklist");
const blocklistStatus = $<HTMLElement>("blocklist-status");
const allowAll = $<HTMLInputElement>("allow-all");
const allowAllConfirm = $<HTMLElement>("allow-all-confirm");
const sitesOverride = $<HTMLElement>("sites-override");
const inputModeEl = $<HTMLElement>("input-mode");

let paused = false;

async function send(message: ControlMessage | ApprovalDecisionMessage): Promise<void> {
  try {
    render((await chrome.runtime.sendMessage(message)) as ControlStatus);
  } catch {
    // The service worker is restarting; the next refresh catches up.
  }
}

const control = (action: ControlAction) => send({ type: CONTROL_MESSAGE_TYPE, action });
const decide = (id: string, decision: ApprovalDecision) =>
  send({ type: APPROVAL_DECISION_MESSAGE_TYPE, id, decision });

function button(text: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}

let lastApprovals = "";

function render(status: ControlStatus | undefined): void {
  if (!status) return;
  paused = status.paused;
  const state = !status.connected ? "disconnected" : status.paused ? "paused" : "connected";
  statusEl.dataset.state = state;
  statusEl.textContent = state === "disconnected" ? "Disconnected" : state === "paused" ? "Paused" : "Connected";
  pause.textContent = status.paused ? "Resume" : "Pause";
  // Firefox: trusted (WebDriver BiDi) or synthetic input, and why.
  inputModeEl.hidden = !status.connected || !status.inputMode || !status.inputNote;
  if (status.inputMode && status.inputNote) {
    const mode = document.createElement("strong");
    mode.dataset.mode = status.inputMode;
    mode.textContent = status.inputMode === "trusted" ? "Trusted input" : "Synthetic input";
    const detail = status.inputMode === "trusted" ? status.inputNote : "start Firefox with --remote-debugging-port for trusted input";
    inputModeEl.replaceChildren(mode, ` — ${detail}`);
    inputModeEl.title = status.inputNote;
  }
  list.replaceChildren(
    ...status.tabs.map((tab) => {
      const li = document.createElement("li");
      li.dataset.tabId = String(tab.id);
      const title = document.createElement("span");
      title.className = "title";
      title.textContent = tab.title || "(untitled)";
      if (tab.attached) {
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = "active";
        title.append(badge);
      }
      const url = document.createElement("span");
      url.className = "url";
      url.textContent = tab.url;
      li.append(title, url);
      return li;
    }),
  );
  empty.hidden = status.tabs.length > 0;

  // Redraw prompts only when they change, so a click isn't lost to a refresh.
  const key = JSON.stringify(status.approvals ?? []);
  if (key !== lastApprovals) {
    lastApprovals = key;
    approvals.replaceChildren(
      ...(status.approvals ?? []).map((request) => {
        const li = document.createElement("li");
        li.dataset.approvalId = request.id;
        const text = document.createElement("span");
        text.className = "title";
        text.textContent = `Allow Hermes to ${request.action} on ${request.origin}?`;
        const actions = document.createElement("div");
        actions.className = "actions";
        actions.append(
          button("Allow once", "allow-once allow", () => void decide(request.id, "once")),
          button("Always allow", "allow-always", () => void decide(request.id, "always")),
          button("Deny", "deny", () => void decide(request.id, "deny")),
        );
        li.append(text, actions);
        return li;
      }),
    );
    approvalsSection.hidden = (status.approvals ?? []).length === 0;
    void renderSites();
  }
}

type Decisions = Record<string, string>;

async function readDecisions(): Promise<{ always: Decisions; session: Decisions }> {
  const local = await chrome.storage.local.get(StorageKeys.ApprovedSites);
  const session = await chrome.storage.session.get(StorageKeys.SessionDecisions);
  return {
    always: (local[StorageKeys.ApprovedSites] as Decisions | undefined) ?? {},
    session: (session[StorageKeys.SessionDecisions] as Decisions | undefined) ?? {},
  };
}

async function revoke(origin: string): Promise<void> {
  const { always, session } = await readDecisions();
  delete always[origin];
  delete session[origin];
  await chrome.storage.local.set({ [StorageKeys.ApprovedSites]: always });
  await chrome.storage.session.set({ [StorageKeys.SessionDecisions]: session });
  await renderSites();
}

const DECISION_LABELS: Record<string, string> = {
  always: "always allowed",
  once: "allowed until Stop",
  deny: "denied until Stop",
};

async function renderSites(): Promise<void> {
  const { always, session } = await readDecisions();
  const entries: Array<[string, string]> = [
    ...Object.entries(always).filter(([, d]) => d === "always"),
    ...Object.entries(session).filter(([origin, d]) => (d === "once" || d === "deny") && always[origin] !== "always"),
  ];
  entries.sort(([a], [b]) => a.localeCompare(b));
  sites.replaceChildren(
    ...entries.map(([origin, decision]) => {
      const li = document.createElement("li");
      li.dataset.origin = origin;
      li.className = "site";
      const text = document.createElement("span");
      text.className = "title";
      text.textContent = origin;
      const note = document.createElement("span");
      note.className = `url decision-${decision}`;
      note.textContent = DECISION_LABELS[decision] ?? decision;
      text.append(" ", note);
      li.append(text, button("Revoke", "revoke small", () => void revoke(origin)));
      return li;
    }),
  );
  // While Allow all sites is on, its note replaces "No sites allowed yet".
  noSites.hidden = entries.length > 0 || !sitesOverride.hidden;
}

async function loadBlocklist(): Promise<void> {
  const stored = (await chrome.storage.local.get(StorageKeys.Blocklist))[StorageKeys.Blocklist];
  const lines = Array.isArray(stored) ? (stored as string[]) : DEFAULT_BLOCKLIST;
  blocklist.value = lines.join("\n");
  blocklistStatus.textContent = Array.isArray(stored) ? "" : "Default list";
}

async function saveBlocklist(): Promise<void> {
  const lines = blocklist.value.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const { errors } = parseBlockList(lines);
  if (errors.length > 0) {
    blocklistStatus.textContent = `Not saved: ${errors[0]}`;
    blocklistStatus.dataset.error = "";
    return;
  }
  delete blocklistStatus.dataset.error;
  await chrome.storage.local.set({ [StorageKeys.Blocklist]: lines });
  blocklistStatus.textContent = "Saved";
}

async function resetBlocklist(): Promise<void> {
  await chrome.storage.local.remove(StorageKeys.Blocklist);
  await loadBlocklist();
}

async function loadAllowAll(): Promise<void> {
  const on = (await chrome.storage.local.get(StorageKeys.AllowAllSites))[StorageKeys.AllowAllSites] === true;
  allowAll.checked = on;
  allowAll.setAttribute("aria-checked", String(on));
  sitesOverride.hidden = !on;
  if (on) allowAllConfirm.hidden = true;
  await renderSites();
}

async function setAllowAll(on: boolean): Promise<void> {
  allowAllConfirm.hidden = true;
  await chrome.storage.local.set({ [StorageKeys.AllowAllSites]: on });
  await loadAllowAll();
}

allowAll.addEventListener("change", () => {
  if (allowAll.checked) {
    // Not on until the user confirms.
    allowAll.checked = false;
    allowAllConfirm.hidden = false;
    $<HTMLButtonElement>("allow-all-ok").focus();
  } else {
    void setAllowAll(false);
  }
});
$<HTMLButtonElement>("allow-all-ok").addEventListener("click", () => void setAllowAll(true));
$<HTMLButtonElement>("allow-all-cancel").addEventListener("click", () => {
  allowAllConfirm.hidden = true;
  allowAll.focus();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && StorageKeys.AllowAllSites in changes) void loadAllowAll();
});

pause.addEventListener("click", () => void control(paused ? "resume" : "pause"));
stop.addEventListener("click", () => void control("stop").then(renderSites));
$<HTMLButtonElement>("blocklist-save").addEventListener("click", () => void saveBlocklist());
$<HTMLButtonElement>("blocklist-reset").addEventListener("click", () => void resetBlocklist());

void control("status");
void renderSites();
void loadBlocklist();
void loadAllowAll();
setInterval(() => void control("status"), 1000);
