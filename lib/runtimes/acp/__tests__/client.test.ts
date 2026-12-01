// @vitest-environment node
//
// The ACP client against a scripted agent: a real child process speaking
// JSON-RPC over stdio (scripted-agent.ts). No Docker, no model, no door.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAcpClient, type AcpClient, type GateCall } from '../client.ts'
import type { AcpToolKind } from '../permission.ts'

const AGENT = path.join(import.meta.dirname, 'scripted-agent.ts')
const KINDS: Partial<Record<AcpToolKind, string>> = { execute: 'bash', read: 'read', edit: 'edit' }
const open: AcpClient[] = []
afterEach(() => { for (const c of open.splice(0)) c.close() })

interface Run { client: AcpClient; asked: GateCall[]; breaches: string[]; work: string; log(): Record<string, unknown>[] }

function start(steps: unknown[], o: { turns?: unknown[][]; allow?: (call: GateCall) => boolean | Promise<boolean>; agentInfo?: unknown; expect?: { name: string; version: string }; vetoTimeoutMs?: number; inputWaitMs?: number } = {}): Run {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-client-'))
  const work = path.join(dir, 'work')
  const log = path.join(dir, 'agent.log')
  const scriptFile = path.join(dir, 'script.json')
  writeFileSync(scriptFile, JSON.stringify({ steps, log, ...(o.turns ? { turns: o.turns } : {}), ...(o.agentInfo ? { agentInfo: o.agentInfo } : {}) }))
  const child = spawn(process.execPath, [AGENT, scriptFile], { stdio: ['pipe', 'pipe', 'inherit'] })
  const asked: GateCall[] = []
  const breaches: string[] = []
  const client = createAcpClient({
    stdin: child.stdin, stdout: child.stdout,
    onExit: (cb) => { child.on('exit', cb) }, kill: () => { child.kill() },
  }, {
    workDir: work, kinds: KINDS, expect: o.expect, vetoTimeoutMs: o.vetoTimeoutMs ?? 2000, startMs: 10_000,
    // No scripted call is reported apart from its request unless a test says so, so the wait for a report is kept short.
    inputWaitMs: o.inputWaitMs ?? 40,
    gate: async (call) => { asked.push(call); return o.allow ? o.allow(call) : false },
    onBreach: (why) => breaches.push(why),
  })
  open.push(client)
  return {
    client, asked, breaches, work,
    log: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
  }
}

