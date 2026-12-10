// The in-page overlay, injected with chrome.scripting into tabs the agent
// controls (top frame only). Everything renders inside a closed shadow root
// on a fixed, full-viewport host with pointer-events: none, so page CSS can't
// reach it and it doesn't intercept the page's input; only the control bar
// takes clicks, and only the user's: the agent's own mouse events pass
// through it (see OverlayManager.passthrough). The host is aria-hidden, and
// read_page also drops its subtree (Chrome ignores aria-hidden while a
// control inside has focus).
//
//   - agent pointer: animates to each pointer event (move, click ripple, drag trail)
//   - control bar: "Hermes is controlling this tab" (and "· All sites
//     allowed" while that setting is on), Pause/Resume, Stop
//   - glow: a soft border around the viewport while a request is running
//   - site approval prompt: the bar asks to allow the agent on this origin
//     (Allow once / Always allow / Deny); only real user clicks count.
import {
  APPROVAL_DECISION_MESSAGE_TYPE,
  CONTROL_MESSAGE_TYPE,
  OVERLAY_HOST_ATTRIBUTE,
  OVERLAY_PASSTHROUGH_MESSAGE_TYPE,
  OVERLAY_STATE_MESSAGE_TYPE,
  OVERLAY_VISIBILITY_MESSAGE_TYPE,
  POINTER_MESSAGE_TYPE,
  type ApprovalDecision,
  type ApprovalDecisionMessage,
  type ApprovalRequest,
  type ControlAction,
  type ControlMessage,
  type OverlayPassthroughMessage,
  type OverlayStateMessage,
  type OverlayVisibilityMessage,
  type PointerMessage,
} from "@hermes-chrome-control/shared";
// Inlined as markup by the build (see build.mjs).
import ICON from "../icons/icon-16.svg";

const HOST_ATTRIBUTE = OVERLAY_HOST_ATTRIBUTE;
const ACCENT = "#f28b30";

const STYLE = `
:host { all: initial; }
* { box-sizing: border-box; }
.glow {
  position: fixed; inset: 0; pointer-events: none; opacity: 0;
  transition: opacity 400ms ease;
  box-shadow: inset 0 0 0 2px ${ACCENT}, inset 0 0 28px 6px rgba(242, 139, 48, 0.45);
}
.glow.on { opacity: 1; animation: breathe 2.4s ease-in-out infinite; }
@keyframes breathe { 50% { opacity: 0.6; } }
.pointer {
  position: fixed; left: 0; top: 0; width: 24px; height: 24px; pointer-events: none;
  /* The arrow's tip is at (3, 2) in its box: put it on the event point. */
  margin: -2px 0 0 -3px;
  opacity: 0; transition: transform 320ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease;
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45));
}
.pointer.shown { opacity: 1; }
.pointer svg { display: block; width: 24px; height: 24px; }
.ripple {
  position: fixed; left: 0; top: 0; width: 36px; height: 36px; margin: -18px 0 0 -18px;
  border-radius: 50%; border: 2px solid ${ACCENT}; pointer-events: none;
  animation: ripple 600ms ease-out forwards;
}
@keyframes ripple { from { transform: var(--at) scale(0.2); opacity: 1; } to { transform: var(--at) scale(1.4); opacity: 0; } }
.trail {
  position: fixed; left: 0; top: 0; height: 3px; margin-top: -1.5px; border-radius: 2px;
  transform-origin: 0 50%; pointer-events: none;
  background: linear-gradient(90deg, rgba(242, 139, 48, 0), ${ACCENT});
  animation: fade 900ms ease-in forwards;
}
@keyframes fade { to { opacity: 0; } }
.bar {
  position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
  display: flex; align-items: center; gap: 10px; padding: 6px 6px 6px 14px;
  border-radius: 999px; background: rgba(32, 33, 36, 0.92); color: #fff;
  font: 500 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3); pointer-events: auto; user-select: none; white-space: nowrap;
}
.logo { display: block; width: 16px; height: 16px; flex: none; margin-left: -4px; }
.logo svg { display: block; width: 16px; height: 16px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: ${ACCENT}; }
.bar.paused .dot { background: #fdd663; }
button {
  all: unset; cursor: pointer; padding: 5px 12px; border-radius: 999px;
  font: 600 12px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff; background: rgba(255, 255, 255, 0.14);
}
button:hover { background: rgba(255, 255, 255, 0.24); }
button:focus-visible { outline: 2px solid ${ACCENT}; outline-offset: 1px; }
button.stop { background: #d93025; }
button.stop:hover { background: #ea4335; }
.bar.asking { white-space: normal; max-width: min(92vw, 640px); flex-wrap: wrap; justify-content: center; border-radius: 18px; padding: 10px 12px 10px 16px; }
.bar.asking .label { font-weight: 600; }
.bar.asking .dot { background: #8ab4f8; }
.ask { display: none; gap: 6px; }
.bar.asking .ask { display: flex; }
.bar.asking .pause { display: none; }
button.allow { background: #1a73e8; }
button.allow:hover { background: #4285f4; }
`;

