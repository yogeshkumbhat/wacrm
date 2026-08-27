import { describe, expect, it } from "vitest";
import { isGone } from "./send";

describe("subscription pruning", () => {
  it("treats 404 and 410 as permanently gone", () => {
    // These are what a push service returns for an endpoint that will
    // never work again — cleared site data, uninstalled PWA, rotated
    // endpoint. Left in the table they are billed for on every message
    // forever: a cache with no eviction wearing a nicer name.
    expect(isGone(404)).toBe(true);
    expect(isGone(410)).toBe(true);
  });

  it("keeps a subscription that failed transiently", () => {
    // Deleting on a 500 or a rate-limit would silently unsubscribe a
    // working device because the push service had a bad minute.
    for (const status of [429, 500, 502, 503, undefined]) {
      expect(isGone(status)).toBe(false);
    }
  });
});
