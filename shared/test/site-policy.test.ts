import { describe, expect, it } from "vitest";
import {
  DEFAULT_BLOCKLIST,
  findBlockingRule,
  isBlankPage,
  originKey,
  parseBlockList,
  parseBlockRule,
  sensitiveFieldReason,
} from "../src/index.js";

describe("originKey", () => {
  it("uses the origin for http(s), keeping non-default ports", () => {
    expect(originKey("https://example.com/a/b?q=1#x")).toBe("https://example.com");
    expect(originKey("https://Example.COM:443/")).toBe("https://example.com");
    expect(originKey("http://localhost:8080/x")).toBe("http://localhost:8080");
    expect(originKey("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(originKey("http://[::1]:9/")).toBe("http://[::1]:9");
  });

  it("keeps http and https and subdomains apart", () => {
    expect(originKey("http://example.com")).not.toBe(originKey("https://example.com"));
    expect(originKey("https://www.example.com")).not.toBe(originKey("https://example.com"));
  });

  it("groups file: and data: URLs", () => {
    expect(originKey("file:///home/me/a.html")).toBe("file://");
    expect(originKey("data:text/html,<p>hi</p>")).toBe("data:");
  });

  it("needs no approval for blank pages or unparsable URLs", () => {
    expect(originKey("about:blank")).toBeNull();
    expect(originKey("chrome://newtab/")).toBeNull();
    expect(originKey("not a url")).toBeNull();
    expect(isBlankPage("about:blank")).toBe(true);
    expect(isBlankPage("about:blank#x")).toBe(false);
  });

  it("names other schemes by scheme and host", () => {
    expect(originKey("chrome://settings/passwords")).toBe("chrome://settings");
  });
});

describe("parseBlockRule", () => {
  it("parses host, subdomain, path, scheme and comment", () => {
    expect(parseBlockRule("Example.com")).toEqual({ source: "Example.com", scheme: null, host: "example.com", path: "" });
    expect(parseBlockRule("*.bank.example  # my bank")).toEqual({
      source: "*.bank.example",
      scheme: null,
      host: "*.bank.example",
      path: "",
      label: "my bank",
    });
    expect(parseBlockRule("accounts.google.com/signin/challenge/")).toMatchObject({
      host: "accounts.google.com",
      path: "/signin/challenge",
    });
    expect(parseBlockRule("chrome://*")).toMatchObject({ scheme: "chrome", host: "*", path: "" });
    expect(parseBlockRule("chrome-extension://")).toMatchObject({ scheme: "chrome-extension", host: "*" });
    expect(parseBlockRule("https://pay.example:8443/x")).toMatchObject({ scheme: "https", host: "pay.example", path: "/x" });
  });

  it("rejects rules that match nothing sensible or everything", () => {
    expect(() => parseBlockRule("")).toThrow(/empty/);
    expect(() => parseBlockRule("# only a comment")).toThrow(/empty/);
    expect(() => parseBlockRule("*")).toThrow(/every website/);
    expect(() => parseBlockRule("/path")).toThrow(/no host/);
    expect(() => parseBlockRule("exa mple.com")).toThrow(/not a host/);
    expect(() => parseBlockRule("foo.*.com")).toThrow(/not a host/);
  });

  it("parseBlockList skips blanks and comments and reports errors", () => {
    const { rules, errors } = parseBlockList(["", "# heading", "a.com", "*", " b.com "]);
    expect(rules.map((r) => r.host)).toEqual(["a.com", "b.com"]);
    expect(errors).toHaveLength(1);
  });
});

describe("findBlockingRule", () => {
  const rules = parseBlockList([
    "bank.example",
    "*.pay.example",
    "accounts.example.com/security",
    "chrome://*",
    "https://secure-only.example",
  ]).rules;
  const blocked = (url: string) => findBlockingRule(rules, url)?.source;

  it("matches exact hosts only for plain rules", () => {
    expect(blocked("https://bank.example/login")).toBe("bank.example");
    expect(blocked("http://bank.example:8080/")).toBe("bank.example");
    expect(blocked("https://www.bank.example/")).toBeUndefined();
    expect(blocked("https://notbank.example/")).toBeUndefined();
  });

  it("matches the host and every subdomain for *. rules", () => {
    expect(blocked("https://pay.example/")).toBe("*.pay.example");
    expect(blocked("https://a.b.pay.example/")).toBe("*.pay.example");
    expect(blocked("https://evilpay.example/")).toBeUndefined();
    expect(blocked("https://pay.example.evil.com/")).toBeUndefined();
  });

  it("matches paths on segment boundaries, case-insensitively", () => {
    expect(blocked("https://accounts.example.com/security")).toBe("accounts.example.com/security");
    expect(blocked("https://accounts.example.com/Security/2fa")).toBe("accounts.example.com/security");
    expect(blocked("https://accounts.example.com/security-checkup")).toBeUndefined();
    expect(blocked("https://accounts.example.com/")).toBeUndefined();
  });

  it("limits scheme rules to their scheme and plain rules to http(s)", () => {
    expect(blocked("chrome://settings/")).toBe("chrome://*");
    expect(blocked("https://secure-only.example/")).toBe("https://secure-only.example");
    expect(blocked("http://secure-only.example/")).toBeUndefined();
    expect(blocked("ftp://bank.example/")).toBeUndefined();
  });

  it("ignores a trailing dot in the host", () => {
    expect(blocked("https://bank.example./")).toBe("bank.example");
  });

  it("never blocks blank pages or unparsable URLs", () => {
    expect(findBlockingRule(parseBlockList(["chrome://*"]).rules, "chrome://newtab/")).toBeUndefined();
    expect(blocked("about:blank")).toBeUndefined();
    expect(blocked("::")).toBeUndefined();
  });

  it("the default list parses cleanly and covers the required categories", () => {
    const parsed = parseBlockList(DEFAULT_BLOCKLIST);
    expect(parsed.errors).toEqual([]);
    const hit = (url: string) => findBlockingRule(parsed.rules, url) !== undefined;
    expect(hit("chrome://settings")).toBe(true);
    expect(hit("chrome-extension://abcdefghijklmnop/popup.html")).toBe(true);
    expect(hit("https://chromewebstore.google.com/detail/x")).toBe(true);
    expect(hit("https://chrome.google.com/webstore/category/extensions")).toBe(true);
    expect(hit("https://myaccount.google.com/security")).toBe(true);
    expect(hit("https://accounts.google.com/v3/signin/challenge/pwd")).toBe(true);
    expect(hit("https://www.paypal.com/myaccount")).toBe(true);
    expect(hit("https://my.1password.com/")).toBe(true);
    expect(hit("https://vault.bitwarden.com/")).toBe(true);
    expect(hit("https://secure.chase.com/")).toBe(true);
    expect(hit("https://www.google.com/search?q=x")).toBe(false);
    expect(hit("https://accounts.google.com/")).toBe(false);
    expect(hit("https://example.com/")).toBe(false);
    expect(hit("http://127.0.0.1:8080/")).toBe(false);
  });
});

describe("sensitiveFieldReason", () => {
  it("flags password inputs", () => {
    expect(sensitiveFieldReason({ tag: "input", type: "password" })).toMatch(/password/);
    expect(sensitiveFieldReason({ tag: "INPUT", type: " Password " })).toMatch(/password/);
  });

  it("flags card, one-time-code and password autocomplete tokens", () => {
    expect(sensitiveFieldReason({ tag: "input", type: "text", autocomplete: "cc-number" })).toMatch(/card/);
    expect(sensitiveFieldReason({ tag: "input", autocomplete: "billing cc-csc" })).toMatch(/card/);
    expect(sensitiveFieldReason({ tag: "input", autocomplete: "one-time-code" })).toMatch(/one-time/);
    expect(sensitiveFieldReason({ tag: "input", autocomplete: "section-a current-password" })).toMatch(/password/);
    expect(sensitiveFieldReason({ tag: "input", autocomplete: "new-password" })).toMatch(/password/);
    expect(sensitiveFieldReason({ tag: "textarea", autocomplete: "one-time-code" })).toMatch(/one-time/);
  });

  it("allows ordinary fields", () => {
    expect(sensitiveFieldReason({ tag: "input", type: "text" })).toBeNull();
    expect(sensitiveFieldReason({ tag: "input", type: "email", autocomplete: "username" })).toBeNull();
    expect(sensitiveFieldReason({ tag: "textarea" })).toBeNull();
    expect(sensitiveFieldReason({ tag: "select", type: "password" })).toBeNull();
    expect(sensitiveFieldReason({ tag: "input", autocomplete: "occ-thing" })).toBeNull();
  });
});
