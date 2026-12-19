/**
 * Settings UI messaging for the automatic Instagram token-renewal lifecycle.
 *
 * Pure logic so the state machine can be tested without React. It consumes only
 * the non-secret fields exposed by `sanitizeMetaAccountMetadataForClient`.
 */

import { deriveConnectionWarning } from "@/supabase/functions/_shared/instagram-connection-warning"

export type InstagramTokenHealth = "valid" | "expiring_soon" | "invalid" | null

export type InstagramRenewalStatus =
  | "succeeded"
  | "retry_scheduled"
  | "deferred_too_new"
  | "reconnect_required"

/** Shape returned by GET /api/brand/social-status, after sanitization. */
export type ConnectedSocialAccount = {
  platform: string
  account_name: string | null
  account_id: string | null
  token_expires_at: string | null
  metadata: {
    token_health?: InstagramTokenHealth
    token_issued_at?: string
    token_refreshed_at?: string
    token_refresh_last_status?: InstagramRenewalStatus
    token_refresh_next_at?: string
    reconnect_required?: boolean
  }
}

export type RenewalNotice = {
  tone: "error" | "warning" | "success"
  title: string
  message: string
}

export function formatRenewalTimestamp(value: string | null | undefined): string | null {
  if (!value) return null
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toLocaleString()
}

/**
 * Collapses token health and renewal lifecycle into at most one notice.
 *
 * Precedence is deliberate and exhaustive — reconnect required > expiring soon
 * > expiry unknown > retry scheduled > healthy — so the healthy banner can
 * never render alongside a retry or reconnect warning. Expiry comes from
 * `deriveConnectionWarning`, the same derivation as the dashboard banner, so
 * the two agree as soon as the expiry changes rather than after the next
 * token health sweep.
 */
export function deriveRenewalNotice(
  connected: boolean,
  account: ConnectedSocialAccount | undefined,
  fallbackTokenHealth: InstagramTokenHealth = null,
  now: Date = new Date(),
): RenewalNotice | null {
  if (!connected) return null

  const metadata = account?.metadata ?? {}
  const health = metadata.token_health ?? fallbackTokenHealth ?? null
  const warning = account
    ? deriveConnectionWarning({ token_expires_at: account.token_expires_at, metadata: account.metadata }, now)
    : null

  if (
    metadata.reconnect_required === true ||
    health === "invalid" ||
    metadata.token_refresh_last_status === "reconnect_required"
  ) {
    return {
      tone: "error",
      title: "Connection expired — reconnect required",
      message:
        "Instagram rejected the saved access token, so automatic renewal has stopped. Syncing and automations will fail until you reconnect Instagram.",
    }
  }

  // Renewal starts 14 days out, so under 7 days left means it has not worked.
  if (warning === "expiring_soon" || (!account && health === "expiring_soon")) {
    const expiresAtMs = account?.token_expires_at ? Date.parse(account.token_expires_at) : Number.NaN
    const expiresAt = formatRenewalTimestamp(account?.token_expires_at)
    let message =
      "The saved Instagram access token expires within 7 days, and automatic renewal hasn't renewed it. Reconnect Instagram before then so your automations keep replying."
    if (expiresAt && expiresAtMs <= now.getTime()) {
      message = `The saved Instagram access token expired on ${expiresAt}. Reconnect Instagram so your automations can reply again.`
    } else if (expiresAt) {
      message = `The saved Instagram access token expires on ${expiresAt}, and automatic renewal hasn't renewed it. Reconnect Instagram before then so your automations keep replying.`
    }
    return {
      tone: "warning",
      title: "Connection expiring soon — reconnect Instagram",
      message,
    }
  }

  if (warning === "expiry_unknown") {
    return {
      tone: "warning",
      title: "Connection expiry unknown — reconnect Instagram",
      message:
        "SwiftFlow can't tell when the saved Instagram access token runs out, so it could stop working without warning. Reconnect Instagram to be safe.",
    }
  }

  // Only reached when the expiry is known and at least 7 days away.
  if (metadata.token_refresh_last_status === "retry_scheduled") {
    const nextRetryAt = formatRenewalTimestamp(metadata.token_refresh_next_at)
    return {
      tone: "warning",
      title: "Automatic renewal will retry",
      message: nextRetryAt
        ? `The last renewal attempt did not go through. The next automatic attempt is scheduled for ${nextRetryAt}. No action is needed unless this keeps repeating.`
        : "The last renewal attempt did not go through. Automatic renewal keeps retrying with backoff. No action is needed unless this keeps repeating.",
    }
  }

  if (health === "valid") {
    const expiresAt = formatRenewalTimestamp(account?.token_expires_at)
    return {
      tone: "success",
      title: "Token renewal is managed automatically",
      message: expiresAt
        ? `SwiftFlow renews the Instagram token in the background. The current token is valid until ${expiresAt}.`
        : "SwiftFlow renews the Instagram token in the background before it expires.",
    }
  }

  return null
}
