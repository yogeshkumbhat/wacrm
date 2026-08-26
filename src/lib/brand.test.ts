import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `brand.ts` reads its values once, at module load, because that is how
 * Next inlines `NEXT_PUBLIC_*` at build time. So every case here has to
 * reset the module registry before importing — reading the constants a
 * second time in the same module instance would just re-read the first
 * environment and pass for the wrong reason.
 */
async function loadBrand(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) vi.stubEnv(key, "");
    else vi.stubEnv(key, value);
  }
  return import("./brand");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("brand", () => {
  it("falls back to upstream's identity when nothing is configured", async () => {
    const brand = await loadBrand({
      NEXT_PUBLIC_BRAND_NAME: undefined,
      NEXT_PUBLIC_BRAND_MARK_COLOR: undefined,
      NEXT_PUBLIC_BRAND_THEME: undefined,
    });

    // BRAND_NAME stays null on purpose: the sidebar uses that to keep
    // its translated tagline instead of printing "wacrm" into a
    // localised surface.
    expect(brand.BRAND_NAME).toBeNull();
    expect(brand.BRAND_TITLE).toBe("wacrm");
    expect(brand.BRAND_MARK_COLOR).toBe("#7c3aed");
    expect(brand.BRAND_THEME).toBe("violet");
  });

  it("takes the configured name, mark colour and accent", async () => {
    const brand = await loadBrand({
      NEXT_PUBLIC_BRAND_NAME: "FotoLama CRM",
      NEXT_PUBLIC_BRAND_MARK_COLOR: "#14676B",
      NEXT_PUBLIC_BRAND_THEME: "teal",
    });

    expect(brand.BRAND_NAME).toBe("FotoLama CRM");
    expect(brand.BRAND_TITLE).toBe("FotoLama CRM");
    expect(brand.BRAND_MARK_COLOR).toBe("#14676B");
    expect(brand.BRAND_THEME).toBe("teal");
  });

  it("treats a blank or whitespace value as unset, not as an empty name", async () => {
    const brand = await loadBrand({
      NEXT_PUBLIC_BRAND_NAME: "   ",
      NEXT_PUBLIC_BRAND_MARK_COLOR: "",
      NEXT_PUBLIC_BRAND_THEME: "  ",
    });

    expect(brand.BRAND_NAME).toBeNull();
    expect(brand.BRAND_TITLE).toBe("wacrm");
    expect(brand.BRAND_MARK_COLOR).toBe("#7c3aed");
    expect(brand.BRAND_THEME).toBe("violet");
  });

  it("trims a name that picked up padding in a server .env", async () => {
    const brand = await loadBrand({ NEXT_PUBLIC_BRAND_NAME: "  FotoLama CRM  " });
    expect(brand.BRAND_NAME).toBe("FotoLama CRM");
  });

  it("ignores an accent that is not in the catalog", async () => {
    // The failure this guards against is not cosmetic: an unknown id
    // lands on <html data-theme="chartreuse">, no accent block matches,
    // and every --primary token in the app resolves to nothing.
    const brand = await loadBrand({ NEXT_PUBLIC_BRAND_THEME: "chartreuse" });
    expect(brand.BRAND_THEME).toBe("violet");
  });
});
