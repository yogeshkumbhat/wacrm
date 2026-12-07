import { afterEach, describe, expect, it, vi } from "vitest";
import { requestCoexistenceSync } from "./meta-api";

describe("requestCoexistenceSync", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts the sync type to the number's smb_app_data edge", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ messaging_product: "whatsapp", request_id: "req-1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const id = await requestCoexistenceSync({ phoneNumberId: "316", accessToken: "tok", syncType: "history" });

    expect(id).toBe("req-1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/316\/smb_app_data$/);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(init.body as string)).toEqual({ messaging_product: "whatsapp", sync_type: "history" });
  });

  it("throws Meta's error when the window has closed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "Sync window expired", code: 100 } }), { status: 400 }),
    ));
    await expect(
      requestCoexistenceSync({ phoneNumberId: "316", accessToken: "tok", syncType: "smb_app_state_sync" }),
    ).rejects.toThrow(/Sync window expired/);
  });
});
