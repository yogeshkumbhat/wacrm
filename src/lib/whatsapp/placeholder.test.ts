import { describe, expect, it, vi } from "vitest";
import { placeholderText } from "./placeholder";
import { applyEditOrRevoke, textOf } from "./coexistence";

describe("placeholderText", () => {
  it("never shows a bare Meta type in brackets", () => {
    for (const t of ["errors", "media_placeholder", "edit", "poll_creation", "something_new"]) {
      expect(placeholderText(t)).not.toMatch(/^\[.*\]$/);
    }
  });
  it("says history media and unshared messages are still on the phone", () => {
    expect(placeholderText("media_placeholder")).toMatch(/on the phone/);
    expect(placeholderText("errors")).toMatch(/on the phone/);
  });
  it("treats 131060 as an unavailable message and names other unsupported errors", () => {
    expect(placeholderText("unsupported", [{ code: 131060 }])).toBe(placeholderText("errors"));
    expect(placeholderText("unsupported", [{ code: 131051, title: "Message type unknown" }])).toMatch(/Message type unknown/);
  });
  it("shows an edit's new text when Meta sends it", () => {
    expect(textOf({ id: "e", from: "1", timestamp: "1", type: "edit",
      edit: { original_message_id: "o", message: { type: "text", text: { body: "new" } } } })).toBe("new");
  });
});

function fakeDb(rows: unknown[]) {
  const calls: Record<string, unknown> = {};
  const chain = {
    from: vi.fn(() => chain),
    update: vi.fn((v) => { calls.update = v; return chain; }),
    eq: vi.fn((k, v) => { calls[k] = v; return chain; }),
    select: vi.fn(async () => ({ data: rows, error: null })),
  };
  return { chain, calls };
}

describe("applyEditOrRevoke", () => {
  it("rewrites the original message with the edited text", async () => {
    const { chain, calls } = fakeDb([{ id: "row" }]);
    const ok = await applyEditOrRevoke(chain, "conv", { type: "edit",
      edit: { original_message_id: "wamid.o", message: { type: "text", text: { body: "fixed" } } } });
    expect(ok).toBe(true);
    expect(calls).toMatchObject({ update: { content_text: "fixed" }, conversation_id: "conv", message_id: "wamid.o" });
  });
  it("marks a revoked message deleted", async () => {
    const { chain, calls } = fakeDb([{ id: "row" }]);
    expect(await applyEditOrRevoke(chain, "conv", { type: "revoke", revoke: { original_message_id: "wamid.o" } })).toBe(true);
    expect(calls.update).toEqual({ content_text: "This message was deleted" });
  });
  it("returns false when the original never reached the CRM, so the caller stores it", async () => {
    const { chain } = fakeDb([]);
    expect(await applyEditOrRevoke(chain, "conv", { type: "revoke", revoke: { original_message_id: "x" } })).toBe(false);
  });
});
