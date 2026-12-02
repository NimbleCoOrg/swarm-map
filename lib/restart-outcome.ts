// What happened to the restart that follows a save.
//
// A key or model change only takes effect once the agent's container is
// restarted. The save and the restart are two steps, and the second can fail
// while the first succeeded. These helpers carry that result from the server
// to the operator so the UI never reports "restarting" for a restart that
// did not start.

export type RestartOutcome = { harnessId: string; ok: boolean; error?: string }

/** Server side: restart each agent, recording the result instead of dropping it. */
export function restartEach<M extends string>(
  harnessIds: Iterable<string>,
  mode: M,
  restart: (harnessId: string, mode: M) => void,
): RestartOutcome[] {
  const outcomes: RestartOutcome[] = []
  for (const harnessId of harnessIds) {
    try {
      restart(harnessId, mode)
      outcomes.push({ harnessId, ok: true })
    } catch (err) {
      outcomes.push({ harnessId, ok: false, error: err instanceof Error ? err.message : 'Restart failed' })
    }
  }
  return outcomes
}

/** Client side: the failed restarts in a response body's `restarts` field. */
export function failedRestarts(body: unknown): RestartOutcome[] {
  const restarts = (body as { restarts?: unknown } | null)?.restarts
  if (!Array.isArray(restarts)) return []
  return restarts.filter(
    (r): r is RestartOutcome => !!r && typeof r === 'object' && typeof r.harnessId === 'string' && r.ok === false,
  )
}

/**
 * The warning to show when a save went through but a restart did not, or null
 * when every restart started. `saved` names what was saved, e.g. "Key saved".
 */
export function restartFailureMessage(
  saved: string,
  failed: RestartOutcome[],
  nameOf: (harnessId: string) => string = (id) => id,
): string | null {
  if (failed.length === 0) return null
  const reason = failed[0].error ?? 'Restart failed'
  if (failed.length === 1) {
    return `${saved}, but the restart of ${nameOf(failed[0].harnessId)} failed: ${reason}. Restart it to apply the change; until then the running agent is unchanged.`
  }
  const names = failed.map((f) => nameOf(f.harnessId)).join(', ')
  return `${saved}, but ${failed.length} restarts failed (${names}): ${reason}. Restart them to apply the change; until then the running agents are unchanged.`
}

/**
 * Client side: what to show when a restart was refused (409) because the
 * agent is mid-task, else null. Prefers `message`, the wording without the
 * API's force hint. The caller shows it with restartAnyway().
 */
export function busyRefusal(status: number, body: unknown): string | null {
  const b = body as { busy?: unknown; error?: unknown; message?: unknown } | null
  if (status !== 409 || b?.busy !== true) return null
  if (typeof b.message === 'string') return b.message
  return typeof b.error === 'string' ? b.error : 'This agent is mid-task.'
}

/** How long a toast that offers "Restart anyway" stays up. It is the only force control on the page. */
export const BUSY_TOAST_DURATION_MS = 20 * 1000

/** Client side: the toast options that offer a forced restart. */
export function restartAnyway(onClick: () => void): { duration: number; action: { label: string; onClick: () => void } } {
  return { duration: BUSY_TOAST_DURATION_MS, action: { label: 'Restart anyway', onClick } }
}

/**
 * Client side: ask for a restart and report whether it started. A 409 means a
 * restart of this agent was already under way: `alreadyRestarting` is set, and
 * the caller decides whether that restart can have picked up its change. A 409
 * for an agent that is mid-task is a restart that did not start.
 */
export async function requestRestart(
  harnessId: string,
  mode: string,
): Promise<{ ok: true; alreadyRestarting: boolean } | { ok: false; error: string }> {
  try {
    const res = await fetch(`/api/harnesses/${harnessId}/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    })
    if (res.ok) return { ok: true, alreadyRestarting: false }
    const body = await res.json().catch(() => null)
    const busy = busyRefusal(res.status, body)
    if (busy) return { ok: false, error: busy }
    if (res.status === 409) return { ok: true, alreadyRestarting: true }
    return { ok: false, error: (body as { error?: string } | null)?.error ?? `Restart failed (${res.status})` }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Network error' }
  }
}
