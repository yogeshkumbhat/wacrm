import { beforeEach, describe, expect, it, vi } from "vitest";

// ============================================================
// Two taps on one question (2026-12-16).
//
// A host tapped "In 1 to 3 months" then "Later than that" three seconds
// apart; both webhooks read the run at q_when and both sent q_guests, so
// the customer got "And roughly how many guests?" twice. The fake below
// honours the optimistic `.eq('current_node_key', …)` precondition, so the
// assertion is about what was SENT, not what a helper returned.
// ============================================================

const h = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  nodes: [] as Record<string, unknown>[],
  sentButtons: [] as string[],
}));

vi.mock("./admin-client", () => {
  function builder(table: string) {
    const filters: Record<string, unknown> = {};
    let patch: Record<string, unknown> | null = null;
    const b: Record<string, unknown> = {
      select: () => b,
      in: () => b,
      filter: () => b,
      order: () => b,
      limit: () => b,
      is: (k: string, v: unknown) => {
        filters[k] = v;
        return b;
      },
      eq: (k: string, v: unknown) => {
        filters[k] = v;
        return b;
      },
      insert: () => b,
      update: (p: Record<string, unknown>) => {
        patch = p;
        return b;
      },
      maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({ data: null, error: null }),
      then: (resolve: (r: unknown) => unknown) => {
        if (table === "flow_nodes") return resolve({ data: h.nodes, error: null });
        if (table === "flows")
          return resolve({ data: [{ id: "f", fallback_policy: { on_unknown_reply: "ignore" } }], error: null });
        if (table === "flow_run_events") return resolve({ data: [], error: null, count: 0 });
        if (table === "flow_runs") {
          const run = h.run!;
          if (patch) {
            const ok = Object.entries(filters).every(
              ([k, v]) => k === "id" || run[k] === v,
            );
            if (ok) Object.assign(run, patch);
            return resolve({ data: ok ? [{ id: run.id }] : [], error: null });
          }
          // Each webhook gets its own snapshot of the row, like a SELECT.
          return resolve({ data: run.status === "active" ? [{ ...run }] : [], error: null });
        }
        return resolve({ data: [], error: null });
      },
    };
    return b;
  }
  return {
    supabaseAdmin: () => ({
      from: (t: string) => builder(t),
      rpc: () => Promise.resolve({ error: null }),
    }),
  };
});

vi.mock("./meta-send", () => ({
  engineSendText: vi.fn(async () => ({ whatsapp_message_id: "w.t" })),
  engineSendMedia: vi.fn(async () => ({ whatsapp_message_id: "w.m" })),
  engineSendInteractiveButtons: vi.fn(async (a: { bodyText: string }) => {
    // Yield so a second webhook can interleave mid-send, as in production.
    await new Promise((r) => setTimeout(r, 5));
    h.sentButtons.push(a.bodyText);
    return { whatsapp_message_id: "w.b" };
  }),
  engineSendInteractiveList: vi.fn(async () => ({ whatsapp_message_id: "w.l" })),
}));

import { dispatchInboundToFlows, isStaleTap } from "./engine";

const node = (node_key: string, node_type: string, config: unknown) => ({
  id: node_key, flow_id: "f", node_key, node_type, config,
});
const NODES = [
  node("q_when", "send_buttons", {
    text: "When is the wedding?",
    buttons: [
      { reply_id: "soon", title: "In 1 to 3 months", next_node_key: "q_guests" },
      { reply_id: "later", title: "Later than that", next_node_key: "q_guests" },
    ],
  }),
  node("q_guests", "send_buttons", {
    text: "And roughly how many guests?",
    buttons: [{ reply_id: "g300", title: "Under 300", next_node_key: "done" }],
  }),
  node("done", "end", {}),
];

const tap = (reply_id: string, id: string) =>
  dispatchInboundToFlows({
    accountId: "a", userId: "u", contactId: "c", conversationId: "cv",
    isFirstInboundMessage: false,
    message: { kind: "interactive_reply", reply_id, reply_title: reply_id, meta_message_id: id },
  });

beforeEach(() => {
  h.nodes = NODES;
  h.sentButtons = [];
  h.run = {
    id: "r", flow_id: "f", account_id: "a", user_id: "u", contact_id: "c",
    conversation_id: "cv", status: "active", current_node_key: "q_when",
    vars: {}, reprompt_count: 0,
  };
});

describe("two taps on one question", () => {
  it("TC-FLOW-TAP-01 — taps arriving together send the next question once", async () => {
    const [a, b] = await Promise.all([tap("soon", "m1"), tap("later", "m2")]);
    expect(h.sentButtons).toEqual(["And roughly how many guests?"]);
    expect(h.run!.current_node_key).toBe("q_guests");
    // Both are consumed: neither reaches the AI as a fresh message.
    expect(a.consumed && b.consumed).toBe(true);
  });

  it("TC-FLOW-TAP-02 — a late tap on the answered question is swallowed, not re-asked or handed to the AI", async () => {
    await tap("soon", "m1");
    const late = await tap("later", "m2");
    expect(h.sentButtons).toEqual(["And roughly how many guests?"]);
    expect(late.consumed).toBe(true);
  });

  it("TC-FLOW-TAP-03 — the current question's own tap still advances", async () => {
    await tap("soon", "m1");
    await tap("g300", "m2");
    expect(h.run!.status).not.toBe("active");
  });
});

describe("isStaleTap", () => {
  const map = new Map(NODES.map((n) => [n.node_key, n as never]));
  it("is true for another node's button, false for the current node's or an unknown id", () => {
    expect(isStaleTap(map, "q_guests", "later")).toBe(true);
    expect(isStaleTap(map, "q_guests", "g300")).toBe(false);
    expect(isStaleTap(map, "q_guests", "nope")).toBe(false);
  });
});
