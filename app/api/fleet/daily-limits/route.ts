import { NextResponse } from 'next/server'
import { services } from '@/lib/services'
import { readHarnessDailyLimits } from '@/lib/services/daily-limits'

// GET /api/fleet/daily-limits — each Hermes agent's daily spend cap and turn
// ceiling as saved (the default when unset), today's usage from its throttle
// ledger (null when there is none to read), and whether it has hit a limit
// today. Reads files only; never asks a container. Writes nothing.
export async function GET() {
  const agents = services.harness
    .list()
    .filter((h) => h.runtime === 'hermes')
    .flatMap((h) => {
      const r = readHarnessDailyLimits(h.id)
      if (!r.ok) return []
      const capUsd = r.saved.spendUsd ?? r.defaults.spendUsd
      const turnCeiling = r.saved.turns ?? r.defaults.turns
      const capHit = !!r.usage && (r.usage.spendUsd >= capUsd || r.usage.turns >= turnCeiling)
      return [{ id: h.id, capUsd, turnCeiling, usage: r.usage, capHit }]
    })
  return NextResponse.json({ agents })
}
