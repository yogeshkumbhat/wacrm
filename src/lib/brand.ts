/**
 * Per-instance branding.
 *
 * One checkout, several deployments: this fork runs as `wacrm` on
 * crm.mytriplama.com and as `FotoLama CRM` on crm.fotolama.com, built
 * from the same source into two different `APP_DIR`s. Anything that
 * differs between them therefore has to come from the environment,
 * not from a code fork — a second copy of the tree is how the two
 * silently drift apart.
 *
 * 🔴 `NEXT_PUBLIC_*` is compiled in at BUILD time, not read at runtime.
 * Changing any value here means a full redeploy of that instance;
 * `pm2 restart` will not pick it up. The references below are written
 * out longhand (`process.env.NEXT_PUBLIC_BRAND_NAME`, never
 * `process.env[key]`) because that literal form is what Next inlines.
 *
 * Every value falls back to upstream's, so an instance that sets none
 * of these looks exactly as it did before this module existed.
 */

import { DEFAULT_THEME, isThemeId, type ThemeId } from "./themes";

/** Trim, then treat an empty string as "not set" — a blank line in a
 *  server `.env` is a typo, not a request for an empty product name. */
function envOrNull(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * The product name, in <title>, the sidebar and invite copy.
 * `null` when unset, so callers can keep upstream's i18n string
 * instead of hard-coding "wacrm" into a translated surface.
 */
export const BRAND_NAME: string | null = envOrNull(
  process.env.NEXT_PUBLIC_BRAND_NAME,
);

/** What `<title>` falls back to when no instance name is configured. */
export const BRAND_TITLE = BRAND_NAME ?? "wacrm";

/**
 * The favicon square. `src/app/icon.tsx` renders this at build time,
 * so it cannot read a CSS variable — it needs a literal color.
 * Upstream's Hostinger violet is the default.
 */
export const BRAND_MARK_COLOR =
  envOrNull(process.env.NEXT_PUBLIC_BRAND_MARK_COLOR) ?? "#7c3aed";

/**
 * The accent this instance boots with. Users can still pick another
 * from Settings — this only decides what an account sees before it
 * has chosen, which is the difference between "our CRM" and "someone
 * else's template" on first login.
 *
 * An unknown id falls back to the catalog default rather than putting
 * an undefined `data-theme` on <html> and losing every accent token.
 */
const configuredTheme = envOrNull(process.env.NEXT_PUBLIC_BRAND_THEME);
export const BRAND_THEME: ThemeId = isThemeId(configuredTheme)
  ? configuredTheme
  : DEFAULT_THEME;
