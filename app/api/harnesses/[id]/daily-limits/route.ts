import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import {
  applyDailyLimitsToHarness,
  readHarnessDailyLimits,
  readRunningLimits,
  type DailyLimitEdits,
  type DailyLimits,
} from '@/lib/services/daily-limits'
import { invalidHarnessId, refuseDoorAgent, requireHarness } from '@/lib/harness-ref'

/**
 * GET /api/harnesses/:id/daily-limits
 *
 * The agent's daily spend cap and turn ceiling as saved in its .env
 * (`saved`, null = no line, so `defaults` applies), the values the running
 * container enforces (`running`, null when they cannot be read), and today's
 * usage from the throttle ledger (`usage`, null when there is none to read).
 * `{ supported: false }` for a runtime other than Hermes.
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
  const r = readHarnessDailyLimits(id)
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status })
  const running = await readRunningLimits(services.docker, harness.serviceName)
  return NextResponse.json({ supported: true, saved: r.saved, defaults: r.defaults, running, usage: r.usage })
}

/**
 * PUT /api/harnesses/:id/daily-limits
 *
 * Body: `{ values: { spendUsd?: number | null, turns?: number | null }, expected?: { … } }`.
 * A number sets the line in the agent's .env; null removes it so the default
 * applies. `expected` is what the editor last read; when the .env differs the
 * write is refused with 409. Does not restart the agent: compose reads the
 * .env when the container is created, so the caller recreates it to apply.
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
  if (!body || typeof body.values !== 'object' || body.values === null) {
    return NextResponse.json({ error: 'Body must include values' }, { status: 400 })
  }
  const r = applyDailyLimitsToHarness(id, body.values, { who: 'api', expected: body.expected })
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status })
  return NextResponse.json({ success: true, unchanged: r.unchanged, saved: r.saved })
}