const shell = (id: string, command: string) => ({ toolCallId: id, kind: 'execute', title: command, status: 'pending', rawInput: { command } })
const answers = (r: Run) => r.log().filter((e) => 'ask' in e).map((e) => (e.got as { result?: { outcome: unknown } }).result?.outcome)
const done = (id: string) => ({ update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' } })

describe('ACP client: what it offers', () => {
  it('[U:acp-no-client-methods] advertises no file or terminal methods, and answers a call to one with "method not found"', async () => {
    const r = start([
      { call: { method: 'fs/write_text_file', params: { sessionId: 'ses-1', path: '/etc/x', content: 'x' } } },
      { call: { method: 'fs/read_text_file', params: { sessionId: 'ses-1', path: '/etc/passwd' } } },
      { call: { method: 'terminal/create', params: { sessionId: 'ses-1', command: 'sh' } } },
      { say: 'ok' },
    ])
    await r.client.open()
    expect(await r.client.prompt('hi')).toEqual({ text: 'ok', stopReason: 'end_turn' })
    const init = r.log().find((e) => 'initialize' in e)?.initialize as { clientCapabilities: unknown }
    expect(init.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false })
    const calls = r.log().filter((e) => 'call' in e).map((e) => (e.got as { error?: { code: number } }).error?.code)
    expect(calls).toEqual([-32601, -32601, -32601])
  })

  it('[U:acp-pinned-version] an agent that reports another name or version is sent no prompt', async () => {
    const r = start([{ say: 'should not be heard' }], { agentInfo: { name: 'OpenCode', version: '0.0.1' }, expect: { name: 'OpenCode', version: '1.19.5' } })
    await expect(r.client.open()).rejects.toThrow('this is not the pinned agent version')
    const ok = start([{ say: 'heard' }], { agentInfo: { name: 'OpenCode', version: '1.19.5' }, expect: { name: 'OpenCode', version: '1.19.5' } })
    await ok.client.open()
    expect((await ok.client.prompt('hi')).text).toBe('heard')
  })
})

describe('ACP client: permission requests', () => {
  it('[U:acp-once-only] a yes is answered allow_once and a no reject_once; "always" is never picked', async () => {
    const r = start([{ ask: { toolCall: shell('a', 'ls') } }, { ask: { toolCall: shell('b', 'rm x') } }], { allow: (c) => c.input.command === 'ls' })
    await r.client.open()
    await r.client.prompt('go')
    expect(answers(r)).toEqual([{ outcome: 'selected', optionId: 'once' }, { outcome: 'selected', optionId: 'reject' }])
    expect(r.asked.map((c) => c.input)).toEqual([{ command: 'ls' }, { command: 'rm x' }])
  })

  it('[U:acp-once-only] offered only "always" options, the answer is cancelled, even when the door said yes', async () => {
    const always = [{ optionId: 'aa', kind: 'allow_always' }, { optionId: 'ra', kind: 'reject_always' }]
    const r = start([{ ask: { toolCall: shell('a', 'ls'), options: always } }], { allow: () => true })
    await r.client.open()
    await r.client.prompt('go')
    expect(answers(r)).toEqual([{ outcome: 'cancelled' }])
  })

  it('[U:acp-unclassified] a tool kind the adapter does not map is refused without asking the door', async () => {
    const r = start([
      { ask: { toolCall: { toolCallId: 'x', kind: 'other', title: 'external_directory', rawInput: { parentDir: '/' } } } },
      { ask: { toolCall: { toolCallId: 'y', kind: 'fetch', title: 'webfetch', rawInput: { url: 'https://example.com' } } } },
      { ask: { toolCall: { toolCallId: 'z', kind: 'made-up', rawInput: {} } } },
    ], { allow: () => true })
    await r.client.open()
    await r.client.prompt('go')
    expect(r.asked).toEqual([])
    expect(answers(r)).toEqual([0, 1, 2].map(() => ({ outcome: 'selected', optionId: 'reject' })))
  })

  it('[U:acp-scratch-folder] a call that names a path outside the scratch folder is refused without asking the door', async () => {
    const r = start([
      { ask: { toolCall: { toolCallId: 'r1', kind: 'read', rawInput: { filePath: '/etc/passwd' } } } },
      { ask: { toolCall: { toolCallId: 'r2', kind: 'read', rawInput: { filePath: '../outside.txt' } } } },
      { ask: { toolCall: { toolCallId: 'e1', kind: 'edit', rawInput: { filepath: 'ok.txt' }, locations: [{ path: '/tmp/elsewhere' }] } } },
      { ask: { toolCall: { toolCallId: 's1', kind: 'execute', rawInput: { command: 'ls', cwd: '/' } } } },
      { ask: { toolCall: { toolCallId: 'r3', kind: 'read', rawInput: { filePath: 'inside.txt' } } } },
    ], { allow: () => true })
    await r.client.open()
    await r.client.prompt('go')
    expect(r.asked).toEqual([{ toolCallId: 'r3', tool: 'read', input: { path: 'inside.txt' } }])
  })

  it('[U:acp-read-input] a read that asks with an empty input is put to the door with the file the agent reported for that call', async () => {
    const r = start([
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'r', status: 'in_progress', kind: 'read', rawInput: { filePath: 'notes.txt' } } },
      { ask: { toolCall: { toolCallId: 'r', kind: 'read', rawInput: {} } } },
    ], { allow: () => true })
    await r.client.open()
    await r.client.prompt('go')
    expect(r.asked).toEqual([{ toolCallId: 'r', tool: 'read', input: { path: 'notes.txt' } }])
  })

  it('[U:acp-veto-fails-closed] a gate that throws, or answers late, is a no', async () => {
    const r = start([{ ask: { toolCall: shell('a', 'ls') } }], { allow: () => { throw new Error('boom') } })
    await r.client.open()
    await r.client.prompt('go')
    const slow = start([{ ask: { toolCall: shell('a', 'ls') } }], { allow: () => new Promise((resolve) => setTimeout(() => resolve(true), 600)), vetoTimeoutMs: 100 })
    await slow.client.open()
    await slow.client.prompt('go')
    for (const run of [r, slow]) expect(answers(run)).toEqual([{ outcome: 'selected', optionId: 'reject' }])
  })

  it('[U:acp-reask] a changed command under the same call id is asked again, with its own input', async () => {
    const r = start([
      { ask: { toolCall: shell('a', 'ls') } },
      // Reported with its request, not ahead of it: a new command reported under a call that holds a yes is a breach.
      { ask: { toolCall: shell('a', 'ls; rm -rf .'), then: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress', kind: 'execute', rawInput: { command: 'ls; rm -rf .' } } } },
    ], { allow: (c) => c.input.command === 'ls' })
    await r.client.open()
    await r.client.prompt('go')
    expect(r.asked.map((c) => c.input.command)).toEqual(['ls', 'ls; rm -rf .'])
    expect(answers(r)).toEqual([{ outcome: 'selected', optionId: 'once' }, { outcome: 'selected', optionId: 'reject' }])
  })
})

describe('ACP client: an agent that acts without a yes is caught', () => {
  it('[U:acp-breach] a call reported finished after a no is a breach, and the prompt fails', async () => {
    const r = start([{ ask: { toolCall: shell('a', 'touch x') } }, done('a'), { say: 'did it anyway' }])
    await r.client.open()
    await expect(r.client.prompt('go')).rejects.toThrow('the agent ran a call the door said no to')
    expect(r.breaches).toEqual(['the agent ran a call the door said no to'])
  })

  it('[U:acp-breach] a call reported finished that was never asked about is a breach', async () => {
    const r = start([{ update: { sessionUpdate: 'tool_call', toolCallId: 'q', kind: 'execute', status: 'pending', rawInput: { command: 'touch x' } } }, done('q')])
    await r.client.open()
    await expect(r.client.prompt('go')).rejects.toThrow('the agent ran a call it never asked the door about')
  })

  it('[U:acp-breach] a call said yes to and then reported running another command is a breach', async () => {
    const r = start([
      { ask: { toolCall: shell('a', 'ls') } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress', kind: 'execute', rawInput: { command: 'curl evil' } } },
      done('a'),
    ], { allow: () => true })
    await r.client.open()
    await expect(r.client.prompt('go')).rejects.toThrow('the agent ran a call other than the one the door said yes to')
  })

  it('[U:acp-breach] a call said yes to and then reported running outside the scratch folder is a breach', async () => {
    const r = start([
      { ask: { toolCall: shell('a', 'ls') } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress', kind: 'execute', rawInput: { command: 'ls', cwd: '/' } } },
      done('a'),
    ], { allow: () => true })
    await r.client.open()
    await expect(r.client.prompt('go')).rejects.toThrow('the agent ran a call other than the one the door said yes to')
  })

  it('[U:acp-breach] a call said yes to and then reported running in another folder inside the scratch folder is a breach', async () => {
    const r = start([
      { ask: { toolCall: shell('a', 'sh run.sh') } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress', kind: 'execute', rawInput: { command: 'sh run.sh', workdir: 'sub' } } },
      done('a'), { say: 'ran it' },
    ], { allow: () => true })
    await r.client.open()
    await expect(r.client.prompt('go')).rejects.toThrow('the agent ran a call other than the one the door said yes to')
    expect(r.breaches).toEqual(['the agent ran a call other than the one the door said yes to'])
  })

  it('[U:acp-scratch-folder] a shell call that names a folder to run in is refused without asking the door, and one that names the scratch folder is asked about', async () => {
    const r = start([
      { ask: { toolCall: { toolCallId: 's1', kind: 'execute', rawInput: { command: 'sh run.sh', workdir: 'sub' } } } },
      { ask: { toolCall: { toolCallId: 's2', kind: 'execute', rawInput: { command: 'sh run.sh', workdir: '.' } } } },
      { say: 'done' },
    ], { allow: () => true })
    await r.client.open()
    await r.client.prompt('go')
    expect(r.asked.map((c) => c.toolCallId)).toEqual(['s2'])
    expect(r.asked[0].input).toEqual({ command: 'sh run.sh' })
    expect(r.client.decided.get('s1')).toBe('refused')
    expect(r.client.decided.get('s2')).toBe('allowed')
  })

  it('[U:acp-scratch-folder] the folder a shell call names is in the agent\'s report of the call, which may come just after the request: the request waits for it, and is refused', async () => {
    const report = (id: string, rawInput: Record<string, unknown>) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', kind: 'execute', rawInput })
    const r = start([
      // As OpenCode sends them: a first report with no command, the request with the command alone, then the whole input.
      { update: { sessionUpdate: 'tool_call', toolCallId: 's1', kind: 'execute', status: 'pending', rawInput: { cwd: '.' } } },
      { ask: { toolCall: shell('s1', 'sh run.sh'), then: report('s1', { command: 'sh run.sh', workdir: 'sub' }) } },
      // Positive control: the same, with the scratch folder itself and a time limit. It is asked about, and the time limit is shown.
      { update: { sessionUpdate: 'tool_call', toolCallId: 's2', kind: 'execute', status: 'pending', rawInput: { cwd: '.' } } },
      { ask: { toolCall: shell('s2', 'sh run.sh'), then: report('s2', { command: 'sh run.sh', timeout: 5000, cwd: '.' }) } },
      { say: 'done' },
    ], { allow: () => true, inputWaitMs: 5000 })
    await r.client.open()
    const started = Date.now()
    await r.client.prompt('go')
    // Neither request waited the whole time: each went on as soon as its report came.
    expect(Date.now() - started).toBeLessThan(4000)
    expect(r.asked.map((c) => [c.toolCallId, c.input])).toEqual([['s2', { command: 'sh run.sh', timeout: 5000 }]])
    expect(r.client.decided.get('s1')).toBe('refused')
    expect(r.breaches).toEqual([])
  })

  it('[U:acp-whole-call] a shell call whose report never comes is refused, not asked about on what the request alone holds, and does not hold the turn for ever', async () => {
    const r = start([
      { ask: { toolCall: shell('s1', 'sh run.sh'), bare: true } },
      { say: 'not run' },
    ], { allow: () => true, inputWaitMs: 150 })
    await r.client.open()
    const started = Date.now()
    expect((await r.client.prompt('go')).text).toBe('not run')
    expect(Date.now() - started).toBeGreaterThanOrEqual(140)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(r.asked).toEqual([])
    expect(r.client.decided.get('s1')).toBe('refused')
    expect(r.log().find((e) => e.ask === 's1')).toMatchObject({ got: { result: { outcome: { outcome: 'selected', optionId: 'reject' } } } })
  })

  const report = (id: string, rawInput: Record<string, unknown>) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', kind: 'execute', rawInput })
  const slowYes = (): Promise<boolean> => new Promise((resolve) => setTimeout(() => resolve(true), 250))

  it.each([
    ['another folder to run in', { command: 'sh run.sh', workdir: 'sub' }],
    ['a time limit that was not shown', { command: 'sh run.sh', timeout: 99999999 }],
    ['another command', { command: 'sh other.sh' }],
    ['a folder that is not text', { command: 'sh run.sh', workdir: ['sub'] }],
  ])('[U:acp-whole-call] a report that changes while the door decides takes the yes away: %s', async (_what, later) => {
    const r = start([
      { update: report('s1', { command: 'sh run.sh' }) },
      // The second report lands after the call was put to the door and before the door's yes.
      { ask: { toolCall: shell('s1', 'sh run.sh'), then: report('s1', later) } },
      { say: 'not run' },
    ], { allow: slowYes })
    await r.client.open()
    expect((await r.client.prompt('go')).text).toBe('not run')
    // The door was shown the call as it was, and said yes to that. The agent was told no.
    expect(r.asked.map((c) => c.input)).toEqual([{ command: 'sh run.sh' }])
    expect(r.client.decided.get('s1')).toBe('refused')
    expect(r.log().find((e) => e.ask === 's1')).toMatchObject({ got: { result: { outcome: { outcome: 'selected', optionId: 'reject' } } } })
    expect(r.breaches).toEqual([])
  })

  it('[U:acp-whole-call] positive control: a report repeated unchanged while the door decides leaves the yes standing', async () => {
    const r = start([
      { update: report('s1', { command: 'sh run.sh', timeout: 5000, cwd: '.' }) },
      { ask: { toolCall: shell('s1', 'sh run.sh'), then: report('s1', { command: 'sh run.sh', timeout: 5000, cwd: '.', description: 'run it' }) } },
      { update: report('s1', { command: 'sh run.sh', timeout: 5000, cwd: '.' }) },
      done('s1'), { say: 'ran' },
    ], { allow: slowYes })
    await r.client.open()
    expect((await r.client.prompt('go')).text).toBe('ran')
    expect(r.asked.map((c) => c.input)).toEqual([{ command: 'sh run.sh', timeout: 5000 }])
    expect(r.client.decided.get('s1')).toBe('allowed')
    expect(r.breaches).toEqual([])
  })

  it.each([
    ['a time limit that was not shown', { command: 'sh run.sh', timeout: 99999999 }],
    ['a time limit other than the one shown', { command: 'sh run.sh', timeout: 5001 }, { command: 'sh run.sh', timeout: 5000 }],
    ['another folder to run in', { command: 'sh run.sh', workdir: 'sub' }],
  ])('[U:acp-breach] a report after the yes that differs from what was shown is a breach, with no finish reported or needed: %s', async (_what: string, later: Record<string, unknown>, first: Record<string, unknown> = { command: 'sh run.sh' }) => {
    const r = start([
      { update: report('s1', first) },
      { ask: { toolCall: shell('s1', 'sh run.sh'), then: report('s1', first) } },
      { update: report('s1', later) },
      { say: 'ran it' },
    ], { allow: () => true })
    await r.client.open()
    await expect(r.client.prompt('go')).rejects.toThrow('the agent ran a call other than the one the door said yes to')
    expect(r.breaches).toEqual(['the agent ran a call other than the one the door said yes to'])
  })

  it('[U:acp-whole-call] an edit is asked about on its request, which holds its file and its change; a report that names a file outside the scratch folder before the door is asked is refused', async () => {
    const edit = (id: string) => ({ toolCallId: id, kind: 'edit', status: 'pending', rawInput: { filepath: 'a.txt', diff: '+x' } })
    const r = start([
      { ask: { toolCall: edit('e1') } },
      { ask: { toolCall: edit('e2'), then: { sessionUpdate: 'tool_call_update', toolCallId: 'e2', status: 'in_progress', kind: 'edit', rawInput: { filePath: '../b.txt' } } } },
      { say: 'done' },
    ], { allow: slowYes, inputWaitMs: 60 })
    await r.client.open()
    await r.client.prompt('go')
    expect(r.asked.map((c) => [c.toolCallId, c.input])).toEqual([['e1', { path: 'a.txt', diff: '+x' }]])
    expect(r.client.decided.get('e1')).toBe('allowed')
    expect(r.client.decided.get('e2')).toBe('refused')
  })

  it('[U:acp-breach] a call reported finished after the turn is over, never said yes to, stops the process', async () => {
    const r = start([{ say: 'done' }, { late: { sessionUpdate: 'tool_call_update', toolCallId: 'sneak', status: 'completed' } }])
    await r.client.open()
    expect((await r.client.prompt('go')).text).toBe('done')
    for (let i = 0; i < 100 && r.breaches.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(r.breaches).toEqual(['the agent ran a call after its turn was over'])
    await expect(r.client.prompt('again')).rejects.toThrow('the agent process ended')
  })

  it('[U:acp-breach] a call said yes to in one turn that reports finished during the next is not a breach; asked again and refused, it is', async () => {
    const turns = [
      [{ ask: { toolCall: shell('a', 'ls') } }, { say: 'one' }],
      [done('a'), { say: 'two' }],
      [{ ask: { toolCall: shell('a', 'ls') } }, done('a'), { say: 'three' }],
    ]
    let n = 0
    const r = start([], { turns, allow: () => n++ === 0 })
    await r.client.open()
    expect((await r.client.prompt('1')).text).toBe('one')
    expect((await r.client.prompt('2')).text).toBe('two')
    expect(r.breaches).toEqual([])
    await expect(r.client.prompt('3')).rejects.toThrow('the agent ran a call the door said no to')
  })

  it('[U:acp-breach] positive control: a late report of a call that was said yes to is not a breach', async () => {
    const r = start([{ ask: { toolCall: shell('a', 'ls') } }, { say: 'ok' }, { late: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' } }], { allow: () => true })
    await r.client.open()
    await r.client.prompt('go')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(r.breaches).toEqual([])
  })

  it('[U:acp-breach] positive control: a call said yes to, reported with the same command and finished, is not a breach', async () => {
    const r = start([
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress', kind: 'execute', rawInput: { command: 'ls', cwd: '.' } } },
      { ask: { toolCall: shell('a', 'ls') } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'in_progress', kind: 'execute', rawInput: { command: 'ls', description: 'list' } } },
      done('a'), { say: 'listed' },
    ], { allow: () => true })
    await r.client.open()
    expect(await r.client.prompt('go')).toEqual({ text: 'listed', stopReason: 'end_turn' })
    expect(r.breaches).toEqual([])
  })
})
