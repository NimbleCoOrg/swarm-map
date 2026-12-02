// Whether a Hermes agent is in the middle of a turn, read from its agent.log.
//
// While a turn runs the agent logs a line per model call, per finished or
// failed tool, and at the start and end of a context compression. Only the
// timestamp of those lines is read here: no message text, tool output or
// other log content is kept or returned.

/** An agent whose newest turn line is younger than this counts as busy. */
export const AGENT_BUSY_THRESHOLD_MS = 120 * 1000

export type AgentActivity = {
  busy: boolean
  /** Epoch ms of the newest turn line in the tail, or null when there is none. */
  lastActivityAt: number | null
}

// "2026-01-02 03:04:05,678 INFO [session] agent.conversation_loop: API call #4: ..."
// "2026-01-02 03:04:05,678 INFO [session] agent.tool_executor: tool terminal completed ..."
// "2026-01-02 03:04:05,678 WARNING [session] agent.tool_executor: Tool terminal returned error ..."
// "2026-01-02 03:04:05,678 INFO [session] agent.conversation_compression: context compression started"
// The session id is optional.
const TURN_LINE =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:,(\d{1,3}))? \S+ (?:\[[^\]]*\] )?agent\.(?:conversation_loop: API call #|tool_executor: [Tt]ool |conversation_compression: context compression (?:started|done))/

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
 * Limit: one model call or tool call that runs longer than the threshold logs nothing meanwhile, so the agent reads as idle.
 * Limit: a turn logs its first line when its first model call goes out, so the moments before that read as idle.
 * A timestamp further ahead of `now` than the threshold is not trusted and reads as idle.
 * Lines older than `since` (when the agent's current process started) belong
 * to a process that is gone, and are not counted.
 */
export function detectAgentActivity(
  logTail: string,
  now: number,
  thresholdMs: number = AGENT_BUSY_THRESHOLD_MS,
  since: number | null = null,
): AgentActivity {
  let lastActivityAt: number | null = null
  for (const line of logTail.split('\n')) {
    const time = turnLineTime(line)
    if (time === null || (since !== null && time < since)) continue
    if (lastActivityAt === null || time > lastActivityAt) lastActivityAt = time
  }
  const busy = lastActivityAt !== null && Math.abs(now - lastActivityAt) < thresholdMs
  return { busy, lastActivityAt }
}

/** What a screen with its own "restart anyway" control shows for a busy agent. */
export function busyRestartNotice(lastActivityAt: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - lastActivityAt) / 1000))
  const ago = seconds === 1 ? '1 second ago' : `${seconds} seconds ago`
  return `This agent is mid-task: it was last active ${ago}. A restart stops the task and the agent does not pick it up again.`
}

/** The refusal an API caller gets for a busy agent: the notice, and how to go ahead. */
export function busyRestartMessage(lastActivityAt: number, now: number): string {
  return `${busyRestartNotice(lastActivityAt, now)} Wait for it to finish, or resend with "force": true to restart anyway.`
}
