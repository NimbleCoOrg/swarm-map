// components/harness/daily-limits-card.tsx
'use client'

import { useState, useEffect } from 'react'
import { Gauge, Loader2, Save, RotateCw } from 'lucide-react'
import { toast } from 'sonner'
import { busyRefusal, restartAnyway } from '@/lib/restart-outcome'
import type { DailyLimits, DailyUsage, LedgerRead } from '@/lib/services/daily-limits'
import type { RestartPendingReason } from '@/lib/services/restart-pending'

type Limits = { spendUsd: number; turns: number }
type Loaded = { saved: DailyLimits; defaults: Limits; ledger: LedgerRead; multiplex: boolean; restartPending: RestartPendingReason[] }
type Field = 'spendUsd' | 'turns'
type Draft = { text: string; bad: boolean; touched: boolean }

type Props = { harnessId: string }

const usd = (n: number) => `$${n.toFixed(2).replace(/\.00$/, '')}`

export const LEDGER_ERROR_TEXT =
  'Usage ledger unreadable: the agent refuses all messages until it is repaired or removed.'
export const LEDGER_ERROR_FIX =
  'Repair or remove throttle/ledger.json in the agent’s data folder. A restart does not fix it.'

// Why a saved change still waits on a restart. Recorded by the server, so
// it shows again after a reload until the matching restart clears it.
export const PENDING_TEXT: Record<RestartPendingReason, string> = {
  paused: 'The agent was paused at its limit when the limits changed, so it picks up the new limits when it restarts.',
  cleared: 'A cleared limit keeps its old value in the running agent until the agent is recreated.',
  multiplex: 'This agent serves several profiles and reads its limits only when it starts.',
}

export function usageLine(usage: DailyUsage | null, limits: { spendUsd: number | null; turns: number | null }): string {
  if (!usage) return 'No usage data.'
  if (usage.spendUsd === 0 && usage.turns === 0) return 'No usage yet today.'
  const cap = limits.spendUsd === null ? '' : ` of ${usd(limits.spendUsd)}`
  const ceiling = limits.turns === null ? '' : ` of ${limits.turns}`
  return `$${usage.spendUsd.toFixed(2)}${cap} used today, ${usage.turns}${ceiling} turns.`
}

/**
 * What a field asks for: a number, null to clear it, undefined for no
 * change, or 'invalid'. A number input reports '' for text it cannot parse,
 * so a clear is only an empty field the browser calls valid. "1e400" parses
 * to Infinity, which JSON would send as null: it is invalid, not a clear.
 */
export function fieldEdit(draft: Draft, saved: DailyLimits[Field]): number | null | undefined | 'invalid' {
  const raw = draft.text.trim()
  if (draft.bad) return 'invalid'
  if (raw === '') {
    if (typeof saved === 'number' || (saved === 'unreadable' && draft.touched)) return null
    return undefined
  }
  const n = Number(raw)
  if (!Number.isFinite(n)) return 'invalid'
  return n === saved ? undefined : n
}

function effective(saved: DailyLimits[Field], fallback: number): number | null {
  return saved === 'unreadable' ? null : saved ?? fallback
}

