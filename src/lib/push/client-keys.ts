/**
 * VAPID public key → the Uint8Array `pushManager.subscribe()` wants.
 *
 * Pure and separate from the component so the fiddly part is testable:
 * the key is base64url (`-`/`_`, no padding) and the Push API insists
 * on raw bytes. Getting this wrong fails at subscribe() time with an
 * opaque DOMException, which is a miserable thing to debug in a
 * component.
 */
export function urlBase64ToUint8Array(
  base64UrlString: string,
): Uint8Array<ArrayBuffer> {
  const trimmed = base64UrlString.trim();
  if (!trimmed) throw new Error("empty VAPID key");

  // base64url → base64, then restore the padding atob() requires.
  const padding = "=".repeat((4 - (trimmed.length % 4)) % 4);
  const base64 = (trimmed + padding).replace(/-/g, "+").replace(/_/g, "/");

  const raw = atob(base64);
  // Backed by an explicit ArrayBuffer: `applicationServerKey` is typed
  // as ArrayBufferView<ArrayBuffer>, and a bare `new Uint8Array(n)` is
  // ArrayBufferLike, which TS refuses to narrow.
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/**
 * iOS only exposes Web Push to a site installed to the Home Screen —
 * in a normal Safari tab `Notification` may not exist at all, and even
 * where it does the permission prompt never appears. Detecting this
 * lets the UI say "add to Home Screen first" instead of showing a
 * button that silently does nothing.
 */
export function pushSupport(nav: Navigator, win: Window): {
  supported: boolean;
  reason: "ok" | "no-service-worker" | "no-push" | "ios-needs-install";
} {
  const hasSW = "serviceWorker" in nav;
  const hasPush = "PushManager" in win;
  if (!hasSW) return { supported: false, reason: "no-service-worker" };
  if (!hasPush) {
    // Distinguish "this browser can't" from "this iPhone needs the
    // Home Screen install first" — different instructions entirely.
    const isIOS = /iPad|iPhone|iPod/.test(nav.userAgent);
    const standalone =
      (nav as Navigator & { standalone?: boolean }).standalone === true ||
      win.matchMedia?.("(display-mode: standalone)")?.matches === true;
    if (isIOS && !standalone) return { supported: false, reason: "ios-needs-install" };
    return { supported: false, reason: "no-push" };
  }
  return { supported: true, reason: "ok" };
}
