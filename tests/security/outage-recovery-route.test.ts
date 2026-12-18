import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  user: vi.fn(), workspace: vi.fn(), permission: vi.fn(), rpc: vi.fn(), rateLimit: vi.fn(),
}))
vi.mock('@/utils/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: mocks.user } }) }))
vi.mock('@/utils/supabase/admin', () => ({ createAdminClient: () => ({ rpc: mocks.rpc }) }))
vi.mock('@/lib/workspace-utils', () => ({ getExplicitActiveWorkspace: mocks.workspace }))
vi.mock('@/lib/workspace-permissions', () => ({
  requireWorkspacePermission: mocks.permission,
  getWorkspacePermissionErrorStatus: (error: Error) => error.message === 'Forbidden' ? 403 : null,
}))
vi.mock('@/lib/security/rate-limit', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/security/rate-limit')>(), enforceRateLimit: mocks.rateLimit,
}))

import { GET, POST } from '@/app/api/automations/recovery/route'
import { RateLimitExceededError } from '@/lib/security/rate-limit'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const post = (body: unknown) => new NextRequest('http://localhost/api/automations/recovery', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.user.mockResolvedValue({ data: { user: { id: 'owner' } } })
  mocks.workspace.mockResolvedValue({ id: 'workspace-a' })
  mocks.permission.mockResolvedValue('owner')
  mocks.rateLimit.mockResolvedValue(undefined)
  mocks.rpc.mockResolvedValue({ data: [], error: null })
})

describe('outage recovery route', () => {
  it('GET rejects anonymous users with 401', async () => {
    mocks.user.mockResolvedValueOnce({ data: { user: null } })
    expect((await GET()).status).toBe(401)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('GET previews only the active workspace and requires workspace:read', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: [{
      run_id: A, automation_id: 'a1', automation_name: 'Guide', trigger_type: 'comment', username: 'sam',
      subject_id: 'p', comment_id: 'c', failed_at: '2026-12-18T10:00:00Z', decision: 'replay', acknowledged: false,
    }], error: null })
    const response = await GET()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.success).toBe(true)
    expect(body.summary.resend).toHaveLength(1)
    expect(body.summary.showBanner).toBe(true)
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), 'owner', 'workspace-a', 'workspace:read')
    expect(mocks.rpc).toHaveBeenCalledWith('preview_outage_recovery', { p_workspace_id: 'workspace-a' })
  })

  it('returns 404 when there is no active workspace', async () => {
    mocks.workspace.mockResolvedValueOnce(null)
    expect((await GET()).status).toBe(404)
  })

  it('POST requires automation:write', async () => {
    mocks.permission.mockImplementationOnce(async (_s: unknown, _u: string, _w: string, perm: string) => {
      if (perm === 'automation:write') throw new Error('Forbidden')
    })
    expect((await POST(post({ action: 'dismiss', runIds: [A] }))).status).toBe(403)
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), 'owner', 'workspace-a', 'automation:write')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('POST is rate limited per user and workspace', async () => {
    await POST(post({ action: 'dismiss', runIds: [A] }))
    expect(mocks.rateLimit).toHaveBeenCalledWith(
      { scope: 'automations:recovery:user', subject: 'owner:workspace-a', limit: 10, windowSeconds: 60 },
      expect.any(String),
    )
    mocks.rateLimit.mockRejectedValueOnce(new RateLimitExceededError('Slow down', 30))
    mocks.rpc.mockClear()
    const response = await POST(post({ action: 'dismiss', runIds: [A] }))
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('POST resend passes the parsed ids and the user to queue_outage_recovery', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: [
      { run_id: A, outcome: 'queued', replay_run_id: 'r1' },
      { run_id: B, outcome: 'excluded', replay_run_id: null },
      { run_id: 'x', outcome: 'not_found', replay_run_id: null },
    ], error: null })
    const response = await POST(post({ action: 'resend', sendRunIds: [A], excludedRunIds: [B] }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      success: true, queued: 1, results: [
        { run_id: A, outcome: 'queued', replay_run_id: 'r1' },
        { run_id: B, outcome: 'excluded', replay_run_id: null },
        { run_id: 'x', outcome: 'not_found', replay_run_id: null },
      ],
    })
    expect(mocks.rpc).toHaveBeenCalledWith('queue_outage_recovery', {
      p_workspace_id: 'workspace-a', p_send_run_ids: [A], p_excluded_run_ids: [B], p_requested_by: 'owner',
    })
  })

  it('takes the workspace from the session, not the body', async () => {
    await POST(post({ action: 'resend', sendRunIds: [A], workspaceId: 'workspace-b', workspace_id: 'workspace-b' }))
    expect(mocks.rpc).toHaveBeenCalledWith('queue_outage_recovery', expect.objectContaining({ p_workspace_id: 'workspace-a' }))
  })

  it('POST dismiss and handled call their functions', async () => {
    mocks.rpc.mockResolvedValue({ data: 2, error: null })
    const dismissed = await POST(post({ action: 'dismiss', runIds: [A, B] }))
    expect(await dismissed.json()).toEqual({ success: true, recorded: 2 })
    expect(mocks.rpc).toHaveBeenCalledWith('dismiss_outage_recovery', {
      p_workspace_id: 'workspace-a', p_run_ids: [A, B], p_decided_by: 'owner',
    })
    const handled = await POST(post({ action: 'handled', runIds: [A] }))
    expect(await handled.json()).toEqual({ success: true, recorded: 2 })
    expect(mocks.rpc).toHaveBeenCalledWith('mark_outage_recovery_handled', {
      p_workspace_id: 'workspace-a', p_run_ids: [A], p_decided_by: 'owner',
    })
  })

  it('returns 400 for an invalid body and 500 without the raw error when the RPC fails', async () => {
    const bad = await POST(post({ action: 'resend', sendRunIds: [] }))
    expect(bad.status).toBe(400)
    expect(mocks.rpc).not.toHaveBeenCalled()

    mocks.rpc.mockResolvedValueOnce({ data: null, error: { message: 'secret detail' } })
    const failed = await POST(post({ action: 'dismiss', runIds: [A] }))
    expect(failed.status).toBe(500)
    expect(await failed.text()).not.toContain('secret detail')

    mocks.rpc.mockResolvedValueOnce({ data: null, error: { message: 'secret detail' } })
    const failedGet = await GET()
    expect(failedGet.status).toBe(500)
    expect(await failedGet.text()).not.toContain('secret detail')
  })
})