export function DailyLimitsCard({ harnessId }: Props) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const empty: Draft = { text: '', bad: false, touched: false }
  const [draft, setDraft] = useState<Record<Field, Draft>>({ spendUsd: empty, turns: empty })
  const [saving, setSaving] = useState(false)
  // After a save that applies without a restart: says when it applies.
  const [note, setNote] = useState<string | null>(null)
  const [restarting, setRestarting] = useState(false)

  function load() {
    fetch(`/api/harnesses/${harnessId}/daily-limits`)
      .then(res => res.json())
      .then(data => {
        if (data.error || !data.supported) return
        setLoaded(data)
        const text = (v: DailyLimits[Field]) => (typeof v === 'number' ? String(v) : '')
        setDraft({
          spendUsd: { text: text(data.saved.spendUsd), bad: false, touched: false },
          turns: { text: text(data.saved.turns), bad: false, touched: false },
        })
      })
      .catch(() => {})
  }

  useEffect(load, [harnessId])

  // Hidden for other runtimes, and when the agent's .env cannot be read.
  if (!loaded) return null

  const limits = {
    spendUsd: effective(loaded.saved.spendUsd, loaded.defaults.spendUsd),
    turns: effective(loaded.saved.turns, loaded.defaults.turns),
  }
  const usage = loaded.ledger.state === 'ok' ? loaded.ledger.usage : null
  const pending = (loaded.restartPending ?? []).filter((r) => Object.hasOwn(PENDING_TEXT, r))

  const fieldEdits = {
    spendUsd: fieldEdit(draft.spendUsd, loaded.saved.spendUsd),
    turns: fieldEdit(draft.turns, loaded.saved.turns),
  }
  const invalid = Object.values(fieldEdits).includes('invalid')
  const edits = Object.fromEntries(Object.entries(fieldEdits).filter(([, v]) => v !== undefined))
  const dirty = Object.keys(edits).length > 0

  async function handleSave() {
    if (!loaded) return
    setSaving(true)
    try {
      const res = await fetch(`/api/harnesses/${harnessId}/daily-limits`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: edits, expected: loaded.saved }),
      })
      const data = await res.json()
      if (res.ok) {
        if (data.unchanged) {
          toast.success('No changes.')
        } else {
          toast.success('Daily limits saved')
          // Anything that needs a restart comes back from the server in
          // restartPending on the reload below.
          setNote(loaded.ledger.state === 'error'
            ? 'Saved. The agent still answers nothing until its usage ledger is repaired or removed.'
            : 'Saved. The agent picks up the new limits during its next turn.')
        }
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

  // Recreate, not a quick restart: a cleared line leaves the container's
  // create-time value in place until the container is made again.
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
        setNote(null)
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

  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Gauge className="h-4 w-4 text-muted-foreground" />
        <h3 className="font-medium text-sm">Daily limits</h3>
      </div>
      {loaded.ledger.state === 'error'
        ? <p className="text-sm text-destructive">{LEDGER_ERROR_TEXT} {LEDGER_ERROR_FIX}</p>
        : <p className="text-sm">{usageLine(usage, limits)}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map(f => {
          const saved = loaded.saved[f.id]
          return (
            <label key={f.id} className="flex flex-col gap-1 text-sm">
              <span className="text-xs text-muted-foreground">{f.label}</span>
              <input
                type="number"
                inputMode="decimal"
                min={f.step}
                max={f.max}
                step={f.step}
                value={draft[f.id].text}
                placeholder={`${loaded.defaults[f.id]} (default)`}
                onChange={(e) => {
                  setDraft({ ...draft, [f.id]: { text: e.target.value, bad: e.target.validity?.badInput ?? false, touched: true } })
                  setNote(null)
                }}
                className="w-40 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 py-1 text-sm"
              />
              <span className="text-xs text-muted-foreground">
                {saved === 'unreadable'
                  ? 'Unreadable value (edit to replace).'
                  : saved === null
                    ? `Using the default, ${f.id === 'spendUsd' ? usd(loaded.defaults.spendUsd) : loaded.defaults.turns}.`
                    : 'Set for this agent.'}{' '}
                {f.hint}
              </span>
              {fieldEdits[f.id] === 'invalid' && <span className="text-xs text-destructive">Enter a number.</span>}
            </label>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        When either limit is reached, the agent stops answering until midnight UTC. Written to this agent&apos;s .env.
        Blank means the default. The agent picks up a new value during its next turn; clearing a value, an agent
        that serves several profiles, or an agent that is paused at its limit needs a restart.
      </p>
      {note && (pending.length === 0 || loaded.ledger.state === 'error') && <p className="text-xs text-muted-foreground">{note}</p>}
      {pending.map((r) => (
        <p key={r} className="text-xs text-orange-500">{PENDING_TEXT[r]} Restart to apply.</p>
      ))}
      {(dirty || pending.length > 0) && (
        <div className="flex justify-end gap-2">
          {dirty && (
            <button
              onClick={handleSave}
              disabled={saving || invalid}
              className="flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-[var(--accent)] text-white hover:opacity-90 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              Save
            </button>
          )}
          {pending.length > 0 && !dirty && (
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
