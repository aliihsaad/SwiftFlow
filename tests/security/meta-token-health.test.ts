import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
    buildTokenHealthMetadataPatch,
    isTokenCheckDue,
    resolveInstagramTokenCheck,
} from "../../supabase/functions/_shared/token-health.ts"

const now = new Date("2026-07-03T12:00:00Z")

function daysFromNow(days: number): string {
    return new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString()
}

const profileOk = { kind: "response" as const, httpStatus: 200, body: { id: "17841400000000000" } }

function graphError(httpStatus: number, code: number, message = "error", type = "OAuthException") {
    return { kind: "response" as const, httpStatus, body: { error: { message, type, code } } }
}

describe("resolveInstagramTokenCheck", () => {
    it("reports a working token as valid when its stored expiry is far away", () => {
        expect(resolveInstagramTokenCheck(profileOk, daysFromNow(40), now))
            .toEqual({ action: "update", status: "valid" })
    })

    it("reports a working token as expiring_soon within 7 days of its stored expiry", () => {
        expect(resolveInstagramTokenCheck(profileOk, daysFromNow(3), now))
            .toEqual({ action: "update", status: "expiring_soon" })
    })

    it("never reports a working token as invalid just because its expiry is unknown", () => {
        expect(resolveInstagramTokenCheck(profileOk, null, now))
            .toEqual({ action: "update", status: "valid" })
    })

    it("marks the token invalid only on a definitive token rejection", () => {
        const expired = graphError(400, 190, "Error validating access token: Session has expired")
        expect(resolveInstagramTokenCheck(expired, daysFromNow(40), now))
            .toEqual({ action: "update", status: "invalid" })
        expect(resolveInstagramTokenCheck(graphError(400, 102, "Session key invalid"), daysFromNow(40), now))
            .toEqual({ action: "update", status: "invalid" })
        expect(resolveInstagramTokenCheck({ kind: "response", httpStatus: 401, body: null }, daysFromNow(40), now))
            .toEqual({ action: "update", status: "invalid" })
    })

    it("leaves the account untouched when a 400 does not identify the token as bad", () => {
        // Regression: graph.instagram.com/debug_token answered HTTP 400 with an
        // error and no `data`, and the sweep recorded a working token as invalid
        // with no expiry, which stopped automatic renewal.
        const unsupported = graphError(400, 100, "Unsupported get request.", "GraphMethodException")
        expect(resolveInstagramTokenCheck(unsupported, daysFromNow(40), now))
            .toEqual({ action: "skip", reason: "unrecognized_error" })
        expect(resolveInstagramTokenCheck({ kind: "response", httpStatus: 400, body: null }, daysFromNow(40), now))
            .toEqual({ action: "skip", reason: "unrecognized_error" })
    })

    it("leaves the account untouched on rate limits, provider errors and network failures", () => {
        expect(resolveInstagramTokenCheck({ kind: "response", httpStatus: 429, body: null }, null, now))
            .toEqual({ action: "skip", reason: "rate_limited" })
        expect(resolveInstagramTokenCheck(graphError(400, 4, "Application request limit reached"), null, now))
            .toEqual({ action: "skip", reason: "rate_limited" })
        expect(resolveInstagramTokenCheck({ kind: "response", httpStatus: 503, body: null }, null, now))
            .toEqual({ action: "skip", reason: "provider_error" })
        expect(resolveInstagramTokenCheck({ kind: "network_error" }, null, now))
            .toEqual({ action: "skip", reason: "network_error" })
    })

    it("leaves the account untouched when a 2xx response is not a profile", () => {
        expect(resolveInstagramTokenCheck({ kind: "response", httpStatus: 200, body: {} }, daysFromNow(40), now))
            .toEqual({ action: "skip", reason: "unexpected_response" })
        expect(resolveInstagramTokenCheck({ kind: "response", httpStatus: 200, body: null }, daysFromNow(40), now))
            .toEqual({ action: "skip", reason: "unexpected_response" })
    })
})

describe("buildTokenHealthMetadataPatch", () => {
    it("records health and check time while keeping every other metadata key", () => {
        const patch = buildTokenHealthMetadataPatch(
            { ig_username: "alidevlab", token_refreshed_at: "2026-06-01T00:00:00.000Z", token_health: "invalid" },
            "valid",
            now,
        )
        expect(patch).toEqual({
            ig_username: "alidevlab",
            token_refreshed_at: "2026-06-01T00:00:00.000Z",
            token_health: "valid",
            token_checked_at: now.toISOString(),
        })
    })

    it("tolerates missing metadata", () => {
        expect(buildTokenHealthMetadataPatch(null, "invalid", now))
            .toEqual({ token_health: "invalid", token_checked_at: now.toISOString() })
    })
})

describe("isTokenCheckDue", () => {
    it("is due when never checked or past the interval", () => {
        expect(isTokenCheckDue(null, now)).toBe(true)
        expect(isTokenCheckDue("garbage", now)).toBe(true)
        expect(isTokenCheckDue("2026-07-02T10:00:00Z", now)).toBe(true)
    })

    it("is not due within the interval", () => {
        expect(isTokenCheckDue("2026-07-03T02:00:00Z", now)).toBe(false)
    })

    it("is due when the last check is stamped in the future, so a parked account is rechecked", () => {
        // The interim production guard parks an account by setting
        // token_checked_at to 2027-02-01; the fixed sweep must not honour it.
        expect(isTokenCheckDue("2027-02-01T00:00:00.000Z", now)).toBe(true)
        expect(isTokenCheckDue("2026-07-03T12:10:00Z", now)).toBe(true)
    })

    it("tolerates a few minutes of clock skew between writers", () => {
        expect(isTokenCheckDue("2026-07-03T12:03:00Z", now)).toBe(false)
    })
})

describe("token-health-sweep source safety", () => {
    const source = readFileSync(resolve(process.cwd(), "supabase/functions/token-health-sweep/index.ts"), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")

    it("does not inspect Instagram Login tokens with debug_token", () => {
        expect(source).not.toContain("debug_token")
    })

    it("never writes token_expires_at, so a known expiry cannot be overwritten with NULL", () => {
        const writes = source.split('.from("social_accounts")').slice(1)
        expect(writes.length).toBeGreaterThan(0)
        for (const write of writes) {
            const statement = write.slice(0, write.indexOf("\n\n"))
            if (!statement.includes(".update(")) continue
            expect(statement).not.toContain("token_expires_at")
        }
        expect(source).not.toMatch(/token_expires_at\s*:/)
    })

    it("sends the user token in a header, never in the URL, and uses no app secret", () => {
        expect(source).toContain("Authorization: `Bearer ${")
        expect(source).not.toMatch(/access_token=\$\{/)
        expect(source).not.toContain("INSTAGRAM_APP_SECRET")
    })

    it("only writes after a conclusive check", () => {
        expect(source).toContain('check.action === "skip"')
    })
})
