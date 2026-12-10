// Toolbar popup: connection status, the tabs Hermes controls, Pause/Resume and Stop all.
import {
  CONTROL_MESSAGE_TYPE,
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

let paused = false;

async function control(action: ControlAction): Promise<void> {
  const message: ControlMessage = { type: CONTROL_MESSAGE_TYPE, action };
  try {
    render((await chrome.runtime.sendMessage(message)) as ControlStatus);
  } catch {
    // The service worker is restarting; the next refresh catches up.
  }
}

function render(status: ControlStatus | undefined): void {
  if (!status) return;
  paused = status.paused;
  const state = !status.connected ? "disconnected" : status.paused ? "paused" : "connected";
  statusEl.dataset.state = state;
  statusEl.textContent = state === "disconnected" ? "Disconnected" : state === "paused" ? "Paused" : "Connected";
  pause.textContent = status.paused ? "Resume" : "Pause";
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
}

pause.addEventListener("click", () => void control(paused ? "resume" : "pause"));
stop.addEventListener("click", () => void control("stop"));

void control("status");
setInterval(() => void control("status"), 1000);
