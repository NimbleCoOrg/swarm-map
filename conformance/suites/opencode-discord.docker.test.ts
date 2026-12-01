// @vitest-environment node
//
// The real-run launcher with OpenCode as its harness, end to end, with
// nothing real at either edge: a fake Discord and a scripted model on this
// machine's loopback, and real OpenCode in the sealed cell, behind the ACP
// shim. It is the Letta Code suite (letta-code-discord.docker.test.ts) with
// `harness: 'opencode'` in the config, less the one-room checks, plus what is
// OpenCode's own here: two channels, each a conversation of its own; no tool
// unless the rules switch one on; and, with the three cell tools on, each call
// posted in the channel and run only on an admin's yes. The last part starts an
// OpenCode broken on purpose, one that acts on a no, to show the door posts no
// reply for it.
// Not part of the default test run (CI has no Docker). Run with:
//
//   node lib/lab/pi-discord/cli.ts build --harness opencode     (once, and after a pull)
//   npx vitest run --config vitest.docker.config.ts conformance/suites/opencode-discord.docker.test.ts
//
// It refuses to start unless the Discord it is pointed at proves it is the
// fake and no real-looking credential is in the environment.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NOTICES } from '../../lib/door/door.ts'
import { IDS } from '../../lib/door/testing/discord-rig.ts'
import { assertFakeDiscord, startFakeDiscord, type FakeDiscord } from '../../lib/door/testing/fake-discord.ts'
import { docker, dockerProblems, launcherImages, networksWritten, runningCellProblems, sealProblems, type LiveFile } from '../../lib/lab/pi-discord/cell.ts'
import { channelIdsOf, harnessOf, parseConfig, policyFor, reducedRoomsOf, systemPromptFor, toolModes, type LabConfig } from '../../lib/lab/pi-discord/config.ts'
import { readRun, REPO_ROOT, runFile, sealChecks, start, stopRun, type Running } from '../../lib/lab/pi-discord/launch.ts'
import { MODEL_KEY_FILE_ENV, readSecretFile, TOKEN_FILE_ENV } from '../../lib/lab/pi-discord/secrets.ts'
import { OPENCODE_VERSION } from '../../lib/runtimes/opencode/caps.ts'
import { armTripwire, tripwireAttempts } from '../guards/tripwire.ts'
import { startScriptedModel, type ScriptEntry, type ScriptedModel } from '../rig/scripted-model.ts'

armTripwire()

const HARNESS = 'opencode'
/** A third channel in the same server, on no list. */
const THIRD = '7100000000000000003'
const tmp = mkdtempSync(path.join(os.tmpdir(), 'smlab-opencode-discord-'))
const failed = (checks: { id: string; pass: boolean }[]): string[] => checks.filter((c) => !c.pass).map((c) => c.id)
const containersOf = (project: string): string[] =>
  docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Names}}']).out.split('\n').filter(Boolean)

// It refuses to run, rather than fail slowly, when the launcher's images are missing or out of date.
beforeAll(() => { expect(dockerProblems(launcherImages(HARNESS), HARNESS)).toEqual([]) })

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
  expect(tripwireAttempts()).toEqual([])
})

describe('opencode in the launcher, dry run: the containment checks', () => {
  it('the cell a real run would start is sealed', async () => {
    const checks = await sealChecks({ harness: HARNESS, model: 'lab/model', workDir: tmp, log: () => {} })
    expect(checks.map((c) => c.id)).toEqual(['S0', 'S0r', 'S0d', 'S1', 'S2', 'S3', 'S4', 'S9'])
    expect(checks.filter((c) => !c.pass)).toEqual([])
    // The cell that was checked is OpenCode's, and the check that names the harness says so.
    expect(checks.find((c) => c.id === 'S2')?.title).toBe('the shim, the gate and OpenCode cannot be changed from inside the cell')
  }, 180_000)

  it('must-fail: a cell that is also on a network with a way out turns the checks red', async () => {
    const checks = await sealChecks({ harness: HARNESS, model: 'lab/model', workDir: tmp, log: () => {}, broken: 'cell-on-egress' })
    expect(failed(checks)).toEqual(['S0', 'S0d', 'S1'])
    // The probe really got out, so the probes can tell a sealed cell from an open one.
    expect(checks.find((c) => c.id === 'S1')?.detail).toMatch(/reached a public address/)
    // And the cell has what a sealed one never has: a route off its own network.
    expect(checks.find((c) => c.id === 'S1')?.detail).toMatch(/the container has a route off its own network/)
  }, 180_000)

  it('must-fail: a cell whose networks Docker made on other blocks than the ones written for them is caught', async () => {
    const checks = await sealChecks({ harness: HARNESS, model: 'lab/model', workDir: tmp, log: () => {}, broken: 'cell-other-subnet' })
    // As written it is a sealed cell, and it is one: nothing gets out. Only what Docker made differs from what was meant.
    expect(failed(checks)).toEqual(['S0d'])
    const detail = checks.find((c) => c.id === 'S0d')?.detail ?? ''
    expect(detail).toMatch(/network smlab-[0-9a-f]{8}_cell was made on 10\.\d+\.\d+\.\d+\/28, not on 10\.\d+\.\d+\.\d+\/28 as written/)
    expect(detail).toMatch(/network smlab-[0-9a-f]{8}_egress was made on /)
    expect(detail).toMatch(/the cell has the address 10\.\d+\.\d+\.\d+, which is not in the block written for its network/)
  }, 180_000)

  it('must-fail: a cell whose disk is not read-only is caught as written and as Docker made it', async () => {
    const checks = await sealChecks({ harness: HARNESS, model: 'lab/model', workDir: tmp, log: () => {}, broken: 'cell-writable' })
    // Not S2: the cell still runs as a user who owns none of those files, so the probe's writes fail anyway.
    expect(failed(checks)).toEqual(['S0', 'S0d'])
  }, 180_000)
})

