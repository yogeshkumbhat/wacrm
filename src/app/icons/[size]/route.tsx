import { ImageResponse } from 'next/og'
import { BRAND_MARK_COLOR } from '@/lib/brand'

// PNG app icons for the web manifest, rendered from the instance's
// brand colour so a rebranded instance does not ship the other one's
// mark. `app/icon.tsx` covers the browser tab; the manifest needs real
// sized PNGs at stable URLs, which is what this provides.
//
// `?maskable=1` adds the safe-zone padding Android needs: a maskable
// icon is cropped to a circle/squircle, and a glyph drawn edge to edge
// loses its corners.

// Deliberately NOT force-static: the maskable variant is selected by a
// query parameter, and a statically rendered route has no request to
// read it from — it would quietly serve the unpadded icon to Android.
// These are fetched once at install and then cached by the browser.
const ALLOWED = [96, 192, 512]

export async function GET(
  request: Request,
  { params }: { params: Promise<{ size: string }> }
) {
  const { size } = await params
  const n = ALLOWED.includes(Number(size)) ? Number(size) : 192
  const maskable = new URL(request.url).searchParams.get('maskable') === '1'

  // 80% glyph normally; 60% inside a maskable safe zone.
  const glyph = Math.round(n * (maskable ? 0.5 : 0.62))
  const radius = maskable ? 0 : Math.round(n * 0.22)

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: BRAND_MARK_COLOR,
          borderRadius: radius,
        }}
      >
        <svg
          width={glyph}
          height={glyph}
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
    { width: n, height: n }
  )
}
