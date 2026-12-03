import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import {
  applyDailyLimitsToHarness,
  readDailyLimitsFor,
  type DailyLimitEdits,
  type DailyLimits,
} from '@/lib/services/daily-limits'
import { invalidHarnessId, refuseDoorAgent, requireHarness } from '@/lib/harness-ref'

/**
 * GET /api/harnesses/:id/daily-limits
 *
 * The agent's daily spend cap and turn ceiling as saved in its .env
 * (`saved`: a number, null = no line so `defaults` applies, or 'unreadable'
 * for a hand-edited line), today's usage from the throttle ledger (`ledger`:
 * ok with usage, missing, error when the throttle cannot read it and so
 * refuses every message, or unknown), whether the gateway multiplexes
 * profiles (`multiplex`), and why a saved change still waits on a restart
 * (`restartPending`: paused, cleared, multiplex). `{ supported: false }` for
 * a runtime other than Hermes.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const invalid = invalidHarnessId(id) ?? refuseDoorAgent(id)
  if (invalid) return invalid
  const harness = services.harness.get(id)
  if (!harness) return NextResponse.json({ error: 'Harness not found' }, { status: 404 })
  if (harness.runtime !== 'hermes') return NextResponse.json({ supported: false })
  const r = readDailyLimitsFor(harness)
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status })
  return NextResponse.json({
    supported: true,
    saved: r.saved,
    defaults: r.defaults,
    ledger: r.ledger,
    multiplex: r.multiplex,
    restartPending: r.restartPending,
  })
}

/**
 * PUT /api/harnesses/:id/daily-limits
 *
 * Body: `{ values: { spendUsd?: number | null, turns?: number | null }, expected?: { … } }`.
 * A number sets the line in the agent's .env; null removes it so the default
 * applies. `expected` is what the editor last read; when the .env differs the
 * write is refused with 409.
 *
 * Does not restart the agent. A single-profile gateway reloads the .env at
 * the start of each agent turn, so a new value applies from the next turn.
 * When it cannot (an agent paused at its limit, a removed line, a
 * multiplexing gateway) the save records a restart-pending marker, which
 * the matching restart clears. A write failure answers 500 and changes
 * nothing.
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const { harness, refusal } = requireHarness(id)
  if (refusal) return refusal
  if (harness.runtime !== 'hermes') {
    return NextResponse.json({ error: 'Daily limits apply to Hermes agents only' }, { status: 409 })
  }
  let body: { values?: DailyLimitEdits; expected?: Partial<DailyLimits> }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  if (!body || typeof body.values !== 'object' || body.values === null || Array.isArray(body.values)) {
    return NextResponse.json({ error: 'Body must include values' }, { status: 400 })
  }
  const r = applyDailyLimitsToHarness(harness, body.values, { who: 'api', expected: body.expected })
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status })
  return NextResponse.json({ success: true, unchanged: r.unchanged, saved: r.saved })
}
