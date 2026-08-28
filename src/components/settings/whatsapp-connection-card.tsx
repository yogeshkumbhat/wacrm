"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Link2Off, Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";

// Connection state for Settings → WhatsApp.
//
// Reads GET /api/whatsapp/status, which returns booleans and public
// identifiers only — never a token. Rendered above the credentials
// form because "is this connected?" is the question an operator opens
// this page to answer, and the form below is how they change it.

interface Status {
  connected: boolean;
  cloudApiConnected: boolean;
  coexistenceActive: boolean;
  phoneNumber: string | null;
  displayName: string | null;
  wabaId: string | null;
  phoneNumberId: string | null;
  webhookConfigured: boolean;
  tokenStatus: "present" | "missing";
  blocker: string | null;
  businessAppState: "unknown" | "manually_recorded_active";
  coexistenceBlocker?: string;
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-medium text-foreground">{value}</span>
    </div>
  );
}

const NOT_SET = <span className="text-muted-foreground">Not set</span>;

export function WhatsAppConnectionCard() {
  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/whatsapp/status")
      .then((r) => (r.ok ? r.json() : null))
      .then(setStatus)
      .catch(() => setStatus(null))
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="mb-6 flex items-center gap-2 rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Checking connection…
      </div>
    );
  }
  if (!status) return null;

  const live = status.cloudApiConnected;

  return (
    <div className="mb-6 rounded-xl border border-border bg-card p-4">
      <div className="flex items-start gap-3">
        <div
          className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${
            live ? "bg-primary-soft text-primary" : "bg-muted text-muted-foreground"
          }`}
        >
          {live ? <CheckCircle2 className="size-4" /> : <Link2Off className="size-4" />}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">
            Cloud API {live ? "connected" : "disconnected"}
          </p>
          {status.blocker && (
            <p className="mt-1 text-sm text-muted-foreground">{status.blocker}</p>
          )}

          <div className="mt-3 divide-y divide-border border-t border-border">
            <Row label="Phone number" value={status.phoneNumber ?? NOT_SET} />
            <Row label="Display name" value={status.displayName ?? NOT_SET} />
            <Row
              label="Phone number ID"
              value={
                status.phoneNumberId ? (
                  <code className="text-xs">{status.phoneNumberId}</code>
                ) : (
                  NOT_SET
                )
              }
            />
            <Row
              label="WABA ID"
              value={
                status.wabaId ? <code className="text-xs">{status.wabaId}</code> : NOT_SET
              }
            />
            <Row
              label="Webhook"
              value={status.webhookConfigured ? "Verify token stored" : "Not configured"}
            />
            <Row
              label="Access token"
              value={status.tokenStatus === "present" ? "Stored" : "Missing"}
            />
            <Row
              label="WhatsApp Business app"
              value={
                status.businessAppState === "manually_recorded_active"
                  ? "Active (recorded manually)"
                  : /* Not knowable from any API we hold — never guessed. */
                    "Not known to this system"
              }
            />
            <Row
              label="Coexistence"
              value={status.coexistenceActive ? "Active" : "Not active"}
            />
          </div>

          {/* Coexistence onboarding is gated on Meta Tech Provider status.
              Deliberately inert: wiring this to the ordinary "Add phone
              number" flow would deregister the number from the WhatsApp
              Business app, which is the one outcome we must avoid. */}
          <div className="mt-4 rounded-lg border border-border bg-muted/40 p-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  Connect with Coexistence
                </p>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  Requires Meta Tech Provider approval
                </p>
              </div>
              <Button variant="outline" disabled>
                <Lock className="size-4" />
                Not available
              </Button>
            </div>
            {status.coexistenceBlocker && (
              <p className="mt-2 flex gap-2 text-xs text-muted-foreground">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                {status.coexistenceBlocker}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
