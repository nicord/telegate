import { describe, expect, it } from "vitest";
import { escapeHtml, json, sha256, timingSafeEqual } from "../src/utils.js";

describe("json", () => {
  it("defaults to 200 and forbids caching", async () => {
    const response = json({ ok: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(await response.json()).toEqual({ ok: true });
  });

  it("applies the status and extra headers", () => {
    const response = json({ ok: false }, 405, { Allow: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("sha256", () => {
  it("hashes text to 32 bytes", async () => {
    const digest = new Uint8Array(await sha256("abc"));
    expect(digest).toHaveLength(32);
    expect(digest[0]).toBe(0xba);
    expect(digest[31]).toBe(0xad);
  });
});

describe("timingSafeEqual", () => {
  it("accepts equal strings", async () => {
    expect(await timingSafeEqual("secret", "secret")).toBe(true);
  });

  it("rejects different strings, including different lengths", async () => {
    expect(await timingSafeEqual("secret", "secreT")).toBe(false);
    expect(await timingSafeEqual("secret", "secret-longer")).toBe(false);
    expect(await timingSafeEqual("", "secret")).toBe(false);
  });
});

describe("escapeHtml", () => {
  it("escapes the five HTML special characters", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&#60;a href=&#34;x&#34; title=&#39;y&#39;&#62;&#38;&#60;/a&#62;",
    );
  });

  it("leaves safe text alone and stringifies other values", () => {
    expect(escapeHtml("plain text")).toBe("plain text");
    expect(escapeHtml(42)).toBe("42");
  });
});
