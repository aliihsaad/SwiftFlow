export type OutageRecoveryDecision =
  | 'replay'
  | 'manual_partial'
  | 'manual_other_action'
  | 'manual_follower_gate'
  | 'too_late'
  | 'already_delivered'
  | 'comment_unavailable'
  | 'older_comment'
  | 'automation_paused'

export type OutageRecoveryRow = {
  run_id: string
  automation_id: string
  automation_name: string | null
  trigger_type: string
  username: string | null
  subject_id: string | null
  comment_id: string | null
  failed_at: string
  decision: OutageRecoveryDecision
  acknowledged: boolean
}

export type OutageRecoverySummary = {
  resend: OutageRecoveryRow[]
  manual: OutageRecoveryRow[]
  cannotResend: OutageRecoveryRow[]
  showBanner: boolean
  showManualNotice: boolean
}

const MANUAL_DECISIONS: OutageRecoveryDecision[] = ['manual_partial', 'manual_other_action', 'manual_follower_gate']
const CANNOT_RESEND_DECISIONS: OutageRecoveryDecision[] = [
  'too_late', 'already_delivered', 'comment_unavailable', 'automation_paused',
]

export function summarizeOutageRecovery(rows: OutageRecoveryRow[]): OutageRecoverySummary {
  const resend = rows.filter((r) => r.decision === 'replay')
  const manual = rows.filter((r) => MANUAL_DECISIONS.includes(r.decision))
  const cannotResend = rows.filter((r) => CANNOT_RESEND_DECISIONS.includes(r.decision))
  const showBanner = resend.length > 0 || manual.some((r) => !r.acknowledged)
  return { resend, manual, cannotResend, showBanner, showManualNotice: !showBanner && manual.length > 0 }
}

export function groupRowsByAutomation(
  rows: OutageRecoveryRow[],
): Array<{ automationId: string; automationName: string; rows: OutageRecoveryRow[] }> {
  const groups = new Map<string, { automationId: string; automationName: string; rows: OutageRecoveryRow[] }>()
  for (const row of rows) {
    let group = groups.get(row.automation_id)
    if (!group) {
      group = { automationId: row.automation_id, automationName: row.automation_name || 'Untitled automation', rows: [] }
      groups.set(row.automation_id, group)
    }
    group.rows.push(row)
  }
  return [...groups.values()]
}

export function outageBannerText(summary: OutageRecoverySummary): string {
  const pendingManual = summary.manual.filter((r) => !r.acknowledged).length
  if (summary.resend.length > 0) {
    const base = `While Instagram was disconnected, ${summary.resend.length} people missed their DM.`
    return pendingManual > 0 ? `${base} ${pendingManual} more need a manual message.` : base
  }
  return `${pendingManual} people need a manual message.`
}

export const OUTAGE_SKIP_REASON_LABELS: Record<Exclude<OutageRecoveryDecision, 'replay' | 'older_comment'>, string> = {
  manual_partial: 'Part of the flow already went out',
  manual_other_action: 'Needs a manual message',
  manual_follower_gate: 'Follower check needs a manual message',
  too_late: 'Too late to resend',
  already_delivered: 'They already got the DM',
  comment_unavailable: 'Comment deleted or already answered',
  automation_paused: 'Automation is paused',
}

export type OutageRecoveryAction =
  | { action: 'resend'; sendRunIds: string[]; excludedRunIds: string[] }
  | { action: 'dismiss'; runIds: string[] }
  | { action: 'handled'; runIds: string[] }

export class OutageRecoveryInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutageRecoveryInputError'
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_IDS = 500

function parseIds(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new OutageRecoveryInputError(`${field} must be an array`)
  if (value.length > MAX_IDS) throw new OutageRecoveryInputError(`${field} has too many ids`)
  for (const id of value) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw new OutageRecoveryInputError(`${field} contains an invalid id`)
  }
  return [...new Set(value as string[])]
}

export function parseOutageRecoveryAction(body: unknown): OutageRecoveryAction {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new OutageRecoveryInputError('Invalid request body')
  }
  const input = body as Record<string, unknown>
  if (input.action === 'resend') {
    const sendRunIds = parseIds(input.sendRunIds, 'sendRunIds')
    const excludedRunIds = parseIds(input.excludedRunIds, 'excludedRunIds')
    if (sendRunIds.length === 0) throw new OutageRecoveryInputError('Pick at least one person to resend to')
    const excluded = new Set(excludedRunIds)
    if (sendRunIds.some((id) => excluded.has(id))) {
      throw new OutageRecoveryInputError('A run cannot be both sent and excluded')
    }
    return { action: 'resend', sendRunIds, excludedRunIds }
  }
  if (input.action === 'dismiss') {
    return { action: 'dismiss', runIds: parseIds(input.runIds, 'runIds') }
  }
  if (input.action === 'handled') {
    const runIds = parseIds(input.runIds, 'runIds')
    if (runIds.length === 0) throw new OutageRecoveryInputError('runIds is required')
    return { action: 'handled', runIds }
  }
  throw new OutageRecoveryInputError('Unknown action')
}
