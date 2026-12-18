/**
 * Pure helpers deciding when an Instagram connection deserves a warning email.
 * No Deno APIs here: the Next.js app imports this file too.
 */

export type ConnectionWarningReason = "reconnect_required" | "expiry_unknown" | "expiring_soon"

export const CONNECTION_ALERT_DEDUPE_HOURS = 24
const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000

export function deriveConnectionWarning(
  account: { token_expires_at: string | null; metadata: Record<string, unknown> | null },
  now: Date,
): ConnectionWarningReason | null {
  const metadata = account.metadata && typeof account.metadata === "object" ? account.metadata : {}

  if (
    metadata.reconnect_required === true ||
    metadata.token_refresh_last_status === "reconnect_required" ||
    metadata.token_health === "invalid"
  ) {
    return "reconnect_required"
  }

  const expiresAtMs = account.token_expires_at ? Date.parse(account.token_expires_at) : Number.NaN
  if (!Number.isFinite(expiresAtMs)) return "expiry_unknown"

  if (expiresAtMs - now.getTime() < EXPIRING_SOON_MS) return "expiring_soon"

  return null
}

export function shouldSendConnectionAlert(
  metadata: Record<string, unknown> | null,
  now: Date,
): boolean {
  const raw = metadata && typeof metadata === "object" ? metadata.token_alert_last_sent_at : null
  if (typeof raw !== "string") return true
  const lastMs = Date.parse(raw)
  if (!Number.isFinite(lastMs)) return true
  return now.getTime() - lastMs >= CONNECTION_ALERT_DEDUPE_HOURS * 60 * 60 * 1000
}

export type CollectedConnectionWarning = {
  accountName: string | null
  reason: ConnectionWarningReason
  expiresAt: string | null
}

/** One warning per unhealthy account, in input order. Healthy accounts are skipped. */
export function collectConnectionWarnings(
  accounts: Array<{
    account_name: string | null
    token_expires_at: string | null
    metadata: Record<string, unknown> | null
  }>,
  now: Date,
): CollectedConnectionWarning[] {
  const warnings: CollectedConnectionWarning[] = []
  for (const account of accounts) {
    const reason = deriveConnectionWarning(account, now)
    if (!reason) continue
    warnings.push({
      accountName: account.account_name,
      reason,
      expiresAt: account.token_expires_at,
    })
  }
  return warnings
}
