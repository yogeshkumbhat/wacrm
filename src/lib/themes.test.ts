import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isThemeId, THEME_IDS, THEMES } from "./themes";

const globalsCss = readFileSync(
  join(process.cwd(), "src/app/globals.css"),
  "utf8",
);

/**
 * Adding a theme is documented in themes.ts as a two-step change: the
 * CSS block, then the catalog entry. Nothing enforced the first step,
 * and skipping it does not throw — the picker simply offers an accent
 * that sets `data-theme` to an id no block matches, leaving --primary,
 * --ring and every sidebar accent token undefined across the whole app.
 * These tests are that enforcement.
 */
describe("theme catalog", () => {
  it("has a metadata entry for every id, in the same order", () => {
    expect(THEMES.map((theme) => theme.id)).toEqual([...THEME_IDS]);
  });

  it.each([...THEME_IDS])("ships a CSS block for %s", (id) => {
    expect(globalsCss).toContain(`html[data-theme="${id}"]`);
  });

  it.each([...THEMES])(
    "keeps $id's picker swatch equal to its --primary",
    ({ id, swatch }) => {
      const block = globalsCss.split(`html[data-theme="${id}"]`)[1] ?? "";
      const primary = block.split("}")[0].match(/--primary:\s*([^;]+);/)?.[1];
      expect(primary?.trim()).toBe(swatch);
    },
  );

  it("rejects an id that is not in the catalog", () => {
    expect(isThemeId("teal")).toBe(true);
    expect(isThemeId("chartreuse")).toBe(false);
    expect(isThemeId(undefined)).toBe(false);
  });
});
