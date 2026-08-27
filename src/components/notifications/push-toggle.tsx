"use client";

import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, Loader2, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { pushSupport, urlBase64ToUint8Array } from "@/lib/push/client-keys";

// Turns this browser into a device that gets notified when a customer
// messages, without the app being open.
//
// Why it lives behind a button and not an automatic prompt: browsers
// require a user gesture for Notification.requestPermission(), and a
// permission asked for unprompted is the one people deny forever.

type State =
  | { kind: "checking" }
  | { kind: "unsupported"; reason: string }
  | { kind: "unconfigured" }
  | { kind: "denied" }
  | { kind: "off"; publicKey: string }
  | { kind: "on"; publicKey: string }
  | { kind: "working" };

export function PushToggle() {
  const [state, setState] = useState<State>({ kind: "checking" });

  const refresh = useCallback(async () => {
    const support = pushSupport(navigator, window);
    if (!support.supported) {
      const reason =
        support.reason === "ios-needs-install"
          ? "On iPhone, add this site to your Home Screen first (Share → Add to Home Screen), then open it from there."
          : "This browser doesn't support push notifications.";
      setState({ kind: "unsupported", reason });
      return;
    }

    const res = await fetch("/api/push/subscribe");
    if (!res.ok) return setState({ kind: "unconfigured" });
    const { configured, publicKey } = await res.json();
    if (!configured || !publicKey) return setState({ kind: "unconfigured" });

    if (Notification.permission === "denied") return setState({ kind: "denied" });

    // The browser is the source of truth for whether this device is
    // subscribed — our table can hold a row for a subscription the
    // browser has since dropped.
    const reg = await navigator.serviceWorker.getRegistration();
    const existing = await reg?.pushManager.getSubscription();
    setState({ kind: existing ? "on" : "off", publicKey });
  }, []);

  useEffect(() => {
    refresh().catch(() => setState({ kind: "unconfigured" }));
  }, [refresh]);

  async function enable(publicKey: string) {
    setState({ kind: "working" });
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setState({ kind: permission === "denied" ? "denied" : "off", publicKey });
        return;
      }

      const reg = await navigator.serviceWorker.register("/sw.js");
      // register() resolves before the worker is usable for push.
      await navigator.serviceWorker.ready;

      const sub = await reg.pushManager.subscribe({
        // Required by every browser: a push that cannot be shown to the
        // user is not allowed.
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });

      const res = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sub.toJSON()),
      });
      if (!res.ok) throw new Error((await res.json()).error ?? "save failed");

      setState({ kind: "on", publicKey });
      toast.success("Notifications on for this device");
    } catch (err) {
      console.error("[push] enable failed", err);
      toast.error(err instanceof Error ? err.message : "Could not enable notifications");
      setState({ kind: "off", publicKey });
    }
  }

  async function disable(publicKey: string) {
    setState({ kind: "working" });
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        // Tell the server BEFORE unsubscribing: once the browser drops
        // it we no longer know the endpoint to delete, and the row
        // lingers until a send fails and prunes it.
        await fetch("/api/push/subscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        await sub.unsubscribe();
      }
      setState({ kind: "off", publicKey });
      toast.success("Notifications off for this device");
    } catch {
      toast.error("Could not turn notifications off");
      setState({ kind: "on", publicKey });
    }
  }

  const shell = (children: React.ReactNode) => (
    <div className="mb-6 rounded-xl border border-border bg-card p-4">
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
          <Smartphone className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );

  if (state.kind === "checking") return null;

  if (state.kind === "unconfigured") return null;

  if (state.kind === "unsupported") {
    return shell(
      <>
        <p className="text-sm font-medium text-foreground">Push notifications</p>
        <p className="mt-1 text-sm text-muted-foreground">{state.reason}</p>
      </>,
    );
  }

  if (state.kind === "denied") {
    return shell(
      <>
        <p className="text-sm font-medium text-foreground">Push notifications</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Blocked for this site. Re-allow notifications in your browser&apos;s site
          settings, then reload.
        </p>
      </>,
    );
  }

  const busy = state.kind === "working";
  const on = state.kind === "on";

  return shell(
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">
          Push notifications {on ? "are on" : "are off"} for this device
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          Get alerted when a customer messages, even when this isn&apos;t open.
        </p>
      </div>
      <Button
        variant={on ? "outline" : "default"}
        disabled={busy}
        onClick={() =>
          busy
            ? undefined
            : on
              ? disable((state as { publicKey: string }).publicKey)
              : enable((state as { publicKey: string }).publicKey)
        }
      >
        {busy ? (
          <Loader2 className="size-4 animate-spin" />
        ) : on ? (
          <BellOff className="size-4" />
        ) : (
          <Bell className="size-4" />
        )}
        {busy ? "Working…" : on ? "Turn off" : "Turn on"}
      </Button>
    </div>,
  );
}
