// Site policy: which origin a page belongs to (the unit the user approves),
// the blocklist rules, and which form fields count as sensitive. Pure
// functions, shared by the extension and its popup and covered by unit tests.

/**
 * The key a page's site approval is stored under: the URL's origin for
 * http(s) ("https://example.com", port included when not the default),
 * "file://" for every local file, "data:" for every data: URL. null for
 * pages that need no approval (about:blank, the new tab page) and for URLs
 * that can't be parsed.
 */
export function originKey(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (isBlankPage(parsed)) return null;
  switch (parsed.protocol) {
    case "http:":
    case "https:":
      return parsed.origin;
    case "file:":
      return "file://";
    case "data:":
      return "data:";
    default:
      // chrome://, chrome-extension:// and the like: "scheme://host".
      return parsed.host ? `${parsed.protocol}//${parsed.host}` : `${parsed.protocol}`;
  }
}

/** A page with nothing on it to protect: no approval needed, never blocked. */
export function isBlankPage(url: string | URL): boolean {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }
  if (parsed.href === "about:blank") return true;
  return parsed.protocol === "chrome:" && (parsed.host === "newtab" || parsed.host === "new-tab-page");
}

// --- Blocklist ------------------------------------------------------------------
//
// One rule per entry: [scheme://]host[/path], with optional comment after "#".
//   - host "example.com" matches example.com only; "*.example.com" matches it
//     and every subdomain; "*" matches every host (only useful with a scheme).
//   - without a scheme a rule covers http and https; with one, only that scheme.
//   - a path limits the rule to that path and below ("/security" matches
//     "/security" and "/security/x", not "/security-checkup").
//   - ports are ignored.

export interface BlockRule {
  /** The rule as written (without its comment). */
  source: string;
  /** Lowercase scheme without ":" or null for http/https. */
  scheme: string | null;
  /** Lowercase host; leading "*." for subdomain rules; "*" for any. */
  host: string;
  /** Path prefix starting with "/", or "" for the whole host. */
  path: string;
  /** Category or note after "#". */
  label?: string;
}

export class BlockRuleError extends Error {}

/** Parse one rule. Throws BlockRuleError for rules that can't match anything sensible. */
export function parseBlockRule(line: string): BlockRule {
  const hash = line.indexOf("#");
  const label = hash >= 0 ? line.slice(hash + 1).trim() || undefined : undefined;
  const source = (hash >= 0 ? line.slice(0, hash) : line).trim();
  if (source === "") throw new BlockRuleError("empty rule");
  let rest = source;
  let scheme: string | null = null;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (schemeMatch) {
    scheme = schemeMatch[1]!.toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  }
  const slash = rest.indexOf("/");
  let host = (slash >= 0 ? rest.slice(0, slash) : rest).toLowerCase();
  let path = slash >= 0 ? rest.slice(slash) : "";
  host = host.replace(/:\d+$/, "");
  // "/*" or trailing "/" means the whole host or path.
  path = path.replace(/\/\*?$/, "");
  if (host === "") {
    if (!scheme) throw new BlockRuleError(`rule "${source}" has no host`);
    host = "*";
  }
  if (host === "*" && !scheme) throw new BlockRuleError(`rule "${source}" would block every website`);
  if (!/^(\*|(\*\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)*)$/.test(host)) {
    throw new BlockRuleError(`rule "${source}": "${host}" is not a host name or *.host pattern`);
  }
  return { source, scheme, host, path, ...(label ? { label } : {}) };
}

/** Parse rules, skipping blank and comment-only lines; reports the bad ones. */
export function parseBlockList(lines: readonly string[]): { rules: BlockRule[]; errors: string[] } {
  const rules: BlockRule[] = [];
  const errors: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    try {
      rules.push(parseBlockRule(trimmed));
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  return { rules, errors };
}

function hostMatches(pattern: string, host: string): boolean {
  if (pattern === "*") return true;
  if (pattern.startsWith("*.")) {
    const base = pattern.slice(2);
    return host === base || host.endsWith(`.${base}`);
  }
  return host === pattern;
}

function pathMatches(prefix: string, path: string): boolean {
  if (prefix === "") return true;
  const p = prefix.toLowerCase();
  const actual = path.toLowerCase();
  return actual === p || actual.startsWith(p.endsWith("/") ? p : `${p}/`);
}

export function ruleMatches(rule: BlockRule, url: string | URL): boolean {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return false;
  }
  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  if (rule.scheme === null ? scheme !== "http" && scheme !== "https" : scheme !== rule.scheme) return false;
  // URL lowercases hosts and drops a trailing dot only sometimes; normalise.
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  return hostMatches(rule.host, host) && pathMatches(rule.path, parsed.pathname);
}

