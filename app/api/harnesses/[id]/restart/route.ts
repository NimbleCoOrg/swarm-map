import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { isRestarting } from '@/lib/services/restart-tracker'
import { busyRestartMessage, busyRestartNotice } from '@/lib/services/agent-activity'
import type { RestartMode } from '@/lib/types'
import { requireHarness } from '@/lib/harness-ref'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const { refusal } = requireHarness(id)
  if (refusal) return refusal
  const body = await request.json().catch(() => ({}))
  const mode: RestartMode = body.mode || 'quick'

  if (isRestarting(id)) {
    return NextResponse.json(
      { error: 'Restart already in progress' },
      { status: 409 }
    )
  }

  // A restart ends whatever the agent is doing, and the agent does not resume
  // it. Refuse while it is mid-turn unless the caller sends force: true. This
  // runs before anything is written or any container is touched.
  const force = body.force === true
  const activity = services.harness.activity(id)
  if (activity.busy && activity.lastActivityAt !== null && !force) {
    const now = Date.now()
    return NextResponse.json(
      {
        error: busyRestartMessage(activity.lastActivityAt, now),
        message: busyRestartNotice(activity.lastActivityAt, now),
        busy: true,
        lastActivityAt: new Date(activity.lastActivityAt).toISOString(),
      },
      { status: 409 }
    )
  }

  try {
    if (activity.busy) services.harness.restart(id, mode, { forced: true })
    else services.harness.restart(id, mode)
    return NextResponse.json({ ok: true, mode })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Restart failed' },
      { status: 500 }
    )
  }
}
