import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/utils/supabase/server'
import { createAdminClient } from '@/utils/supabase/admin'
import { getExplicitActiveWorkspace } from '@/lib/workspace-utils'
import { getWorkspacePermissionErrorStatus, requireWorkspacePermission } from '@/lib/workspace-permissions'
import { enforceRateLimit, RateLimitExceededError } from '@/lib/security/rate-limit'
import { redactSensitiveLogValue } from '@/lib/security/redaction'
import { assertJsonBodySize } from '@/lib/security/phase1-validation'
import {
  OutageRecoveryInputError,
  parseOutageRecoveryAction,
  summarizeOutageRecovery,
  type OutageRecoveryRow,
} from '@/lib/outage-recovery'

const MAX_BODY_BYTES = 64 * 1024
const GENERIC_ERROR = 'Could not complete the request. Please try again.'

function errorResponse(error: unknown, label: string) {
  if (error instanceof RateLimitExceededError) {
    return NextResponse.json(
      { error: error.message, errorCode: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': String(error.retryAfterSeconds) } },
    )
  }
  const permissionStatus = getWorkspacePermissionErrorStatus(error)
  if (permissionStatus) {
    return NextResponse.json({ error: 'Forbidden' }, { status: permissionStatus })
  }
  if (error instanceof OutageRecoveryInputError) {
    return NextResponse.json({ error: error.message }, { status: 400 })
  }
  if (error instanceof Error && /Request payload too large|Invalid content length/i.test(error.message)) {
    return NextResponse.json({ error: 'Request body too large' }, { status: 400 })
  }
  console.error(label, redactSensitiveLogValue(error))
  return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 })
}

// GET - preview the people who missed a DM during an Instagram outage
export async function GET() {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const workspace = await getExplicitActiveWorkspace()
    if (!workspace) return NextResponse.json({ error: 'No active workspace found' }, { status: 404 })
    await requireWorkspacePermission(supabase, user.id, workspace.id, 'workspace:read')

    const { data, error } = await createAdminClient().rpc('preview_outage_recovery', { p_workspace_id: workspace.id })
    if (error) throw error

    return NextResponse.json({ success: true, summary: summarizeOutageRecovery((data ?? []) as OutageRecoveryRow[]) })
  } catch (error: unknown) {
    return errorResponse(error, 'Outage recovery preview error:')
  }
}

// POST - resend, dismiss, or mark outage recovery rows as handled
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const workspace = await getExplicitActiveWorkspace()
    if (!workspace) return NextResponse.json({ error: 'No active workspace found' }, { status: 404 })
    await requireWorkspacePermission(supabase, user.id, workspace.id, 'automation:write')

    await enforceRateLimit(
      { scope: 'automations:recovery:user', subject: `${user.id}:${workspace.id}`, limit: 10, windowSeconds: 60 },
      'Too many recovery requests. Please wait a moment and try again.',
    )

    assertJsonBodySize(request, MAX_BODY_BYTES)
    let body: unknown
    try {
      body = await request.json()
    } catch {
      throw new OutageRecoveryInputError('Invalid JSON body')
    }
    const action = parseOutageRecoveryAction(body)
    const admin = createAdminClient()

    if (action.action === 'resend') {
      const { data, error } = await admin.rpc('queue_outage_recovery', {
        p_workspace_id: workspace.id,
        p_send_run_ids: action.sendRunIds,
        p_excluded_run_ids: action.excludedRunIds,
        p_requested_by: user.id,
      })
      if (error) throw error
      const results = ((data ?? []) as Array<{ run_id: string; outcome: string; replay_run_id: string | null }>)
        .map((r) => ({ run_id: r.run_id, outcome: r.outcome, replay_run_id: r.replay_run_id ?? null }))
      return NextResponse.json({
        success: true,
        queued: results.filter((r) => r.outcome === 'queued').length,
        results,
      })
    }

    const { data, error } = await admin.rpc(
      action.action === 'dismiss' ? 'dismiss_outage_recovery' : 'mark_outage_recovery_handled',
      { p_workspace_id: workspace.id, p_run_ids: action.runIds, p_decided_by: user.id },
    )
    if (error) throw error
    return NextResponse.json({ success: true, recorded: typeof data === 'number' ? data : 0 })
  } catch (error: unknown) {
    return errorResponse(error, 'Outage recovery action error:')
  }
}
