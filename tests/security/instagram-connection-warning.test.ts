import { describe, expect, it } from "vitest"
import {
  CONNECTION_ALERT_DEDUPE_HOURS,
  collectConnectionWarnings,
  deriveConnectionWarning,
  shouldSendConnectionAlert,
} from "@/supabase/functions/_shared/instagram-connection-warning"
import { clearTokenRefreshLifecycle } from "@/lib/meta-account"

const now = new Date("2026-12-18T12:00:00.000Z")
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const farFuture = new Date(now.getTime() + 40 * DAY).toISOString()

describe("instagram connection warning", () => {
  it("collectConnectionWarnings returns one warning per unhealthy account and skips healthy ones", () => {
    const result = collectConnectionWarnings(
      [
        { account_name: "healthy", token_expires_at: farFuture, metadata: { token_health: "valid" } },
        { account_name: "unknown", token_expires_at: null, metadata: null },
        { account_name: "dead", token_expires_at: farFuture, metadata: { reconnect_required: true } },
      ],
      now,
    )
    expect(result.map((w) => w.reason)).toEqual(["expiry_unknown", "reconnect_required"])
    expect(result).toEqual([
      { accountName: "unknown", reason: "expiry_unknown", expiresAt: null },
      { accountName: "dead", reason: "reconnect_required", expiresAt: farFuture },
    ])
  })

  it("warns reconnect_required on the worker verdict or an invalid token", () => {
    for (const metadata of [
      { reconnect_required: true },
      { token_refresh_last_status: "reconnect_required" },
      { token_health: "invalid" },
    ]) {
      expect(deriveConnectionWarning({ token_expires_at: farFuture, metadata }, now)).toBe("reconnect_required")
    }
  })

  it("warns expiry_unknown when the expiry is missing", () => {
    expect(
      deriveConnectionWarning({ token_expires_at: null, metadata: { token_health: "valid" } }, now),
    ).toBe("expiry_unknown")
    expect(
      deriveConnectionWarning({ token_expires_at: "not-a-date", metadata: { token_health: "valid" } }, now),
    ).toBe("expiry_unknown")
  })

  it("warns expiring_soon under 7 days and not at 7 days or more", () => {
    const soon = new Date(now.getTime() + 6 * DAY + 23 * HOUR).toISOString()
    const later = new Date(now.getTime() + 7 * DAY + HOUR).toISOString()
    expect(deriveConnectionWarning({ token_expires_at: soon, metadata: {} }, now)).toBe("expiring_soon")
    expect(deriveConnectionWarning({ token_expires_at: later, metadata: {} }, now)).toBeNull()
  })

  it("sends at most one email per account per day", () => {
    expect(CONNECTION_ALERT_DEDUPE_HOURS).toBe(24)
    const stamp = (h: number) => ({ token_alert_last_sent_at: new Date(now.getTime() - h * HOUR).toISOString() })
    expect(shouldSendConnectionAlert(stamp(23), now)).toBe(false)
    expect(shouldSendConnectionAlert(stamp(25), now)).toBe(true)
    expect(shouldSendConnectionAlert({}, now)).toBe(true)
    expect(shouldSendConnectionAlert(null, now)).toBe(true)
    expect(shouldSendConnectionAlert({ token_alert_last_sent_at: "garbage" }, now)).toBe(true)
  })

  it("reconnect clears the alert stamp", () => {
    expect(
      clearTokenRefreshLifecycle({
        token_alert_last_sent_at: "x",
        token_alert_reason: "expiry_unknown",
        token_health: "valid",
      }),
    ).toEqual({ token_health: "valid" })
  })
})
