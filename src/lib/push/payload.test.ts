import { describe, expect, it } from "vitest";
import { buildInboundPayload, displayName, truncate } from "./payload";

describe("push payload", () => {
  describe("truncate", () => {
    it("leaves a short message alone", () => {
      expect(truncate("Hi, is the studio free on the 4th?")).toBe(
        "Hi, is the studio free on the 4th?",
      );
    });

    it("collapses newlines and runs of whitespace", () => {
      // A lock screen renders these as spaces anyway; collapsing here
      // means the truncation limit counts visible characters.
      expect(truncate("line one\n\nline   two")).toBe("line one line two");
    });

    it("cuts on a word boundary when one is near the limit", () => {
      const text = "a".repeat(100) + " " + "b".repeat(60);
      const out = truncate(text, 120);
      expect(out.endsWith("…")).toBe(true);
      expect(out).not.toContain("b");
    });

    it("cuts mid-word rather than losing most of the message", () => {
      // No space anywhere near the limit — breaking on the last space
      // would throw away almost everything.
      const out = truncate("x".repeat(200), 120);
      expect(out).toHaveLength(121); // 120 chars + ellipsis
    });
  });

  describe("displayName", () => {
    it("prefers the contact's name", () => {
      expect(displayName("Priya Sharma", "919876543210")).toBe("Priya Sharma");
    });

    it("falls back to the phone number, with a +", () => {
      expect(displayName(null, "919876543210")).toBe("+919876543210");
      expect(displayName("   ", "+919876543210")).toBe("+919876543210");
    });

    it("never renders an empty title", () => {
      // A notification with a blank title is dropped by some platforms.
      expect(displayName(null, null)).toBe("New message");
    });
  });

  describe("buildInboundPayload", () => {
    it("carries the sender and the text", () => {
      const p = buildInboundPayload({
        contactName: "Priya Sharma",
        contactPhone: "919876543210",
        contentType: "text",
        text: "Do you cover destination weddings?",
        conversationId: "abc-123",
      });
      expect(p.title).toBe("Priya Sharma");
      expect(p.body).toBe("Do you cover destination weddings?");
    });

    it("deep links to the conversation the Inbox actually reads", () => {
      // inbox/page.tsx reads `?c=<id>`; any other param opens the list
      // with nothing selected, which is the whole value of the tap.
      const p = buildInboundPayload({ conversationId: "abc-123" });
      expect(p.url).toBe("/inbox?c=abc-123");
    });

    it("escapes the conversation id in the URL", () => {
      const p = buildInboundPayload({ conversationId: "a b&c" });
      expect(p.url).toBe("/inbox?c=a%20b%26c");
    });

    it("labels media instead of showing an empty body", () => {
      for (const [type, label] of [
        ["image", "📷 Photo"],
        ["audio", "🎤 Voice message"],
        ["document", "📎 Document"],
        ["location", "📍 Location"],
      ] as const) {
        const p = buildInboundPayload({ contentType: type, text: null, conversationId: "c" });
        expect(p.body).toBe(label);
      }
    });

    it("falls back for an unknown content type", () => {
      const p = buildInboundPayload({ contentType: "hologram", conversationId: "c" });
      expect(p.body).toBe("New message");
    });

    it("treats whitespace-only text as no text", () => {
      const p = buildInboundPayload({ contentType: "image", text: "   ", conversationId: "c" });
      expect(p.body).toBe("📷 Photo");
    });

    it("tags by conversation so repeats collapse instead of stacking", () => {
      // Six lines from one customer must replace each other on the
      // lock screen, not produce six notifications.
      const a = buildInboundPayload({ conversationId: "same", text: "one" });
      const b = buildInboundPayload({ conversationId: "same", text: "two" });
      expect(a.tag).toBe(b.tag);
      const c = buildInboundPayload({ conversationId: "other", text: "three" });
      expect(c.tag).not.toBe(a.tag);
    });
  });
});
