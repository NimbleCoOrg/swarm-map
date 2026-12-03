// components/harness/daily-limits-card.tsx
'use client'

import { useState, useEffect } from 'react'
import { Gauge, Loader2, Save, RotateCw } from 'lucide-react'
import { toast } from 'sonner'
import { busyRefusal, restartAnyway } from '@/lib/restart-outcome'
import type { DailyLimits, DailyUsage } from '@/lib/services/daily-limits'

type Limits = { spendUsd: number; turns: number }
type Loaded = { saved: DailyLimits; defaults: Limits; running: Limits | null; usage: DailyUsage | null }

type Props = { harnessId: string }

const usd = (n: number) => `$${n.toFixed(2).replace(/\.00$/, '')}`

export function usageLine(usage: DailyUsage | null, limits: Limits): string {
  if (!usage) return 'No usage data.'
  if (usage.spendUsd === 0 && usage.turns === 0) return 'No usage yet today.'
  return `$${usage.spendUsd.toFixed(2)} of ${usd(limits.spendUsd)} used today, ${usage.turns} of ${limits.turns} turns.`
}

export function DailyLimitsCard({ harnessId }: Props) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [draft, setDraft] = useState({ spendUsd: '', turns: '' })
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [restarting, setRestarting] = useState(false)

  function load() {
    fetch(`/api/harnesses/${harnessId}/daily-limits`)
      .then(res => res.json())
      .then(data => {
        if (data.error || !data.supported) return
        setLoaded(data)
        setDraft({
          spendUsd: data.saved.spendUsd === null ? '' : String(data.saved.spendUsd),
          turns: data.saved.turns === null ? '' : String(data.saved.turns),
        })
      })
      .catch(() => {})
  }

  useEffect(load, [harnessId])

  // Hidden for other runtimes, and when the agent's .env cannot be read.
  if (!loaded) return null

  const effective: Limits = {
    spendUsd: loaded.saved.spendUsd ?? loaded.defaults.spendUsd,
    turns: loaded.saved.turns ?? loaded.defaults.turns,
  }
  const differs = !!loaded.running
    && (loaded.running.spendUsd !== effective.spendUsd || loaded.running.turns !== effective.turns)

  // Only fields the operator changed are sent. A cleared field sends null:
  // the line is removed and the default applies.
  const edits: Record<string, number | null> = {}
  for (const k of ['spendUsd', 'turns'] as const) {
    const raw = draft[k].trim()
    if (raw === '') {
      if (loaded.saved[k] !== null) edits[k] = null
    } else if (Number(raw) !== loaded.saved[k]) {
      edits[k] = Number(raw)
    }
  }
  const dirty = Object.keys(edits).length > 0

  async function handleSave() {
    setSaving(true)
    try {
      const res = await fetch(`/api/harnesses/${harnessId}/daily-limits`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: edits, expected: loaded?.saved }),
      })
      const data = await res.json()
      if (res.ok) {
        toast.success(data.unchanged ? 'No changes.' : 'Saved. The agent uses the new limits after a restart.')
        setSaved(!data.unchanged)
        load()
      } else {
        toast.error(data.error || 'Failed to save')
        if (res.status === 409) load()
      }
    } catch {
      toast.error('Network error')
    } finally {
      setSaving(false)
    }
  }

  // The limits are read from the .env when the container is created, so a
  // quick restart would not pick them up.
  async function handleRestart(force = false) {
    setRestarting(true)
    try {
      const res = await fetch(`/api/harnesses/${harnessId}/restart`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(force ? { mode: 'recreate', force: true } : { mode: 'recreate' }),
      })
      const data = await res.json()
      const busy = busyRefusal(res.status, data)
      if (res.ok) {
        toast.success('Harness restarting with the new limits')
        setSaved(false)
        load()
      } else if (busy) {
        toast.error(busy, restartAnyway(() => handleRestart(true)))
      } else {
        toast.error(data.error || 'Restart failed')
      }
    } catch {
      toast.error('Restart failed')
    } finally {
      setRestarting(false)
    }
  }

  const fields = [
    { id: 'spendUsd' as const, label: 'Daily spend cap ($)', step: 0.01, max: 1000, hint: 'More than $0, up to $1000, cents allowed.' },
    { id: 'turns' as const, label: 'Daily turn ceiling', step: 1, max: 10000, hint: 'A whole number from 1 to 10000.' },
  ]

  const needsRestart = differs || (saved && !loaded.running)

  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Gauge className="h-4 w-4 text-muted-foreground" />
        <h3 className="font-medium text-sm">Daily limits</h3>
      </div>
      <p className="text-sm">{usageLine(loaded.usage, effective)}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map(f => (
          <label key={f.id} className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{f.label}</span>
            <input
              type="number"
              inputMode="decimal"
              min={f.step}
              max={f.max}
              step={f.step}
              value={draft[f.id]}
              placeholder={`${loaded.defaults[f.id]} (default)`}
              onChange={(e) => {
                setDraft({ ...draft, [f.id]: e.target.value })
                setSaved(false)
              }}
              className="w-40 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 py-1 text-sm"
            />
            <span className="text-xs text-muted-foreground">
              {loaded.saved[f.id] === null
                ? `Using the default, ${f.id === 'spendUsd' ? usd(loaded.defaults.spendUsd) : loaded.defaults.turns}.`
                : 'Set for this agent.'}{' '}
              {f.hint}
            </span>
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        When either limit is reached, the agent stops answering until midnight UTC. Written to this agent&apos;s .env.
        Blank means the default. Takes effect after a restart, which recreates the container.
      </p>
      {differs && loaded.running && (
        <p className="text-xs text-orange-500">
          Saved: {usd(effective.spendUsd)} and {effective.turns} turns. Running: {usd(loaded.running.spendUsd)} and {loaded.running.turns} turns. Restart to apply.
        </p>
      )}
      {saved && !loaded.running && !dirty && (
        <p className="text-xs text-orange-500">Restart to apply.</p>
      )}
      {(dirty || needsRestart) && (
        <div className="flex justify-end gap-2">
          {dirty && (
            <button
              onClick={handleSave}
              disabled={saving}
              className="flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-[var(--accent)] text-white hover:opacity-90 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              Save
            </button>
          )}
          {needsRestart && !dirty && (
            <button
              onClick={() => handleRestart()}
              disabled={restarting}
              className="flex items-center gap-2 px-4 py-2 text-sm rounded-md border border-[var(--border)] text-[var(--foreground)] hover:bg-[var(--surface)] disabled:opacity-50"
            >
              {restarting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCw className="h-4 w-4" />}
              Restart to apply
            </button>
          )}
        </div>
      )}
    </div>
  )
}
