/**
 * Instagram token health evaluation. Pure TypeScript (no Deno/Node APIs) so the
 * token-health-sweep function and the Vitest suite share the same logic.
 *
 * Instagram Login tokens are not inspected with debug_token: Meta documents
 * debug_token on graph.facebook.com only, and graph.instagram.com answers it
 * with an OAuthException and no `data`. Treating that error as "invalid" once
 * nulled every account's expiry and silently stopped automatic renewal.
 *
 * The sweep instead probes the token with GET graph.instagram.com/me. Expiry
 * comes from what SwiftFlow stored when the token was issued or refreshed
 * (Meta's `expires_in`); the sweep never writes it.
 */

export type TokenHealthStatus = "valid" | "expiring_soon" | "invalid"

/** Outcome of the GET /me probe, reduced to what the evaluation needs. */
export type InstagramTokenProbe =
    | { kind: "response"; httpStatus: number; body: unknown }
    | { kind: "network_error" }

export type TokenCheckSkipReason =
    | "rate_limited"
    | "provider_error"
    | "network_error"
    | "unrecognized_error"
    | "unexpected_response"

/**
 * `update`: the probe was conclusive and the account's health can be recorded.
 * `skip`: inconclusive; the account must be left exactly as it is.
 */
export type TokenHealthCheck =
    | { action: "update"; status: TokenHealthStatus }
    | { action: "skip"; reason: TokenCheckSkipReason }

const EXPIRING_SOON_DAYS = 7

// Graph error codes that mean the user access token itself is unusable:
// 190 = invalid, expired or revoked OAuth token; 102 = session invalid.
const TOKEN_REJECTED_CODES = new Set([190, 102])
// 4/17/32/613 = application, user, page and custom-level rate limits.
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613])
// 1/2 = unknown error / temporary service error.
const PROVIDER_ERROR_CODES = new Set([1, 2])

export function resolveInstagramTokenCheck(
    probe: InstagramTokenProbe,
    storedExpiresAt: string | null | undefined,
    now: Date = new Date(),
): TokenHealthCheck {
    if (probe.kind === "network_error") return { action: "skip", reason: "network_error" }

    const { httpStatus, body } = probe
    if (httpStatus >= 200 && httpStatus < 300) {
        if (!hasProfileId(body)) return { action: "skip", reason: "unexpected_response" }
        return { action: "update", status: statusForWorkingToken(storedExpiresAt, now) }
    }

    const code = graphErrorCode(body)
    if ((code !== null && TOKEN_REJECTED_CODES.has(code)) || httpStatus === 401) {
        return { action: "update", status: "invalid" }
    }
    if (httpStatus === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) {
        return { action: "skip", reason: "rate_limited" }
    }
    if (httpStatus >= 500 || (code !== null && PROVIDER_ERROR_CODES.has(code))) {
        return { action: "skip", reason: "provider_error" }
    }
    return { action: "skip", reason: "unrecognized_error" }
}

/**
 * Metadata after a conclusive check. Only health and check time change; every
 * other key (scopes, refresh lifecycle, profile) is carried over untouched.
 */
export function buildTokenHealthMetadataPatch(
    existingMetadata: Record<string, unknown> | null | undefined,
    status: TokenHealthStatus,
    now: Date = new Date(),
): Record<string, unknown> {
    return {
        ...(existingMetadata && typeof existingMetadata === "object" ? existingMetadata : {}),
        token_health: status,
        token_checked_at: now.toISOString(),
    }
}

// Every writer stamps token_checked_at with its own clock; allow that much skew.
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000

/**
 * Whether an account is due for a health check (default cadence ~daily).
 * A check time further in the future than clock skew explains is never real
 * (one was set by hand to park an account from the old sweep), so it is due.
 */
export function isTokenCheckDue(
    lastCheckedAtIso: string | null | undefined,
    now: Date = new Date(),
    minIntervalHours = 20,
): boolean {
    if (!lastCheckedAtIso) return true
    const lastChecked = new Date(lastCheckedAtIso)
    if (!Number.isFinite(lastChecked.getTime())) return true
    const elapsedMs = now.getTime() - lastChecked.getTime()
    if (elapsedMs < -MAX_CLOCK_SKEW_MS) return true
    return elapsedMs >= minIntervalHours * 60 * 60 * 1000
}

// A token that just answered /me works. Its stored expiry only decides whether
// to warn; an unknown expiry is not a reason to call a working token invalid.
function statusForWorkingToken(storedExpiresAt: string | null | undefined, now: Date): TokenHealthStatus {
    const expiresAt = storedExpiresAt ? new Date(storedExpiresAt) : null
    if (!expiresAt || !Number.isFinite(expiresAt.getTime())) return "valid"
    const expiringCutoff = now.getTime() + EXPIRING_SOON_DAYS * 24 * 60 * 60 * 1000
    return expiresAt.getTime() <= expiringCutoff ? "expiring_soon" : "valid"
}

function hasProfileId(body: unknown): boolean {
    if (!body || typeof body !== "object") return false
    const id = (body as { id?: unknown }).id
    return (typeof id === "string" && id.length > 0) || typeof id === "number"
}

function graphErrorCode(body: unknown): number | null {
    if (!body || typeof body !== "object") return null
    const error = (body as { error?: unknown }).error
    if (!error || typeof error !== "object") return null
    const code = Number((error as { code?: unknown }).code)
    return Number.isFinite(code) ? code : null
}
