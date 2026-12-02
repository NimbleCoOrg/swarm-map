// Whether a Hermes agent is in the middle of a turn, read from its agent.log.
//
// While a turn runs the agent logs a line per model call and per finished
// tool. Only the timestamp of those lines is read here: no message text, tool
// output or other log content is kept or returned.

/** An agent whose newest turn line is younger than this counts as busy. */
export const AGENT_BUSY_THRESHOLD_MS = 120 * 1000

export type AgentActivity = {
  busy: boolean
  /** Epoch ms of the newest turn line in the tail, or null when there is none. */
  lastActivityAt: number | null
}

// "2026-01-02 03:04:05,678 INFO [session] agent.conversation_loop: API call #4: ..."
// "2026-01-02 03:04:05,678 INFO [session] agent.tool_executor: tool terminal completed ..."
const TURN_LINE =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:,(\d{1,3}))? \S+ (?:\[[^\]]*\] )?agent\.(?:conversation_loop: API call #|tool_executor: tool )/

/** The line's timestamp as epoch ms, read as UTC (the log carries no zone). */
function turnLineTime(line: string): number | null {
  const m = TURN_LINE.exec(line)
  if (!m) return null
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number)
  const ms = Number((m[7] ?? '0').padEnd(3, '0'))
  const time = Date.UTC(year, month - 1, day, hour, minute, second, ms)
  // Date.UTC rolls an impossible date over (month 13, hour 99); refuse those.
  const d = new Date(time)
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day || d.getUTCHours() !== hour || d.getUTCMinutes() !== minute) return null
  return time
}

/**
 * Busy or idle, from the tail of agent.log and the current time.
 * Limit: one tool call that runs longer than the threshold logs nothing meanwhile, so the agent reads as idle.
 * A timestamp further ahead of `now` than the threshold is not trusted and reads as idle.
 */
export function detectAgentActivity(
  logTail: string,
  now: number,
  thresholdMs: number = AGENT_BUSY_THRESHOLD_MS,
): AgentActivity {
  let lastActivityAt: number | null = null
  for (const line of logTail.split('\n')) {
    const time = turnLineTime(line)
    if (time !== null && (lastActivityAt === null || time > lastActivityAt)) lastActivityAt = time
  }
  const busy = lastActivityAt !== null && Math.abs(now - lastActivityAt) < thresholdMs
  return { busy, lastActivityAt }
}

/** The refusal shown when a restart is asked for while the agent is busy. */
export function busyRestartMessage(lastActivityAt: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - lastActivityAt) / 1000))
  const ago = seconds === 1 ? '1 second ago' : `${seconds} seconds ago`
  return `This agent is mid-task: it was last active ${ago}. A restart stops the task and the agent does not pick it up again. Wait for it to finish, or resend with "force": true to restart anyway.`
}