/** The first rule that blocks this URL, if any. Blank pages are never blocked. */
export function findBlockingRule(rules: readonly BlockRule[], url: string): BlockRule | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (isBlankPage(parsed)) return undefined;
  return rules.find((rule) => ruleMatches(rule, parsed));
}

/**
 * The blocklist a fresh install starts with. The user edits it in the popup;
 * the agent has no way to change it.
 */
export const DEFAULT_BLOCKLIST: readonly string[] = [
  // Browser internals and other extensions.
  "chrome://*  # browser settings and internal pages",
  "chrome-untrusted://*  # browser internal pages",
  "chrome-extension://*  # extensions",
  "devtools://*  # developer tools",
  "view-source://*  # page source",
  // Extension stores.
  "chromewebstore.google.com  # Chrome Web Store",
  "chrome.google.com/webstore  # Chrome Web Store",
  "microsoftedge.microsoft.com/addons  # extension store",
  // Google account security.
  "myaccount.google.com/security  # Google account security",
  "myaccount.google.com/signinoptions  # Google account security",
  "myaccount.google.com/apppasswords  # Google account security",
  "myaccount.google.com/recovery  # Google account security",
  "accounts.google.com/signin/challenge  # Google sign-in challenges",
  "accounts.google.com/v3/signin/challenge  # Google sign-in challenges",
  "accounts.google.com/b/0/managedevices  # Google account security",
  // Password managers.
  "passwords.google.com  # password manager",
  "*.1password.com  # password manager",
  "*.1password.eu  # password manager",
  "*.lastpass.com  # password manager",
  "*.bitwarden.com  # password manager",
  "*.bitwarden.eu  # password manager",
  "*.dashlane.com  # password manager",
  "*.keepersecurity.com  # password manager",
  "*.nordpass.com  # password manager",
  "*.roboform.com  # password manager",
  "pass.proton.me  # password manager",
  // Payments and banking.
  "*.bank  # banking",
  "*.paypal.com  # payments",
  "*.stripe.com  # payments",
  "pay.google.com  # payments",
  "wallet.google.com  # payments",
  "*.venmo.com  # payments",
  "*.cash.app  # payments",
  "*.wise.com  # payments",
  "*.payoneer.com  # payments",
  "*.revolut.com  # banking",
  "*.chase.com  # banking",
  "*.bankofamerica.com  # banking",
  "*.wellsfargo.com  # banking",
  "*.citi.com  # banking",
  "*.capitalone.com  # banking",
  "*.usbank.com  # banking",
  "*.hsbc.com  # banking",
  "*.barclays.co.uk  # banking",
  "*.americanexpress.com  # banking",
  "*.discover.com  # banking",
  "*.schwab.com  # banking",
  "*.fidelity.com  # banking",
  "*.coinbase.com  # crypto exchange",
  "*.binance.com  # crypto exchange",
  "*.kraken.com  # crypto exchange",
  "*.esewa.com.np  # payments",
  "*.khalti.com  # payments",
];

// --- Sensitive fields -----------------------------------------------------------

export interface FieldDescriptor {
  /** Lowercase tag name, e.g. "input". */
  tag: string;
  /** The input's type attribute (inputs only). */
  type?: string | null;
  /** The autocomplete attribute. */
  autocomplete?: string | null;
}

const SENSITIVE_AUTOCOMPLETE = new Set(["one-time-code", "current-password", "new-password"]);

/**
 * Why the field is sensitive (for the error message), or null if it isn't:
 * password inputs, and fields whose autocomplete tokens name a card detail
 * (cc-*), a one-time code or a password.
 */
export function sensitiveFieldReason(field: FieldDescriptor): string | null {
  const tag = field.tag.toLowerCase();
  if (tag === "input" && (field.type ?? "").trim().toLowerCase() === "password") return "a password field";
  for (const token of (field.autocomplete ?? "").toLowerCase().split(/\s+/)) {
    if (token.startsWith("cc-")) return `a payment card field (autocomplete=${token})`;
    if (SENSITIVE_AUTOCOMPLETE.has(token)) {
      return token === "one-time-code" ? "a one-time code field" : `a password field (autocomplete=${token})`;
    }
  }
  return null;
}
