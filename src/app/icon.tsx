import { ImageResponse } from "next/og";
import { BRAND_MARK_COLOR } from "@/lib/brand";

// Replaces the default Next.js favicon with the brand mark — a rounded
// square in the instance's brand colour + a white chat-square glyph,
// matching the sidebar logo in `src/components/layout/sidebar.tsx`.
// Next.js renders this at build time and auto-injects <link rel="icon">
// into <head>, which is exactly why the colour comes from a compiled-in
// NEXT_PUBLIC_ value and not from the `--primary` CSS variable: there is
// no document here to read a variable from.
//
// This route takes precedence over src/app/favicon.ico, which is the
// Next.js default and can stay on disk harmlessly (or be removed).

export const runtime = "edge";
export const size = { width: 32, height: 32 };
export const contentType = "image/png";

export default function Icon() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: BRAND_MARK_COLOR,
          borderRadius: 6,
        }}
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#ffffff"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </div>
    ),
    { ...size },
  );
}
