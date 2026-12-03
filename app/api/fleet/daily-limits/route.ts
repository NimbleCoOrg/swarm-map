import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { effectiveLimit, readDailyLimitsFor, restartTimes } from '@/lib/services/daily-limits'

// GET /api/fleet/daily-limits — each Hermes agent's daily spend cap and turn
// ceiling as saved (the default when unset, null when the saved line is
// unreadable), today's usage from its throttle ledger, and whether it is
// paused today: `capHit` when it reached a limit, `ledgerError` when the
// throttle cannot read its ledger and so refuses every message. Plus
// `restartPending`: why a saved change still waits on a restart.
//
// One fleet listing per request: each agent's files are read from the
// harness already in hand, never looked up again. One `docker inspect` for
// the start and create times of the agents with a restart marker, none when
// no agent has one. Writes nothing.
export async function GET() {
  const hermes = services.harness.list().filter((h) => h.runtime === 'hermes')
  const times = restartTimes(hermes)
  const agents = hermes
    .flatMap((h) => {
      const r = readDailyLimitsFor(h, times[h.id] ?? null)
      if (!r.ok) return []
      const capUsd = effectiveLimit(r.saved.spendUsd, r.defaults.spendUsd)
      const turnCeiling = effectiveLimit(r.saved.turns, r.defaults.turns)
      const usage = r.ledger.state === 'ok' ? r.ledger.usage : null
      const capHit = !!usage && (
        (capUsd !== null && usage.spendUsd >= capUsd) || (turnCeiling !== null && usage.turns >= turnCeiling)
      )
      return [{ id: h.id, capUsd, turnCeiling, usage, capHit, ledgerError: r.ledger.state === 'error', restartPending: r.restartPending }]
    })
  return NextResponse.json({ agents })
}
