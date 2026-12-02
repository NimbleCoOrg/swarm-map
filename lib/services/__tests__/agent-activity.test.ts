// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { AGENT_BUSY_THRESHOLD_MS, busyRestartMessage, busyRestartNotice, detectAgentActivity } from '../agent-activity'

const SESSION = '[20260102_030405_abcdef01]'
const apiCall = (ts: string) => `${ts} INFO ${SESSION} agent.conversation_loop: API call #44: model=some-model`
const toolDone = (ts: string) => `${ts} INFO ${SESSION} agent.tool_executor: tool terminal completed (0.11s, 539 chars)`
const other = (ts: string) => `${ts} INFO ${SESSION} gateway.run: inbound message handled`

// 2026-01-02 03:05:00 UTC
const NOW = Date.UTC(2026, 0, 2, 3, 5, 0)

describe('detectAgentActivity', () => {
  it('reports busy when the newest turn line is inside the threshold', () => {
    const result = detectAgentActivity([apiCall('2026-01-02 03:03:00,000'), toolDone('2026-01-02 03:04:48,421')].join('\n'), NOW)
    expect(result.busy).toBe(true)
    expect(result.lastActivityAt).toBe(Date.UTC(2026, 0, 2, 3, 4, 48, 421))
  })

  it('reports idle when the newest turn line is past the threshold', () => {
    const result = detectAgentActivity(apiCall('2026-01-02 03:02:59,000'), NOW)
    expect(result.busy).toBe(false)
    expect(result.lastActivityAt).toBe(Date.UTC(2026, 0, 2, 3, 2, 59))
  })

  it('uses a 120 second default threshold and accepts another', () => {
    expect(AGENT_BUSY_THRESHOLD_MS).toBe(120_000)
    const tail = toolDone('2026-01-02 03:04:00,000')
    expect(detectAgentActivity(tail, NOW).busy).toBe(true)
    expect(detectAgentActivity(tail, NOW, 30_000).busy).toBe(false)
  })

  it('reports idle with no activity time for an empty log', () => {
    expect(detectAgentActivity('', NOW)).toEqual({ busy: false, lastActivityAt: null })
  })

  it('ignores lines that are not turn activity, however recent', () => {
    expect(detectAgentActivity(other('2026-01-02 03:04:59,000'), NOW)).toEqual({ busy: false, lastActivityAt: null })
  })

  it('skips malformed lines and still finds a good one', () => {
    const tail = [
      'agent.conversation_loop: API call #1: no timestamp',
      '2026-13-45 99:99:99,000 INFO agent.tool_executor: tool x completed',
      'not-a-date INFO agent.tool_executor: tool x completed',
      toolDone('2026-01-02 03:04:30,000'),
      '\u0000\u0000 partial line',
    ].join('\n')
    const result = detectAgentActivity(tail, NOW)
    expect(result).toEqual({ busy: true, lastActivityAt: Date.UTC(2026, 0, 2, 3, 4, 30) })
  })

  it('reads the timestamp as UTC, whatever the host zone', () => {
    const before = process.env.TZ
    process.env.TZ = 'Pacific/Auckland'
    try {
      const result = detectAgentActivity(apiCall('2026-01-02 03:04:50,000'), NOW)
      expect(result.lastActivityAt).toBe(Date.UTC(2026, 0, 2, 3, 4, 50))
      expect(result.busy).toBe(true)
    } finally {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    }
  })

  it('reports idle for a timestamp far in the future, so a skewed clock cannot block restarts', () => {
    expect(detectAgentActivity(apiCall('2026-01-02 16:04:50,000'), NOW).busy).toBe(false)
  })

  it('reports idle while one tool runs longer than the threshold', () => {
    // The tool started after this API call and has logged nothing since.
    const result = detectAgentActivity(apiCall('2026-01-02 03:02:00,000'), NOW)
    expect(result.busy).toBe(false)
  })

  it('reads a line with no session id', () => {
    const result = detectAgentActivity('2026-01-02 03:04:40,000 INFO agent.conversation_loop: API call #2: model=m', NOW)
    expect(result).toEqual({ busy: true, lastActivityAt: Date.UTC(2026, 0, 2, 3, 4, 40) })
  })

  it('reads the line a failed tool logs', () => {
    const line = `2026-01-02 03:04:41,000 WARNING ${SESSION} agent.tool_executor: Tool terminal returned error (20.22s, 2066 chars)`
    expect(detectAgentActivity(line, NOW)).toEqual({ busy: true, lastActivityAt: Date.UTC(2026, 0, 2, 3, 4, 41) })
  })

  it('reads the start and the end of a context compression', () => {
    const started = `2026-01-02 03:04:42,000 INFO ${SESSION} agent.conversation_compression: context compression started`
    const done = `2026-01-02 03:04:43,000 INFO ${SESSION} agent.conversation_compression: context compression done`
    expect(detectAgentActivity(started, NOW).lastActivityAt).toBe(Date.UTC(2026, 0, 2, 3, 4, 42))
    expect(detectAgentActivity(done, NOW).lastActivityAt).toBe(Date.UTC(2026, 0, 2, 3, 4, 43))
  })

  it('reports busy for a timestamp slightly ahead of the clock', () => {
    expect(detectAgentActivity(apiCall('2026-01-02 03:05:04,000'), NOW).busy).toBe(true)
  })

  it('ignores lines written before `since`, the start of the current process', () => {
    const tail = [apiCall('2026-01-02 03:04:30,000'), toolDone('2026-01-02 03:04:40,000')].join('\n')
    const since = Date.UTC(2026, 0, 2, 3, 4, 45)
    expect(detectAgentActivity(tail, NOW, AGENT_BUSY_THRESHOLD_MS, since)).toEqual({ busy: false, lastActivityAt: null })
    const after = `${tail}\n${apiCall('2026-01-02 03:04:50,000')}`
    expect(detectAgentActivity(after, NOW, AGENT_BUSY_THRESHOLD_MS, since)).toEqual({ busy: true, lastActivityAt: Date.UTC(2026, 0, 2, 3, 4, 50) })
  })

  it('takes the newest line, not the last matching one in the text', () => {
    const tail = [toolDone('2026-01-02 03:04:55,000'), apiCall('2026-01-02 03:00:00,000')].join('\n')
    expect(detectAgentActivity(tail, NOW).lastActivityAt).toBe(Date.UTC(2026, 0, 2, 3, 4, 55))
  })
})

describe('busyRestartNotice', () => {
  it('says the same without the API hint, for a screen that has its own control', () => {
    const msg = busyRestartNotice(NOW - 12_400, NOW)
    expect(msg).toContain('mid-task')
    expect(msg).toContain('12 seconds ago')
    expect(msg).not.toContain('force')
    expect(busyRestartMessage(NOW - 12_400, NOW).startsWith(msg)).toBe(true)
  })
})

describe('busyRestartMessage', () => {
  it('says the agent is mid-task, how recently it was active, and how to go ahead', () => {
    const msg = busyRestartMessage(NOW - 12_400, NOW)
    expect(msg).toContain('mid-task')
    expect(msg).toContain('12 seconds ago')
    expect(msg).toContain('"force": true')
  })
})