const ARROW = `<svg viewBox="0 0 24 24" aria-hidden="true">
<path d="M3 2 L3 19 L7.5 14.8 L10.6 21.6 L13.6 20.3 L10.5 13.6 L16.6 13.6 Z" fill="${ACCENT}" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/>
</svg>`;

function mount(): void {
  const g = globalThis as { __hermesOverlay?: boolean };
  if (g.__hermesOverlay) return;
  g.__hermesOverlay = true;

  const host = document.createElement("div");
  host.setAttribute(HOST_ATTRIBUTE, "");
  host.setAttribute("aria-hidden", "true");
  for (const [name, value] of [
    ["all", "initial"],
    ["position", "fixed"],
    ["inset", "0"],
    ["z-index", "2147483647"],
    ["pointer-events", "none"],
    ["display", "block"],
  ] as const) {
    host.style.setProperty(name, value, "important");
  }
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>${STYLE}</style>
<div class="glow"></div>
<div class="pointer">${ARROW}</div>
<div class="bar" role="toolbar">
  <span class="logo">${ICON}</span><span class="dot"></span><span class="label">Hermes is controlling this tab</span>
  <span class="ask">
    <button class="allow-once allow" type="button">Allow once</button>
    <button class="allow-always" type="button">Always allow this site</button>
    <button class="deny" type="button">Deny</button>
  </span>
  <button class="pause" type="button">Pause</button>
  <button class="stop" type="button">Stop</button>
</div>`;
  const $ = <T extends Element>(selector: string) => root.querySelector(selector) as T;
  const glow = $<HTMLElement>(".glow");
  const pointer = $<HTMLElement>(".pointer");
  const bar = $<HTMLElement>(".bar");
  const label = $<HTMLElement>(".label");
  const pause = $<HTMLButtonElement>(".pause");
  const stop = $<HTMLButtonElement>(".stop");

  let paused = false;
  let approval: ApprovalRequest | null = null;
  let last: { x: number; y: number } | null = null;
  /** Agent mouse events under way: the bar lets them through to the page. */
  let passthrough = 0;

  // Clicking the bar leaves focus where it was (in the page), so the user's
  // Pause doesn't blur the field the agent is typing into.
  bar.addEventListener("mousedown", (event) => event.preventDefault());

  const control = (action: ControlAction) => {
    const message: ControlMessage = { type: CONTROL_MESSAGE_TYPE, action };
    chrome.runtime.sendMessage(message).catch(() => {});
  };
  pause.addEventListener("click", () => control(paused ? "resume" : "pause"));
  stop.addEventListener("click", () => control("stop"));
  const decide = (decision: ApprovalDecision) => (event: Event) => {
    // Only a real click from the user: not one the page synthesised.
    if (!event.isTrusted || !approval) return;
    const message: ApprovalDecisionMessage = { type: APPROVAL_DECISION_MESSAGE_TYPE, id: approval.id, decision };
    chrome.runtime.sendMessage(message).catch(() => {});
  };
  $<HTMLButtonElement>(".allow-once").addEventListener("click", decide("once"));
  $<HTMLButtonElement>(".allow-always").addEventListener("click", decide("always"));
  $<HTMLButtonElement>(".deny").addEventListener("click", decide("deny"));

  const attach = () => {
    if (!host.isConnected) document.documentElement.appendChild(host);
  };
  attach();
  // Keep the host in place if the page rewrites its document.
  const observer = new MutationObserver(attach);
  observer.observe(document.documentElement, { childList: true });

  const remove = () => {
    observer.disconnect();
    host.remove();
    chrome.runtime.onMessage.removeListener(onMessage);
    g.__hermesOverlay = false;
  };

  const at = (x: number, y: number) => `translate(${x}px, ${y}px)`;

  const movePointer = ({ x, y, action }: PointerMessage) => {
    if (!pointer.classList.contains("shown")) {
      // First event: appear in place rather than flying in from the corner.
      pointer.style.transition = "none";
      pointer.style.transform = at(x, y);
      void pointer.offsetWidth;
      pointer.style.transition = "";
      pointer.classList.add("shown");
    } else {
      pointer.style.transform = at(x, y);
    }
    if (action === "click") {
      const ripple = document.createElement("div");
      ripple.className = "ripple";
      ripple.style.setProperty("--at", at(x, y));
      ripple.addEventListener("animationend", () => ripple.remove());
      root.appendChild(ripple);
    }
    if (action === "drag" && last && (last.x !== x || last.y !== y)) {
      const trail = document.createElement("div");
      trail.className = "trail";
      const length = Math.hypot(x - last.x, y - last.y);
      const angle = Math.atan2(y - last.y, x - last.x);
      trail.style.width = `${length}px`;
      trail.style.transform = `${at(last.x, last.y)} rotate(${angle}rad)`;
      trail.addEventListener("animationend", () => trail.remove());
      root.appendChild(trail);
    }
    last = { x, y };
  };

  const applyState = (state: OverlayStateMessage) => {
    if (!state.controlled) return remove();
    paused = state.paused;
    approval = state.approval ?? null;
    glow.classList.toggle("on", state.active && !state.paused);
    bar.classList.toggle("paused", state.paused);
    bar.classList.toggle("asking", approval !== null);
    label.textContent = approval
      ? `Allow Hermes to ${approval.action} on ${approval.origin}?`
      : state.paused
        ? "Hermes is paused"
        : state.allowAllSites
          ? "Hermes is controlling this tab · All sites allowed"
          : "Hermes is controlling this tab";
    pause.textContent = state.paused ? "Resume" : "Pause";
  };

  function onMessage(message: unknown, _sender: unknown, sendResponse: (r?: unknown) => void): undefined {
    const type = (message as { type?: unknown } | null)?.type;
    if (type === POINTER_MESSAGE_TYPE) movePointer(message as PointerMessage);
    else if (type === OVERLAY_STATE_MESSAGE_TYPE) applyState(message as OverlayStateMessage);
    else if (type === OVERLAY_VISIBILITY_MESSAGE_TYPE) {
      const visible = (message as OverlayVisibilityMessage).visible;
      host.style.setProperty("display", visible ? "block" : "none", "important");
      sendResponse({ visible });
    } else if (type === OVERLAY_PASSTHROUGH_MESSAGE_TYPE) {
      passthrough = Math.max(0, passthrough + ((message as OverlayPassthroughMessage).passthrough ? 1 : -1));
      bar.style.setProperty("pointer-events", passthrough > 0 ? "none" : "auto", "important");
      sendResponse({ passthrough: passthrough > 0 });
    }
    return undefined;
  }
  chrome.runtime.onMessage.addListener(onMessage);
}

mount();
