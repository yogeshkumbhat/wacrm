import { describe, expect, it } from "vitest";
import { pushSupport, urlBase64ToUint8Array } from "./client-keys";

describe("urlBase64ToUint8Array", () => {
  it("decodes a real 65-byte VAPID public key", () => {
    // Uncompressed P-256 point: 0x04 followed by 64 bytes. If the
    // padding or the -_ → +/ swap is wrong this comes out the wrong
    // length, and pushManager.subscribe() throws an opaque DOMException.
    const key =
      "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U";
    const bytes = urlBase64ToUint8Array(key);
    expect(bytes).toHaveLength(65);
    expect(bytes[0]).toBe(4);
  });

  it("handles base64url characters that plain base64 would reject", () => {
    const bytes = urlBase64ToUint8Array("-_-_");
    expect(Array.from(bytes)).toEqual([251, 255, 191]);
  });

  it("restores missing padding", () => {
    // "QQ" is one byte with two '=' stripped; atob() rejects it unpadded.
    expect(Array.from(urlBase64ToUint8Array("QQ"))).toEqual([65]);
  });

  it("rejects an empty key rather than subscribing with nothing", () => {
    expect(() => urlBase64ToUint8Array("  ")).toThrow(/empty/i);
  });
});

describe("pushSupport", () => {
  // `'PushManager' in win` is true for a key present-but-undefined, so
  // the no-push cases must OMIT the key entirely, not set it undefined.
  const win = () =>
    ({ matchMedia: () => ({ matches: false }) }) as unknown as Window;

  it("is supported when the browser has both APIs", () => {
    const nav = { serviceWorker: {}, userAgent: "Chrome" } as unknown as Navigator;
    const w = { PushManager: function () {}, matchMedia: () => ({ matches: false }) } as unknown as Window;
    expect(pushSupport(nav, w)).toEqual({ supported: true, reason: "ok" });
  });

  it("reports no service worker", () => {
    const nav = { userAgent: "Chrome" } as unknown as Navigator;
    expect(pushSupport(nav, win()).reason).toBe("no-service-worker");
  });

  it("tells an iPhone in Safari to install to the Home Screen first", () => {
    // iOS exposes Web Push only to a Home-Screen install. Without this
    // branch the UI shows a button that can never work.
    const nav = {
      serviceWorker: {},
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari",
    } as unknown as Navigator;
    expect(pushSupport(nav, win()).reason).toBe("ios-needs-install");
  });

  it("reports a plain unsupported browser separately from iOS", () => {
    const nav = { serviceWorker: {}, userAgent: "SomeOldBrowser" } as unknown as Navigator;
    expect(pushSupport(nav, win()).reason).toBe("no-push");
  });
});
