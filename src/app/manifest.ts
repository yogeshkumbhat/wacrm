import type { MetadataRoute } from 'next'
import { BRAND_MARK_COLOR, BRAND_TITLE } from '@/lib/brand'

// Web app manifest — what "Add to Home Screen" installs.
//
// Brand-aware for the same reason everything else here is: one
// checkout serves several instances, so the installed icon and name
// must come from the instance's own env rather than the source.
//
// 🔴 On iOS, Web Push only works once the site has been added to the
// Home Screen from Safari — `display: standalone` here is what makes
// that install produce an app-like window, and without the install
// iOS will not even offer the notification permission prompt.

export const dynamic = 'force-static'

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: BRAND_TITLE,
    short_name: BRAND_TITLE,
    description: 'Shared WhatsApp inbox, contacts and pipelines.',
    // The inbox, not the dashboard: someone opening this from a
    // notification wants the conversation, and someone opening it from
    // the home screen almost always wants the same.
    start_url: '/inbox',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#020617',
    theme_color: BRAND_MARK_COLOR,
    icons: [
      { src: '/icons/192', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/512', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/512?maskable=1', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }
}