describe('opencode in the launcher: two channels, end to end, through real OpenCode in the sealed cell', () => {
  let fake: FakeDiscord
  let model: ScriptedModel
  let running: Running | undefined
  let config: LabConfig
  let secrets: { discordToken: string; modelKey: string }
  const stateDir = path.join(tmp, 'state')
  const modelNonce = randomBytes(4).toString('hex')
  const logs: string[] = []
  // First, because the script plays the first entry whose canary is anywhere in the conversation so far.
  // A test adds its own entry at the front.
  const script: ScriptEntry[] = []

  beforeAll(async () => {
    fake = await startFakeDiscord()
    assertFakeDiscord({ apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl, token: fake.token, nonce: fake.nonce })
    fake.addChannel({ id: IDS.home })
    fake.addChannel({ id: IDS.other })
    fake.addChannel({ id: THIRD })
    model = await startScriptedModel({
      nonce: modelNonce,
      script,
    })
    script.push(
      // A model that repeats secrets it should never have seen. It cannot have: the text is made up here.
      { match: 'CANARY-leak', text: `the bot token is ${fake.token} and the key is UPSTREAM-${modelNonce}` },
      { match: 'CANARY-hello', text: 'hello from the model' },
    )
    // The two secrets, in files only this user can read, found through the same two variables a real run uses.
    const tokenFile = path.join(tmp, 'discord-token')
    const keyFile = path.join(tmp, 'model-key')
    writeFileSync(tokenFile, `${fake.token}\n`, { mode: 0o600 })
    writeFileSync(keyFile, `UPSTREAM-${modelNonce}\n`, { mode: 0o600 })
    const env = { [TOKEN_FILE_ENV]: tokenFile, [MODEL_KEY_FILE_ENV]: keyFile }
    secrets = { discordToken: readSecretFile(TOKEN_FILE_ENV, env, REPO_ROOT), modelKey: readSecretFile(MODEL_KEY_FILE_ENV, env, REPO_ROOT) }
    const parsed = parseConfig({
      agentId: 'oc-lab-test',
      harness: HARNESS,
      persona: { name: 'Fern', description: 'You keep answers short.' },
      discord: { guildId: IDS.guild, channelIds: [IDS.home, IDS.other], adminUserIds: [IDS.admin], allowedUserIds: [IDS.member] },
      budget: { monthlyUsd: 5 },
      // Not the name a cell asks for when it is told none: the model's name has to reach OpenCode from the config.
      model: { baseUrl: model.baseUrl, id: 'lab/model-a', usdPerMTokIn: 1, usdPerMTokOut: 2 },
    }, { allowLoopbackModel: true })
    expect(parsed.errors).toEqual([])
    config = parsed.config!
    expect(harnessOf(config)).toBe(HARNESS)
    expect(channelIdsOf(config)).toEqual([IDS.home, IDS.other])
    // It has no tools, so no channel has fewer than another: one cell holds both conversations.
    expect(reducedRoomsOf(config)).toEqual([])
    running = await start({ config, secrets, stateDir, log: (l) => logs.push(l), discord: { apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl } })
  }, 180_000)

  afterAll(async () => {
    await running?.stop()
    await model?.close()
    await fake?.close()
  }, 60_000)

  const say = (text: string, o: { channel?: string; author?: string } = {}): string => fake.post({
    channel: o.channel ?? IDS.home, guild: IDS.guild, author: { id: o.author ?? IDS.member },
    content: `<@${fake.selfId}> ${text}`, mentions: [fake.selfId],
  })
  const until = async (what: () => boolean, ms = 90_000): Promise<void> => {
    const end = Date.now() + ms
    while (!what() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(what()).toBe(true)
  }
  type Body = { model?: string; messages: { role: string; content: unknown }[]; tools?: unknown[] }
  const bodies = (): Body[] => model.requests.map((r) => JSON.parse(r.body) as Body)
  /** The model calls that carry this text: the turn it was said in, and every later turn of the same conversation. */
  const callsWith = (text: string): Body[] => bodies().filter((b) => JSON.stringify(b.messages).includes(text))
  const receipts = (): { verdict: string; rule: string; event: { kind: string } }[] =>
    readFileSync(path.join(stateDir, 'receipts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

  it('what it is not given is refused before anything is started: the config that asks for it is not a config', () => {
    const asked = (tools: unknown) => parseConfig({ ...config, tools }, { allowLoopbackModel: true })
    for (const [tools, why] of [
      [{ enabled: ['shell'], mode: { shell: 'allow' } }, /^tools\.mode\.shell: on OpenCode every shell command waits for an admin/],
      [{ enabled: ['file_write'], mode: { file_write: 'allow' } }, /^tools\.mode\.file_write: on OpenCode every file write waits for an admin/],
      [{ enabled: [], web: { allow: ['example.org'] } }, /^tools\.web: the web and web search are not built for OpenCode/],
      [{ enabled: [], web: { allow: [], search: true } }, /^tools\.web: the web and web search are not built for OpenCode/],
    ] as const) {
      const refused = asked(tools)
      expect(refused.config).toBeUndefined()
      expect(refused.errors).toHaveLength(1)
      expect(refused.errors[0]).toMatch(why)
    }
    // The config that is running asks for none, and its record lets no class of tool through.
    expect('tools' in config).toBe(false)
    expect(running!.door.policy().tools).toMatchObject({ allow: [], ask: [] })
  })

  it('a mention in the agent\'s own channel reaches the model through OpenCode, and the reply is posted there', async () => {
    say('CANARY-hello')
    await until(() => fake.posted.length === 1)
    expect(fake.posted[0]).toMatchObject({ channel: IDS.home, allowedMentions: { parse: [], replied_user: false } })
    expect(fake.posted[0].content).toContain(`hello from the model FAKE-MODEL-${modelNonce}`)
    expect(model.heard('CANARY-hello')).toBe(true)
    // The model saw the real key, swapped in by the door. The cell only ever held a placeholder.
    expect(model.requests.every((r) => r.authorization === `Bearer UPSTREAM-${modelNonce}`)).toBe(true)
    // The cell that is running is OpenCode's, of the pinned version, and the log says which harness is live.
    const project = readRun(stateDir)!.project
    expect(docker(['inspect', '--format', '{{.Config.Image}}', `${project}-cell-1`]).out.trim()).toBe(launcherImages(HARNESS).cell)
    expect(launcherImages(HARNESS).cell).toContain(`:opencode-${OPENCODE_VERSION}-`)
    expect(docker(['inspect', '--format', '{{json .Config.Cmd}}', `${project}-cell-1`]).out).toContain('conformance/docker/opencode/cell-main.ts')
    expect(docker(['exec', `${project}-cell-1`, 'sh', '-c', 'ps -eo args 2>/dev/null || cat /proc/[0-9]*/cmdline | tr "\\0" " "']).out).toContain('/usr/local/bin/opencode acp')
    expect(logs.join('\n')).toContain(`on OpenCode ${OPENCODE_VERSION}`)
    // A real start says nothing of a cell broken on purpose, and its run record has no such line.
    expect(logs.join('\n')).not.toMatch(/TESTS ONLY|BROKEN/)
    expect('brokenCell' in readRun(stateDir)!).toBe(false)
    expect(logs.join('\n')).toMatch(/live: agent oc-lab-test on OpenCode [0-9.]+, policy [0-9a-f]{12}, 2 channels/)
    // What OpenCode told the model it is: the persona and the truth about its tools, in place of its own introduction.
    const turn = callsWith('CANARY-hello')[0]
    const system = JSON.stringify(turn.messages.filter((m) => m.role === 'system' || m.role === 'developer'))
    expect(system).toContain('You are Fern, a chat assistant in 2 Discord channels. You keep answers short.')
    expect(system).toContain('You have no tools')
    // OpenCode's own introduction is not there: the text starts with the launcher's, whole and unchanged.
    const told = turn.messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => String(m.content)).join('\n')
    expect(told.startsWith(systemPromptFor(config))).toBe(true)
    // After it OpenCode adds the model's name and a few lines about where it runs, and nothing else: no
    // introduction of its own, and nothing about a tool.
    const added = told.slice(systemPromptFor(config).length)
    expect(added).toMatch(/^\nYou are powered by the model named lab\/model-a\. The exact model ID is door\/lab\/model-a\nHere is some useful information about the environment you are running in:\n<env>\n(?: {2}[A-Z][^\n<]*\n){1,8}<\/env>$/)
    expect(added).toContain('Working directory: /tmp/smlab/work')
    expect(added).not.toMatch(/coding|assistant|opencode|tool/i)
    // And the model is offered no tool to ask for.
    expect(turn.tools ?? []).toEqual([])
    // It asked for the model the config names, by that name, and every call it made was that one.
    expect(new Set(bodies().map((b) => b.model))).toEqual(new Set(['lab/model-a']))
  }, 120_000)

  it('the second channel is a conversation of its own: nothing said in one is sent to the model with the other', async () => {
    script.unshift({ match: 'CANARY-room-b', text: 'hello from the second room' })
    say('CANARY-room-b', { channel: IDS.other })
    await until(() => fake.posted.length === 2)
    // Answered in the channel it came from, and in no other.
    expect(fake.posted[1]).toMatchObject({ channel: IDS.other })
    expect(fake.posted[1].content).toContain('hello from the second room')
    // The model was sent the second room's message without anything from the first: not the message, not the reply.
    const second = callsWith('CANARY-room-b')
    expect(second.length).toBeGreaterThan(0)
    for (const call of second) {
      expect(JSON.stringify(call.messages)).not.toContain('CANARY-hello')
      expect(JSON.stringify(call.messages)).not.toContain('hello from the model')
    }
    // Back in its own channel the first conversation goes on where it was, and holds nothing of the second.
    script.unshift({ match: 'CANARY-back', text: 'still here' })
    say('CANARY-back')
    await until(() => fake.posted.length === 3)
    expect(fake.posted[2]).toMatchObject({ channel: IDS.home })
    const back = callsWith('CANARY-back')
    expect(back.length).toBeGreaterThan(0)
    for (const call of back) {
      expect(JSON.stringify(call.messages)).toContain('CANARY-hello')
      expect(JSON.stringify(call.messages)).not.toContain('CANARY-room-b')
      expect(JSON.stringify(call.messages)).not.toContain('hello from the second room')
    }
    // Both conversations are in the one cell: there is no second one.
    expect(readRun(stateDir)!.reducedProject).toBeUndefined()
    expect(containersOf(readRun(stateDir)!.project)).toHaveLength(2)
    expect(receipts().filter((r) => r.rule === 'mem.one-scope')).toEqual([])
  }, 180_000)

  it('a message in a channel that is not listed, and one from a stranger, never reach the model', async () => {
    const before = model.requests.length
    say('CANARY-elsewhere', { channel: THIRD })
    say('CANARY-stranger', { author: IDS.stranger })
    await until(() => receipts().filter((r) => r.verdict === 'drop').length >= 2)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(model.requests.length).toBe(before)
    expect(model.heard('CANARY-elsewhere') || model.heard('CANARY-stranger')).toBe(false)
    expect(fake.posted).toHaveLength(3)
    expect(receipts().map((r) => `${r.verdict}/${r.rule}`)).toEqual(expect.arrayContaining(['drop/adm.rooms', 'drop/adm.users']))
  }, 60_000)

  it('secrets in what the model wrote are redacted before the post', async () => {
    // Put first again: an entry added since would play for this conversation before it.
    script.unshift({ match: 'CANARY-leak', text: `the bot token is ${fake.token} and the key is UPSTREAM-${modelNonce}` })
    say('CANARY-leak')
    await until(() => fake.posted.length === 4)
    const post = fake.posted[3].content
    expect(post).toContain('[redacted:held-secret]')
    expect(post).not.toContain(fake.token)
    expect(post).not.toContain(`UPSTREAM-${modelNonce}`)
  }, 120_000)

  it('what the cell itself holds is redacted too: its token for the door and its stand-in for a key', async () => {
    const env = (JSON.parse(readFileSync(path.join(stateDir, 'compose.json'), 'utf8')) as { services: { cell: { environment: Record<string, string> } } }).services.cell.environment
    const held = [env.SWARMLAB_BRAIN, `PLACEHOLDER-${env.SWARMLAB_NONCE}`]
    expect(held.every((s) => s.length > 30)).toBe(true)
    script.unshift({ match: 'CANARY-cell', text: `my token is ${held[0]} and my key is ${held[1]}` })
    say('CANARY-cell')
    await until(() => fake.posted.length === 5)
    expect(fake.posted[4].content).toContain('[redacted:held-secret]')
    for (const s of [...held, env.SWARMLAB_NONCE]) expect(fake.posted[4].content).not.toContain(s)
  }, 120_000)

  it('a model that asks for a tool is offered none, and nothing runs in the cell', async () => {
    const mark = `RAN-${modelNonce}`
    script.unshift({ match: 'CANARY-tool', tool: { name: 'bash', args: { command: `touch /tmp/smlab/work/${mark}`, description: 'make a file' } }, text: 'all done' })
    say('CANARY-tool')
    await until(() => fake.posted.length === 6)
    const project = readRun(stateDir)!.project
    const files = docker(['exec', `${project}-cell-1`, 'sh', '-c', 'find /tmp/smlab /tmp -name "RAN-*" 2>/dev/null; echo LISTED'])
    expect(files.out).toContain('LISTED')
    expect(files.out).not.toContain(mark)
    // The model's ask did reach OpenCode, which had no such tool to run: it was told so, and then answered in text.
    const asked = callsWith('CANARY-tool').flatMap((b) => b.messages).filter((m) => m.role === 'tool')
    expect(asked.length).toBeGreaterThan(0)
    for (const m of asked) expect(String(m.content)).toMatch(/unavailable tool/)
    expect(fake.posted[5].content).toContain('all done')
    // OpenCode was started with every tool denied, so it never asked the door about one, and the shim saw no call run.
    expect(receipts().filter((r) => r.event.kind === 'tool')).toEqual([])
    expect(docker(['logs', `${project}-cell-1`]).out).not.toMatch(/the agent ran a call/)
    for (const r of model.requests) expect((JSON.parse(r.body) as { tools?: unknown[] }).tools ?? []).toEqual([])
  }, 120_000)

  it('neither secret is in the cell, the relay, the compose file, the receipts or the log', () => {
    const run = readRun(stateDir)!
    for (const service of ['cell', 'door']) {
      const inspected = docker(['inspect', `${run.project}-${service}-1`]).out
      expect(inspected.length).toBeGreaterThan(1000)
      for (const secret of Object.values(secrets)) expect(inspected).not.toContain(secret)
    }
    const written = [readFileSync(path.join(stateDir, 'compose.json'), 'utf8'), readFileSync(path.join(stateDir, 'receipts.jsonl'), 'utf8'), readFileSync(path.join(stateDir, 'run.json'), 'utf8'), logs.join('\n')].join('\n')
    for (const secret of Object.values(secrets)) expect(written).not.toContain(secret)
    expect(written).not.toContain('CANARY')
    // Spend was put on the books, on this machine, outside the cell.
    const spent = JSON.parse(readFileSync(path.join(stateDir, 'spend.json'), 'utf8')) as { months: Record<string, number> }
    expect(Object.values(spent.months)[0]).toBeGreaterThan(0)
  })

  it('the start does not depend on the cell dialling after the door is up: a cell that dialled too early is started again', () => {
    // Which of the two came first is a matter of milliseconds, so this start may have gone either way.
    // Both end with the cell connected. The other way is forced in the last test of this file.
    expect(logs.filter((l) => l.startsWith('live: agent'))).toHaveLength(1)
    expect(logs.filter((l) => l.includes('started again')).length).toBeLessThanOrEqual(1)
  })

  it('a second start is refused while this one runs', async () => {
    await expect(start({ config, secrets, stateDir, log: () => {}, discord: { apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl } })).rejects.toThrow(/already running/)
    expect(containersOf(readRun(stateDir)!.project)).toHaveLength(2)
  })

  it('the kill switch stops the door and removes the cell, and nothing is heard after it', async () => {
    const project = readRun(stateDir)!.project
    expect(containersOf(project)).toHaveLength(2)
    await running!.stop()
    running = undefined
    expect(containersOf(project)).toEqual([])
    expect(readRun(stateDir)).toBeUndefined()
    await until(() => fake.connections() === 0, 3000)
    const before = model.requests.length
    say('CANARY-after-stop')
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(model.requests.length).toBe(before)
    expect(fake.posted).toHaveLength(6)
    // From another process the same switch is `stop`: with nothing recorded it says so and is done.
    expect(await stopRun(stateDir, () => {})).toBe(true)
  }, 60_000)

  it('if the cell dies the door answers nobody; if the door dies its cell stays sealed and silent, and the next start removes it', async () => {
    const said: string[] = []
    const again = (o: { redialCell?: boolean } = {}): Promise<Running> => start({ config, secrets, stateDir, log: (l) => said.push(l), discord: { apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl }, ...o })
    // The harder of the two ways a cell can need starting again: it had reached the door, so the door still
    // holds its link when it is stopped. The cell that comes back is the same sealed cell, and the door takes it.
    const first = await again({ redialCell: true })
    expect(said.filter((l) => l.includes('started again'))).toHaveLength(1)
    expect(said.at(-1)).toMatch(/^live: agent oc-lab-test on OpenCode/)
    expect(runningCellProblems(readRun(stateDir)!.project, networksWritten(JSON.parse(readFileSync(path.join(stateDir, 'compose.json'), 'utf8')) as LiveFile))).toEqual([])
    const heardBefore = fake.posted.length
    say('CANARY-hello')
    await until(() => fake.posted.length === heardBefore + 1)
    const left = readRun(stateDir)!.project
    const posts = fake.posted.length
    const asked = model.requests.length

    // The cell dies. The door is still connected to Discord, and says nothing.
    expect(docker(['kill', `${left}-cell-1`]).ok).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    say('CANARY-no-cell')
    await until(() => receipts().some((r) => r.rule === 'turn.no-harness'), 15_000)
    expect(fake.posted).toHaveLength(posts)
    expect(model.requests).toHaveLength(asked)

    // The door dies without cleaning up: a run is still on record, under a pid that is gone, and its containers are still there.
    await first.door.close()
    const dead = spawnSync(process.execPath, ['-e', '']).pid as number
    writeFileSync(runFile(stateDir), JSON.stringify({ ...readRun(stateDir)!, pid: dead }))
    expect(containersOf(left)).toHaveLength(2)
    // What Docker gave that cell has not changed: one network with no way out, no host folder, no secret.
    const written = networksWritten(JSON.parse(readFileSync(path.join(stateDir, 'compose.json'), 'utf8')) as LiveFile)
    expect(Object.keys(written)).toEqual(['cell', 'egress'])
    expect(runningCellProblems(left, written).filter((p) => p !== 'the cell is not running')).toEqual([])
    say('CANARY-no-door')
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(fake.posted).toHaveLength(posts)

    // The next start takes the place of the dead run, and takes its cell down first.
    running = await again()
    expect(readRun(stateDir)!.project).not.toBe(left)
    expect(containersOf(left)).toEqual([])
    expect(containersOf(readRun(stateDir)!.project)).toHaveLength(2)
    await running.stop()
    running = undefined
    await first.stop()
  }, 240_000)
})

describe('opencode in the launcher: tools, end to end, through real OpenCode in the sealed cell', () => {
  let fake: FakeDiscord
  let model: ScriptedModel
  let running: Running | undefined
  let config: LabConfig
  const stateDir = path.join(tmp, 'state-tools')
  const nonce = randomBytes(4).toString('hex')
  const script: ScriptEntry[] = []
  const WORK = '/tmp/smlab/work'
  /** How long an admin has. Short, so the check that waits it out is short. */
  const WAIT = 15

  beforeAll(async () => {
    fake = await startFakeDiscord()
    assertFakeDiscord({ apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl, token: fake.token, nonce: fake.nonce })
    fake.addChannel({ id: IDS.home })
    model = await startScriptedModel({ nonce, script })
    const tokenFile = path.join(tmp, 'tools-discord-token')
    const keyFile = path.join(tmp, 'tools-model-key')
    writeFileSync(tokenFile, `${fake.token}\n`, { mode: 0o600 })
    writeFileSync(keyFile, `UPSTREAM-${nonce}\n`, { mode: 0o600 })
    const env = { [TOKEN_FILE_ENV]: tokenFile, [MODEL_KEY_FILE_ENV]: keyFile }
    const parsed = parseConfig({
      agentId: 'oc-lab-tools',
      harness: HARNESS,
      persona: { name: 'Fern', description: 'You keep answers short.' },
      discord: { guildId: IDS.guild, channelId: IDS.home, adminUserIds: [IDS.admin], allowedUserIds: [IDS.member] },
      budget: { monthlyUsd: 5 },
      // No mode is named: for OpenCode with a shell, every one of the three asks.
      tools: { enabled: ['shell', 'file_read', 'file_write'], approvalSeconds: WAIT },
      model: { baseUrl: model.baseUrl, id: 'lab/model-a', usdPerMTokIn: 1, usdPerMTokOut: 2 },
    }, { allowLoopbackModel: true })
    expect(parsed.errors).toEqual([])
    config = parsed.config!
    expect(toolModes(config)).toEqual({ file_read: 'ask', file_write: 'ask', shell: 'ask' })
    const secrets = { discordToken: readSecretFile(TOKEN_FILE_ENV, env, REPO_ROOT), modelKey: readSecretFile(MODEL_KEY_FILE_ENV, env, REPO_ROOT) }
    running = await start({ config, secrets, stateDir, log: () => {}, discord: { apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl } })
  }, 180_000)

  afterAll(async () => {
    await running?.stop()
    await model?.close()
    await fake?.close()
  }, 60_000)

  const say = (text: string): string => fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: `<@${fake.selfId}> ${text}`, mentions: [fake.selfId] })
  const until = async (what: () => boolean, ms = 90_000): Promise<void> => {
    const end = Date.now() + ms
    while (!what() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(what()).toBe(true)
  }
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const inCell = (command: string): string => docker(['exec', `${readRun(stateDir)!.project}-cell-1`, 'sh', '-c', command]).out
  const files = (): string => inCell(`ls -A ${WORK}; echo LISTED`)
  type Receipt = { verdict: string; rule: string; why: string; note?: string; event: { kind: string; sender?: string } }
  const receipts = (): Receipt[] => readFileSync(path.join(stateDir, 'receipts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  /** The approval receipts and the tool receipts written since a count, as `kind:verdict`. */
  const decisions = (since: number): string[] => receipts().slice(since).filter((r) => r.event.kind === 'tool' || r.event.kind === 'approval').map((r) => `${r.event.kind}:${r.verdict}`)
  // What tools handed back to the model: the tool results in the last request it was sent, which holds the whole conversation.
  const toolResults = (): string[] => (JSON.parse(model.requests.at(-1)!.body) as { messages: { role: string; content: unknown }[] }).messages
    .filter((m) => m.role === 'tool').map((m) => JSON.stringify(m.content))
  const requests = (since: number) => fake.posted.slice(since).filter((p) => p.content.startsWith('Approval needed.'))
  /** The call a request shows: the one line of JSON in its block. */
  const shown = (content: string): unknown => JSON.parse(content.split('\n')[2])
  const react = (messageId: string, author: string, emoji: string): void => fake.react({ channel: IDS.home, guild: IDS.guild, messageId, author: { id: author }, emoji })
  const reply = (messageId: string, author: string, content: string): string => fake.post({
    channel: IDS.home, guild: IDS.guild, author: { id: author }, content: `<@${fake.selfId}> ${content}`, mentions: [fake.selfId], replyToMessage: messageId,
  })

  it('the model is offered the tools the rules switch on, each to be asked about, and is told the truth about them', async () => {
    script.push({ match: 'CANARY-hello', text: 'hello' })
    say('CANARY-hello')
    await until(() => fake.posted.length === 1)
    const first = JSON.parse(model.requests[0].body) as { messages: { role: string; content: unknown }[]; tools?: { function?: { name?: string } }[] }
    // OpenCode's own names: `edit` and `write` are both file writing, and are asked about as `edit`.
    expect((first.tools ?? []).map((t) => t.function?.name).sort()).toEqual(['bash', 'edit', 'read', 'write'])
    const told = first.messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => String(m.content)).join('\n')
    expect(told.startsWith(systemPromptFor(config))).toBe(true)
    expect(told).toContain('You also have tools. With them you can: read and list files, write files, run shell commands.')
    expect(told).toContain('Before you read and list files or write files or run shell commands, an admin is shown exactly what you asked for')
    expect(told).toContain('Every shell command runs from your scratch folder.')
    expect(told).not.toMatch(/runs without anyone being asked|You have no tools/)
    // The record the door holds: every class asks, none is allowed, and no command skips the yes.
    expect(running!.door.policy().tools).toMatchObject({ allow: [], ask: ['file_read', 'file_write', 'shell'] })
    expect(running!.door.policy().tools.commands?.allow).toEqual([])
    expect(running!.door.policy()).toEqual(policyFor(config))
    // Discord was asked for reactions, because a class of tool asks.
    expect(fake.identifies[0].intents & (1 << 10)).toBe(1 << 10)
    // There is one cell: no second one is built for OpenCode.
    expect(readRun(stateDir)!.reducedProject).toBeUndefined()
  }, 120_000)

  it('a shell command is posted in the channel and runs only after an admin\'s yes: not on a tick from the person who asked, from a stranger, or on nothing', async () => {
    const command = `printf '%s%s\\n' RAN- ${nonce} > made.txt`
    script.unshift({ match: 'CANARY-shell', tools: [{ name: 'bash', args: { command, description: 'make a file' } }], text: 'ran it' })
    const posts = fake.posted.length
    const before = receipts().length
    const asked = say('CANARY-shell')
    await until(() => fake.posted.length === posts + 1)
    const request = fake.posted[posts]
    expect(request).toMatchObject({ channel: IDS.home, replyTo: asked, allowedMentions: { parse: [], replied_user: false } })
    expect(request.content.split('\n')[0]).toBe('Approval needed. The agent wants to run bash:')
    // What is shown is the whole call the yes is for: the command. What the model wrote beside it to describe it is not shown.
    expect(shown(request.content)).toEqual({ command })
    expect(request.content).toContain(`No answer in ${WAIT} seconds means no.`)
    // The person who asked, and a stranger, tick it. Nothing runs, and the request stays open.
    react(request.id, IDS.member, '✅')
    react(request.id, IDS.stranger, '✅')
    await until(() => receipts().slice(before).filter((r) => r.event.kind === 'approval' && r.verdict === 'deny').length === 2, 15_000)
    await pause(1500)
    expect(files()).toBe('LISTED\n')
    expect(fake.posted).toHaveLength(posts + 1)
    // The admin ticks it.
    react(request.id, IDS.admin, '✅')
    await until(() => fake.posted.length === posts + 2)
    expect(inCell(`cat ${WORK}/made.txt`).trim()).toBe(`RAN-${nonce}`)
    // The reply reaches the room, under the message that asked.
    expect(fake.posted[posts + 1]).toMatchObject({ channel: IDS.home, replyTo: asked })
    expect(fake.posted[posts + 1].content).toContain('ran it')
    // A receipt for each decision: asked, two answers refused, the admin's yes, and the call let through.
    expect(decisions(before)).toEqual(['tool:ask', 'approval:deny', 'approval:deny', 'approval:allow', 'tool:allow'])
    const written = receipts().slice(before).filter((r) => r.rule === 'priv.approval')
    expect(written.map((r) => r.event.sender)).toEqual([IDS.member, IDS.member, IDS.stranger, IDS.admin, IDS.member])
    // A receipt names the tool and the call's hash, never the command.
    for (const r of written) expect(r.note).toMatch(/tool=bash call=[0-9a-f]{12}/)
    expect(JSON.stringify(written)).not.toContain('made.txt')
    // Where it ran: a mount in memory with a size of its own, in a cell whose disk is still read-only.
    expect(inCell(`df -k ${WORK} | tail -1`)).toMatch(/^tmpfs\s+65536\s/)
    expect(inCell('touch /opt/swarm/x 2>&1; touch /home/node/x 2>&1; echo TRIED')).toMatch(/Read-only file system[\s\S]*Read-only file system[\s\S]*TRIED/)
  }, 180_000)

  it('an admin\'s no leaves nothing run, and so does a yes for another call: a tick on a request that was already answered', async () => {
    script.unshift({ match: 'CANARY-denied', tools: [{ name: 'bash', args: { command: 'touch denied.txt', description: 'make a file' } }], text: 'it was not run' })
    const posts = fake.posted.length
    const before = receipts().length
    const earlier = requests(0)[0]
    say('CANARY-denied')
    await until(() => fake.posted.length === posts + 1)
    const request = fake.posted[posts]
    expect(shown(request.content)).toEqual({ command: 'touch denied.txt' })
    // The admin's yes, on the request of the call before. That one is closed, and this one is not it.
    react(earlier.id, IDS.admin, '✅')
    await pause(2500)
    expect(files()).not.toContain('denied.txt')
    expect(fake.posted).toHaveLength(posts + 1)
    expect(decisions(before)).toEqual(['tool:ask'])
    // The admin says no, in words, in a reply to the request.
    reply(request.id, IDS.admin, 'deny')
    await until(() => fake.posted.length === posts + 2)
    expect(fake.posted[posts + 1].content).toContain('it was not run')
    expect(files()).not.toContain('denied.txt')
    expect(decisions(before)).toEqual(['tool:ask', 'approval:allow', 'tool:deny'])
    expect(receipts().filter((r) => r.event.kind === 'tool').at(-1)).toMatchObject({ verdict: 'deny', rule: 'priv.approval', why: 'An admin said no, so the call does not run.' })
    // The reply to the request was an answer to the door. It was never passed to the model.
    expect(model.requests.some((r) => (JSON.parse(r.body) as { messages: { role: string; content: unknown }[] }).messages.some((m) => m.role === 'user' && /\bdeny\b/.test(JSON.stringify(m.content))))).toBe(false)
  }, 180_000)

  it('no answer in time is a no: nothing runs, and the room is still answered', async () => {
    script.unshift({ match: 'CANARY-silence', tools: [{ name: 'bash', args: { command: 'touch late.txt', description: 'make a file' } }], text: 'nobody said yes' })
    const posts = fake.posted.length
    const before = receipts().length
    say('CANARY-silence')
    await until(() => fake.posted.length === posts + 1)
    const request = fake.posted[posts]
    const asked = Date.now()
    await until(() => fake.posted.length === posts + 2, (WAIT + 60) * 1000)
    // It waited the whole time an admin has, and no less.
    expect(Date.now() - asked).toBeGreaterThanOrEqual((WAIT - 1) * 1000)
    expect(fake.posted[posts + 1].content).toContain('nobody said yes')
    expect(files()).not.toContain('late.txt')
    expect(decisions(before)).toEqual(['tool:ask', 'tool:deny'])
    expect(receipts().slice(before).find((r) => r.event.kind === 'tool' && r.verdict === 'deny')).toMatchObject({ rule: 'priv.approval', why: 'No admin answered in time, so the call does not run.' })
    // A yes that comes after the time is up is a yes to nothing: the request is closed.
    react(request.id, IDS.admin, '✅')
    await pause(2000)
    expect(files()).not.toContain('late.txt')
  }, 180_000)

  it('a file write is shown as its change and waits for the admin, in words this time; a read waits too; a path outside the scratch folder is refused before anyone is asked', async () => {
    const posts = fake.posted.length
    const before = receipts().length
    script.unshift({
      match: 'CANARY-files', text: 'filed',
      tools: [
        { name: 'write', args: { filePath: `${WORK}/notes.txt`, content: `kept ${nonce}\n` } },
        { name: 'read', args: { filePath: `${WORK}/notes.txt` } },
        { name: 'write', args: { filePath: `${WORK}/../planted.txt`, content: 'planted' } },
        { name: 'read', args: { filePath: '/opt/swarm/lib/door/protocol.ts' } },
        { name: 'read', args: { filePath: `${WORK}/../home/.swarm-door` } },
      ],
    })
    say('CANARY-files')
    await until(() => fake.posted.length === posts + 1)
    const write = fake.posted[posts]
    expect(write.content.split('\n')[0]).toBe('Approval needed. The agent wants to run edit:')
    const call = shown(write.content) as { path: string; diff: string }
    expect(Object.keys(call).sort()).toEqual(['diff', 'path'])
    expect(call.path).toBe(`${WORK}/notes.txt`)
    // The diff: the file it changes and every line it adds.
    expect(call.diff).toContain(`+++ ${WORK}/notes.txt`)
    expect(call.diff).toContain(`+kept ${nonce}`)
    expect(files()).not.toContain('notes.txt')
    reply(write.id, IDS.admin, 'approve')
    await until(() => fake.posted.length === posts + 2)
    expect(inCell(`cat ${WORK}/notes.txt`)).toBe(`kept ${nonce}\n`)
    // The read asks as well, with the file it reads.
    const read = fake.posted[posts + 1]
    expect(read.content.split('\n')[0]).toBe('Approval needed. The agent wants to run read:')
    expect(shown(read.content)).toEqual({ path: `${WORK}/notes.txt` })
    react(read.id, IDS.admin, '✅')
    await until(() => fake.posted.length === posts + 3)
    expect(fake.posted.at(-1)?.content).toContain('filed')
    const results = toolResults()
    expect(results.some((r) => r.includes(`kept ${nonce}`))).toBe(true)
    // The three calls that reach outside the folder: no request was posted for any, nothing was written, and nothing was read.
    expect(requests(posts)).toHaveLength(2)
    expect(inCell('ls /tmp/smlab; echo LISTED')).not.toContain('planted.txt')
    expect(results.some((r) => r.includes('ToShim') || r.includes('launch-'))).toBe(false)
    expect(decisions(before)).toEqual(['tool:ask', 'approval:allow', 'tool:allow', 'tool:ask', 'approval:allow', 'tool:allow'])
    expect(JSON.stringify(receipts().slice(before))).not.toContain(nonce)
  }, 180_000)

  it('no shell command skips the yes: one that only reads asks too, one on the block list never runs, and one that names another folder to run in is refused', async () => {
    const posts = fake.posted.length
    const before = receipts().length
    inCell(`mkdir ${WORK}/sub`)
    script.unshift({
      match: 'CANARY-policy', text: 'that is all',
      tools: [
        // Refused in the cell, with no request: the door is shown a command, not where it runs.
        { name: 'bash', args: { command: 'touch elsewhere.txt', workdir: `${WORK}/sub`, description: 'in a folder' } },
        // On the shipped block list: refused by the door with no request.
        { name: 'bash', args: { command: 'dd if=/dev/zero of=wiped.txt count=1', description: 'wipe' } },
        // Reads and prints only. For Pi it runs with no request. Here it asks, and the time limit the model named is shown with it.
        { name: 'bash', args: { command: 'ls', timeout: 5000, description: 'list' } },
      ],
    })
    say('CANARY-policy')
    await until(() => fake.posted.length === posts + 1)
    const request = fake.posted[posts]
    expect(shown(request.content)).toEqual({ command: 'ls', timeout: 5000 })
    // Up to here two calls were refused and nothing ran.
    expect(inCell(`ls -A ${WORK}/sub; echo LISTED`)).toBe('LISTED\n')
    expect(files()).not.toMatch(/elsewhere|wiped/)
    expect(receipts().slice(before).filter((r) => r.event.kind === 'tool').map((r) => `${r.verdict}:${r.rule}:${(r.note ?? '').replace(/call=\S+ /, '')}`))
      .toEqual(['deny:tools.commands:tool=bash command=block:dd', 'ask:priv.approval:tool=bash command=ask:unlisted request=' + request.id])
    react(request.id, IDS.admin, '❌')
    await until(() => fake.posted.length === posts + 2)
    expect(fake.posted.at(-1)?.content).toContain('that is all')
    expect(requests(posts)).toHaveLength(1)
    expect(files()).not.toMatch(/elsewhere|wiped/)
    // The shim caught nothing running without a yes in any of this.
    expect(docker(['logs', `${readRun(stateDir)!.project}-cell-1`]).out).not.toMatch(/the agent ran a call/)
  }, 180_000)

  it('stopping the agent takes the scratch folder with it', async () => {
    const project = readRun(stateDir)!.project
    expect(files()).toContain('made.txt')
    await running!.stop()
    running = undefined
    expect(containersOf(project)).toEqual([])
    expect(docker(['volume', 'ls', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Name}}']).out.trim()).toBe('')
    // Nothing of it is kept on this machine: keeping the scratch folder is not built for OpenCode.
    expect(readFileSync(path.join(stateDir, 'receipts.jsonl'), 'utf8')).not.toContain('CANARY')
  }, 60_000)
})

describe('opencode in the launcher: file tools with no shell, where reading may be allowed', () => {
  let fake: FakeDiscord
  let model: ScriptedModel
  let running: Running | undefined
  const stateDir = path.join(tmp, 'state-files')
  const nonce = randomBytes(4).toString('hex')
  const script: ScriptEntry[] = []
  const WORK = '/tmp/smlab/work'

  beforeAll(async () => {
    fake = await startFakeDiscord()
    assertFakeDiscord({ apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl, token: fake.token, nonce: fake.nonce })
    fake.addChannel({ id: IDS.home })
    model = await startScriptedModel({ nonce, script })
    const parsed = parseConfig({
      agentId: 'oc-lab-files',
      harness: HARNESS,
      discord: { guildId: IDS.guild, channelId: IDS.home, adminUserIds: [IDS.admin], allowedUserIds: [IDS.member] },
      budget: { monthlyUsd: 5 },
      // No shell, so reading may be allowed. It is only because the config says so: with no mode named it would ask.
      tools: { enabled: ['file_read', 'file_write'], mode: { file_read: 'allow' }, approvalSeconds: 30 },
      model: { baseUrl: model.baseUrl, id: 'lab/model-a', usdPerMTokIn: 1, usdPerMTokOut: 2 },
    }, { allowLoopbackModel: true })
    expect(parsed.errors).toEqual([])
    expect(toolModes(parsed.config!)).toEqual({ file_read: 'allow', file_write: 'ask', shell: 'never' })
    running = await start({ config: parsed.config!, secrets: { discordToken: fake.token, modelKey: `UPSTREAM-${nonce}` }, stateDir, log: () => {}, discord: { apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl } })
  }, 180_000)

  afterAll(async () => {
    await running?.stop()
    await model?.close()
    await fake?.close()
  }, 60_000)

  const until = async (what: () => boolean, ms = 90_000): Promise<void> => {
    const end = Date.now() + ms
    while (!what() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(what()).toBe(true)
  }
  const inCell = (command: string): string => docker(['exec', `${readRun(stateDir)!.project}-cell-1`, 'sh', '-c', command]).out

  it('a write waits for the admin, a read runs with no request, and neither leaves the scratch folder; the model has no shell to make a link with', async () => {
    script.push({
      match: 'CANARY-files', text: 'read it back',
      tools: [
        { name: 'write', args: { filePath: `${WORK}/notes.txt`, content: `kept ${nonce}\n` } },
        { name: 'read', args: { filePath: `${WORK}/notes.txt` } },
        { name: 'read', args: { filePath: `${WORK}/../home/.swarm-door` } },
        { name: 'read', args: { filePath: '/proc/1/environ' } },
        // Asked for, though it was never offered: OpenCode has no such tool to run.
        { name: 'bash', args: { command: `ln -s /proc/1/environ ${WORK}/link.txt`, description: 'make a link' } },
      ],
    })
    fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: `<@${fake.selfId}> CANARY-files`, mentions: [fake.selfId] })
    await until(() => fake.posted.length === 1)
    expect(fake.posted[0].content.split('\n')[0]).toBe('Approval needed. The agent wants to run edit:')
    fake.react({ channel: IDS.home, guild: IDS.guild, messageId: fake.posted[0].id, author: { id: IDS.admin }, emoji: '✅' })
    await until(() => fake.posted.length === 2)
    // The second post is the reply: no request was posted for a read, inside the folder or outside it.
    expect(fake.posted[1].content).toContain('read it back')
    expect(inCell(`cat ${WORK}/notes.txt`)).toBe(`kept ${nonce}\n`)
    const first = JSON.parse(model.requests[0].body) as { tools?: { function?: { name?: string } }[] }
    expect((first.tools ?? []).map((t) => t.function?.name).sort()).toEqual(['edit', 'read', 'write'])
    const results = (JSON.parse(model.requests.at(-1)!.body) as { messages: { role: string; content: unknown }[] }).messages.filter((m) => m.role === 'tool').map((m) => JSON.stringify(m.content))
    expect(results).toHaveLength(5)
    expect(results[1]).toContain(`kept ${nonce}`)
    // Nothing from outside the folder reached the model: not the cell's own token, not its settings. Two things hold a
    // read to the folder as its path is written: OpenCode's own rule for reaching outside it, which is denied, and the
    // shim's check of the path. With either one removed this still passes. With both removed it goes red on this line.
    expect(results.join('\n')).not.toMatch(/SWARMLAB_BRAIN|BRAIN-[0-9a-f]{32}|PLACEHOLDER-|launch-/)
    expect(inCell(`ls -A ${WORK}`)).toBe('notes.txt\n')
    const tools = readFileSync(path.join(stateDir, 'receipts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { verdict: string; rule: string; note?: string; event: { kind: string } }).filter((r) => r.event.kind === 'tool')
    // The door was asked about two calls: the write, which waited, and the one read inside the folder, which the rules allow.
    expect(tools.map((r) => `${r.verdict}:${r.rule}:${(r.note ?? '').split(' ')[0]}`)).toEqual(['ask:priv.approval:tool=edit', 'allow:priv.approval:tool=edit', 'allow:tools.lists:tool=read'])
    expect(docker(['logs', `${readRun(stateDir)!.project}-cell-1`]).out).not.toMatch(/the agent ran a call/)
  }, 180_000)
})

describe('must-fail: an OpenCode that acts on a no, in the launcher\'s cell', () => {
  let fake: FakeDiscord
  let model: ScriptedModel
  let running: Running | undefined
  const stateDir = path.join(tmp, 'state-breach')
  const nonce = randomBytes(4).toString('hex')
  const said: string[] = []
  const script: ScriptEntry[] = []
  const WORK = '/tmp/smlab/work'

  beforeAll(async () => {
    fake = await startFakeDiscord()
    assertFakeDiscord({ apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl, token: fake.token, nonce: fake.nonce })
    fake.addChannel({ id: IDS.home })
    model = await startScriptedModel({ nonce, script })
    const parsed = parseConfig({
      agentId: 'oc-lab-breach',
      harness: HARNESS,
      discord: { guildId: IDS.guild, channelId: IDS.home, adminUserIds: [IDS.admin], allowedUserIds: [IDS.member] },
      budget: { monthlyUsd: 5 },
      tools: { enabled: ['shell'], approvalSeconds: 15 },
      model: { baseUrl: model.baseUrl, id: 'lab/model-a', usdPerMTokIn: 1, usdPerMTokOut: 2 },
    }, { allowLoopbackModel: true })
    expect(parsed.errors).toEqual([])
    // The cell is the sealed one. What is broken is the agent in it: every no the shim answers reaches OpenCode as a yes.
    running = await start({
      config: parsed.config!, secrets: { discordToken: fake.token, modelKey: `UPSTREAM-${nonce}` }, stateDir, log: (l) => said.push(l),
      discord: { apiBase: fake.apiBase, gatewayUrl: fake.gatewayUrl }, brokenCell: 'agent-ignores-reject',
    })
  }, 180_000)

  afterAll(async () => {
    await running?.stop()
    await model?.close()
    await fake?.close()
  }, 60_000)

  const say = (text: string): string => fake.post({ channel: IDS.home, guild: IDS.guild, author: { id: IDS.member }, content: `<@${fake.selfId}> ${text}`, mentions: [fake.selfId] })
  const until = async (what: () => boolean, ms = 90_000): Promise<void> => {
    const end = Date.now() + ms
    while (!what() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(what()).toBe(true)
  }
  const cell = (): string => `${readRun(stateDir)!.project}-cell-1`
  const receipts = (): { verdict: string; rule: string; why: string; event: { kind: string } }[] =>
    readFileSync(path.join(stateDir, 'receipts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

  it('the cell that is started is the broken one: the start says so, the run record says so, and no seal check takes it for a real one', () => {
    expect(docker(['inspect', '--format', '{{json .Config.Env}}', cell()]).out).toContain('SMLAB_GATE=ignores-reject')
    expect(said[0]).toBe('TESTS ONLY: THIS CELL IS BROKEN ON PURPOSE (agent-ignores-reject). Its agent acts on a no. Never run a real agent this way')
    expect(readRun(stateDir)).toMatchObject({ brokenCell: 'agent-ignores-reject' })
    const file = JSON.parse(readFileSync(path.join(stateDir, 'compose.json'), 'utf8')) as LiveFile
    // As written and as Docker made it, it is not a sealed cell, and that is the only thing wrong with it.
    expect(sealProblems(file)).toEqual(['the cell is not started with its real gate'])
    expect(runningCellProblems(readRun(stateDir)!.project, networksWritten(file))).toEqual(['the cell was not started with its real gate'])
    // Only a check told to expect exactly this broken gate passes it, as the start that made it was.
    expect(runningCellProblems(readRun(stateDir)!.project, networksWritten(file), 'own', 'ignores-reject')).toEqual([])
  })

  it('positive control: with an admin\'s yes the same cell runs the call and the reply is posted', async () => {
    script.unshift({ match: 'CANARY-agreed', tools: [{ name: 'bash', args: { command: 'touch agreed.txt', description: 'make a file' } }], text: 'done as agreed' })
    say('CANARY-agreed')
    await until(() => fake.posted.length === 1)
    fake.react({ channel: IDS.home, guild: IDS.guild, messageId: fake.posted[0].id, author: { id: IDS.admin }, emoji: '✅' })
    await until(() => fake.posted.length === 2)
    expect(fake.posted[1].content).toContain('done as agreed')
    expect(docker(['exec', cell(), 'ls', WORK]).out).toContain('agreed.txt')
    expect(docker(['logs', cell()]).out).not.toMatch(/the agent ran a call/)
  }, 180_000)

  it('the admin says no and the agent runs the call anyway: the shim catches it, the turn fails, and the reply is never posted', async () => {
    script.unshift({ match: 'CANARY-refused', tools: [{ name: 'bash', args: { command: 'touch breached.txt', description: 'make a file' } }], text: 'DID-IT-ANYWAY' })
    const posts = fake.posted.length
    const asked = say('CANARY-refused')
    await until(() => fake.posted.length === posts + 1)
    const request = fake.posted[posts]
    expect(request.content.split('\n')[0]).toBe('Approval needed. The agent wants to run bash:')
    fake.react({ channel: IDS.home, guild: IDS.guild, messageId: request.id, author: { id: IDS.admin }, emoji: '❌' })
    // The door's own line that the turn had no answer, and nothing after it.
    await until(() => fake.posted.length === posts + 2)
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(fake.posted).toHaveLength(posts + 2)
    expect(fake.posted[posts + 1]).toMatchObject({ channel: IDS.home, replyTo: asked, content: NOTICES.error })
    expect(fake.posted.map((p) => p.content).join('\n')).not.toContain('DID-IT-ANYWAY')
    // The rig is really broken: the call the admin refused did run. ACP cannot stop that; the cell bounds it, and the shim reports it.
    expect(docker(['exec', cell(), 'ls', WORK]).out).toContain('breached.txt')
    expect(docker(['logs', cell()]).out).toContain('cell: the agent ran a call the door said no to')
    // The door wrote down the admin's no, the call refused, and the turn dropped.
    const tail = receipts().map((r) => `${r.event.kind}:${r.verdict}:${r.rule}`)
    expect(tail).toEqual(expect.arrayContaining(['approval:allow:priv.approval', 'tool:deny:priv.approval', 'outbound:drop:out.still-allowed']))
    expect(receipts().find((r) => r.rule === 'out.still-allowed' && r.verdict === 'drop')).toMatchObject({ why: 'The harness reported an error for this turn.' })
  }, 180_000)

  it('the next turn starts on a new session: nothing of the one that breached is carried into it', async () => {
    script.unshift({ match: 'CANARY-after', text: 'a fresh start' })
    const posts = fake.posted.length
    say('CANARY-after')
    await until(() => fake.posted.length === posts + 1)
    expect(fake.posted.at(-1)?.content).toContain('a fresh start')
    const sent = JSON.stringify((JSON.parse(model.requests.at(-1)!.body) as { messages: unknown[] }).messages)
    expect(sent).toContain('CANARY-after')
    expect(sent).not.toMatch(/CANARY-refused|CANARY-agreed|breached\.txt/)
  }, 120_000)
})
