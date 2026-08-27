/**
 * Fan a notification out to every browser subscribed for an account.
 *
 * Runs from the WhatsApp webhook's `after()` block, as service_role.
 * Two rules it must never break:
 *
 *   1. **It cannot throw.** It sits downstream of storing an inbound
 *      message. A push service being slow or down must never turn a
 *      delivered customer message into a 500 that makes Meta retry and
 *      duplicate the row.
 *   2. **It must prune.** A subscription dies when the user clears site
 *      data, uninstalls the PWA or the browser rotates its endpoint,
 *      and the push service then answers 404/410 forever. Left alone
 *      the table grows without bound and every message pays for
 *      failing sends — a cache with no eviction wearing a nicer name.
 */

import webpush from "web-push";
import type { SupabaseClient } from "@supabase/supabase-js";
import { pushConfigured, VAPID_PUBLIC_KEY, vapidPrivateKey, vapidSubject } from "./vapid";
import type { PushPayload } from "./payload";

export interface StoredSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** 404/410 mean the endpoint is permanently gone — anything else may be transient. */
export function isGone(statusCode: number | undefined): boolean {
  return statusCode === 404 || statusCode === 410;
}

export async function sendPushToAccount(
  db: SupabaseClient,
  accountId: string,
  payload: PushPayload,
  options: { excludeUserId?: string } = {},
): Promise<{ sent: number; pruned: number; failed: number }> {
  const result = { sent: 0, pruned: 0, failed: 0 };
  if (!pushConfigured()) return result;

  try {
    webpush.setVapidDetails(vapidSubject(), VAPID_PUBLIC_KEY, vapidPrivateKey());

    let query = db
      .from("push_subscriptions")
      .select("id, endpoint, p256dh, auth")
      .eq("account_id", accountId);
    // The person who just replied from their laptop does not need their
    // own phone to buzz. Only meaningful for outbound-triggered sends;
    // inbound customer messages notify everyone.
    if (options.excludeUserId) query = query.neq("user_id", options.excludeUserId);

    const { data: subs, error } = await query;
    if (error || !subs?.length) return result;

    const body = JSON.stringify(payload);
    const dead: string[] = [];

    await Promise.all(
      (subs as StoredSubscription[]).map(async (sub) => {
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            body,
            // Lock-screen alerts are worthless late. Tell the push
            // service to drop rather than queue a stale one.
            { TTL: 600, urgency: "high" },
          );
          result.sent += 1;
        } catch (err) {
          const status = (err as { statusCode?: number })?.statusCode;
          if (isGone(status)) {
            dead.push(sub.id);
            result.pruned += 1;
          } else {
            result.failed += 1;
            console.error(`[push] send failed (${status ?? "no status"}) for ${sub.id}`);
          }
        }
      }),
    );

    if (dead.length) {
      await db.from("push_subscriptions").delete().in("id", dead);
    }
    if (result.sent) {
      await db
        .from("push_subscriptions")
        .update({ last_used_at: new Date().toISOString() })
        .eq("account_id", accountId)
        .not("id", "in", `(${dead.length ? dead.join(",") : "'00000000-0000-0000-0000-000000000000'"})`);
    }
  } catch (err) {
    // Never propagate: see rule 1 above.
    console.error("[push] fan-out failed:", err);
  }

  return result;
}
