import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Vendored minified opus-recorder encoder worker (served statically).
    "public/opus/**",
    // Supabase CLI scratch. `supabase start` writes a bundled copy of
    // the edge runtime here; it is gitignored, it is not ours, and its
    // 182 minified `prefer-const` errors otherwise make `npm run lint`
    // red on any machine that has ever booted the local stack.
    "supabase/.temp/**",
  ]),
]);

export default eslintConfig;
