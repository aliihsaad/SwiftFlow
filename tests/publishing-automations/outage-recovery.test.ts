import { describe, expect, it } from 'vitest'
import {
  groupRowsByAutomation,
  OutageRecoveryInputError,
  outageBannerText,
  parseOutageRecoveryAction,
  summarizeOutageRecovery,
  type OutageRecoveryDecision,
  type OutageRecoveryRow,
} from '@/lib/outage-recovery'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

let counter = 0
const row = (decision: OutageRecoveryDecision, overrides: Partial<OutageRecoveryRow> = {}): OutageRecoveryRow => ({
  run_id: `run-${++counter}`,
  automation_id: 'auto-1',
  automation_name: 'Guide',
  trigger_type: 'comment',
  username: 'sam',
  subject_id: 'post-1',
  comment_id: 'c-1',
  failed_at: '2026-12-18T10:00:00Z',
  decision,
  acknowledged: false,
  ...overrides,
})

describe('outage recovery summary', () => {
  it('summarizeOutageRecovery sorts rows into resend, manual and cannot-resend and drops older comments', () => {
    const summary = summarizeOutageRecovery([
      row('replay'),
      row('manual_partial'),
      row('manual_other_action'),
      row('manual_follower_gate'),
      row('too_late'),
      row('already_delivered'),
      row('comment_unavailable'),
      row('automation_paused'),
      row('older_comment'),
    ])
    expect(summary.resend).toHaveLength(1)
    expect(summary.manual).toHaveLength(3)
    expect(summary.cannotResend.map((r) => r.decision)).toEqual([
      'too_late', 'already_delivered', 'comment_unavailable', 'automation_paused',
    ])
    const all = [...summary.resend, ...summary.manual, ...summary.cannotResend]
    expect(all.some((r) => r.decision === 'older_comment')).toBe(false)
  })

  it('shows the banner for undecided manual rows only until they are acknowledged', () => {
    expect(summarizeOutageRecovery([row('manual_partial', { acknowledged: false })]))
      .toMatchObject({ showBanner: true, showManualNotice: false })
    expect(summarizeOutageRecovery([row('manual_partial', { acknowledged: true })]))
      .toMatchObject({ showBanner: false, showManualNotice: true })
    expect(summarizeOutageRecovery([])).toMatchObject({ showBanner: false, showManualNotice: false })
  })

  it('outageBannerText uses the spec copy', () => {
    const replays = [row('replay'), row('replay'), row('replay')]
    const manual = [row('manual_partial'), row('manual_follower_gate')]
    expect(outageBannerText(summarizeOutageRecovery(replays)))
      .toBe('While Instagram was disconnected, 3 people missed their DM.')
    expect(outageBannerText(summarizeOutageRecovery(manual)))
      .toBe('2 people need a manual message.')
    expect(outageBannerText(summarizeOutageRecovery([...replays, ...manual])))
      .toBe('While Instagram was disconnected, 3 people missed their DM. 2 more need a manual message.')
  })

  it('groupRowsByAutomation keeps first-seen order and names untitled automations', () => {
    const groups = groupRowsByAutomation([
      row('replay', { automation_id: 'b', automation_name: 'Beta' }),
      row('replay', { automation_id: 'a', automation_name: null }),
      row('replay', { automation_id: 'b', automation_name: 'Beta' }),
    ])
    expect(groups.map((g) => [g.automationId, g.automationName, g.rows.length])).toEqual([
      ['b', 'Beta', 2],
      ['a', 'Untitled automation', 1],
    ])
  })
})

describe('parseOutageRecoveryAction', () => {
  it('accepts valid bodies and rejects bad ones', () => {
    expect(parseOutageRecoveryAction({ action: 'resend', sendRunIds: [A, A], excludedRunIds: [B, B] }))
      .toEqual({ action: 'resend', sendRunIds: [A], excludedRunIds: [B] })
    expect(parseOutageRecoveryAction({ action: 'resend', sendRunIds: [A] }))
      .toEqual({ action: 'resend', sendRunIds: [A], excludedRunIds: [] })
    expect(parseOutageRecoveryAction({ action: 'dismiss', runIds: [A, A, B] }))
      .toEqual({ action: 'dismiss', runIds: [A, B] })
    expect(parseOutageRecoveryAction({ action: 'dismiss' })).toEqual({ action: 'dismiss', runIds: [] })
    expect(parseOutageRecoveryAction({ action: 'handled', runIds: [A] }))
      .toEqual({ action: 'handled', runIds: [A] })

    const tooMany = Array.from({ length: 501 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    const bad: unknown[] = [
      { action: 'resend', sendRunIds: [] },
      { action: 'resend', sendRunIds: ['not-a-uuid'] },
      { action: 'resend', sendRunIds: tooMany },
      { action: 'resend', sendRunIds: [A], excludedRunIds: [A] },
      { action: 'handled', runIds: [] },
      { action: 'delete' },
      null,
    ]
    for (const body of bad) {
      expect(() => parseOutageRecoveryAction(body)).toThrow(OutageRecoveryInputError)
    }
  })
})
