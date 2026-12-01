// @vitest-environment node
//
// The launcher with the harness as a setting. A config that names none is
// Pi, exactly as before: the same config, the same images, the same cell.
// Naming Letta Code or OpenCode picks its shim, its cell image and what it
// declares about itself. Needs no Docker.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { labSubnetBase, pickSubnets } from '../../../../conformance/docker/subnets.ts'
import { LETTA_CODE_VERSION } from '../../../runtimes/letta-code/caps.ts'
import { OPENCODE_VERSION } from '../../../runtimes/opencode/caps.ts'
import { openCodeConfig, openCodePermission, openCodeSystemPromptProblem } from '../../../runtimes/opencode/shim.ts'
import { PI_CAPS, PI_VERSION } from '../../../runtimes/pi/caps.ts'
import { lettaCodeArgs, lettaCodeSystemPromptProblem } from '../../../runtimes/letta-code/shim.ts'
import { CELL_ENV, buildHint, launcherImages, renderCell, sealProblems, type CellOptions } from '../cell.ts'
import { harnessLines, harnessOf, parseConfig, policyFor, reducedRoomsOf, systemPromptFor } from '../config.ts'
import { fitProblems } from '../../../core/policy/fit.ts'
import { harnessFacts, isLauncherHarness, LAUNCHER_HARNESSES } from '../harnesses.ts'

const good = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  agentId: 'lab-agent',
  discord: { guildId: '700000000000000001', channelId: '710000000000000001', adminUserIds: ['800000000000000001'] },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 5 },
  ...extra,
})

const cellNonce = '0123456789abcdef'.repeat(2)
const [cellBlock, egressBlock, outsideBlock] = pickSubnets(3, [], labSubnetBase(), 0)
const options: CellOptions = {
  nonce: '0badf00d', cellNonce, brainToken: `BRAIN-${cellNonce}-0123456789abcdef`, brainPort: 50001, routePort: 50002,
  model: 'lab/model', systemPrompt: 'You are Fern. You have no tools.', subnets: { cell: cellBlock, egress: egressBlock, outside: outsideBlock },
}

describe('the harness is a setting of the config', () => {
  it('a config that names no harness is Pi, and is read exactly as it was before the setting existed', () => {
    const { config, errors } = parseConfig(good())
    expect(errors).toEqual([])
    expect(harnessOf(config!)).toBe('pi')
    expect('harness' in config!).toBe(false)
    // Naming Pi is the same as naming nothing: the same config, so the same policy and the same rendered files.
    const named = parseConfig(good({ harness: 'pi' }))
    expect(named.errors).toEqual([])
    expect(named.config).toEqual(config)
    expect(policyFor(named.config!).hash).toBe(policyFor(config!).hash)
  })

  it('Letta Code and OpenCode can be named, and nothing else can', () => {
    const { config, errors } = parseConfig(good({ harness: 'letta-code' }))
    expect(errors).toEqual([])
    expect(config!.harness).toBe('letta-code')
    expect(harnessOf(config!)).toBe('letta-code')
    const oc = parseConfig(good({ harness: 'opencode' }))
    expect(oc.errors).toEqual([])
    expect(oc.config!.harness).toBe('opencode')
    expect(harnessOf(oc.config!)).toBe('opencode')
    for (const bad of ['hermes', 'claude-sdk', 'OpenCode', 'Pi', '', 7, null, ['pi']]) {
      const refused = parseConfig(good({ harness: bad }))
      expect(refused.config, String(bad)).toBeUndefined()
      expect(refused.errors.join('\n')).toMatch(/harness: must be one of pi, letta-code, opencode/)
    }
    expect(LAUNCHER_HARNESSES).toEqual(['pi', 'letta-code', 'opencode'])
    expect([isLauncherHarness('letta-code'), isLauncherHarness('opencode'), isLauncherHarness('hermes'), isLauncherHarness(undefined)]).toEqual([true, true, false, false])
  })

  it('the harness does not change who is heard: the same rules give the same policy', () => {
    const pi = policyFor(parseConfig(good()).config!)
    const lc = policyFor(parseConfig(good({ harness: 'letta-code' })).config!)
    expect(lc).toEqual(pi)
    expect(policyFor(parseConfig(good({ harness: 'opencode' })).config!)).toEqual(pi)
  })
})

describe('what each harness is, from what its shim declares', () => {
  it('the pinned version and the label are the shim\'s own', () => {
    expect(harnessFacts('pi')).toMatchObject({ label: 'Pi', version: PI_VERSION, oneRoomOnly: false })
    expect(harnessFacts('letta-code')).toMatchObject({ label: 'Letta Code', version: LETTA_CODE_VERSION, oneRoomOnly: true })
    expect(harnessFacts('opencode')).toMatchObject({ harness: 'opencode', label: 'OpenCode', version: OPENCODE_VERSION, oneRoomOnly: false })
    // Its facts are its own shim's, not Pi's under another name.
    expect(harnessFacts('opencode').caps.harness).toBe('opencode')
    expect(harnessFacts('opencode').caps).not.toBe(PI_CAPS)
  })

  it('Letta Code\'s one-room limit is said plainly, and Pi is not said to have it', () => {
    expect(harnessFacts('letta-code').limits.join('\n')).toMatch(/One room only\. It keeps one memory for the whole agent/)
    expect(harnessFacts('pi').limits.join('\n')).not.toMatch(/One room only/)
    expect(harnessFacts('pi').limits.join('\n')).toMatch(/keeps no memory of its own/)
    for (const h of LAUNCHER_HARNESSES) expect(harnessFacts(h).limits.join('\n')).toMatch(/No tools/)
  })

  it('OpenCode is said to keep no memory, to have tools only when its rules switch one on, and is not said to have one room only', () => {
    expect(harnessFacts('opencode').limits).toEqual([
      'It keeps no memory of its own. It remembers a conversation only until it is restarted.',
      'No tools unless its rules switch one on: a shell, reading files and writing files, inside its sealed cell. Every shell command and every file write waits for an admin.',
      'A shell command\'s time and output limits are OpenCode\'s own.',
      'No web and no search. No tools for an agent with a channel that hears anyone, or one with fewer tools.',
      'No direct messages.',
    ])
    expect(harnessFacts('opencode').limits.join('\n')).not.toMatch(/One room only/)
    // Pi's line says a tool waits for an admin only for the shell. OpenCode's is its own, and Letta Code's says none.
    expect(harnessFacts('opencode').limits).not.toContain(harnessFacts('pi').limits[1])
    expect(harnessFacts('letta-code').limits.join('\n')).not.toMatch(/unless its rules switch one on/)
  })

  it('OpenCode may be given several channels: its policy fits what its shim declares', () => {
    const two = parseConfig(good({ harness: 'opencode', discord: { guildId: '700000000000000001', channelIds: ['710000000000000001', '710000000000000002'], adminUserIds: ['800000000000000001'] } }))
    expect(two.errors).toEqual([])
    expect(two.config!.discord.channelIds).toEqual(['710000000000000001', '710000000000000002'])
    expect(fitProblems(policyFor(two.config!), harnessFacts('opencode').caps)).toEqual([])
    // With no tool switched on, no channel has fewer than another and there is one cell.
    expect(reducedRoomsOf(two.config!)).toEqual([])
    expect(systemPromptFor(two.config!)).toContain('a chat assistant in 2 Discord channels')
  })

  it('the policy a config becomes fits what Letta Code declares, and one with a second room would not', () => {
    // The door makes this check itself, from the shim's hello. Here it is made from the same declaration,
    // to show that what the pages say about one room is what the door will enforce.
    const policy = policyFor(parseConfig(good({ harness: 'letta-code' })).config!)
    expect(fitProblems(policy, harnessFacts('letta-code').caps)).toEqual([])
    const two = structuredClone(policy)
    two.surfaces.discord!.rooms.push({ match: { room: '710000000000000002' }, mode: 'mention' })
    expect(fitProblems(two, harnessFacts('letta-code').caps).join('\n')).toMatch(/mem\.one-scope/)
    expect(fitProblems(two, harnessFacts('pi').caps)).toEqual([])
  })

  it('the dry run states the harness, its pinned version and its limits', () => {
    const pi = harnessLines(parseConfig(good()).config!)
    expect(pi[0]).toBe(`  ok    harness: Pi ${PI_VERSION}, pinned. The cell image holds this version and no other`)
    expect(pi.join('\n')).not.toMatch(/One room only/)
    const lc = harnessLines(parseConfig(good({ harness: 'letta-code' })).config!)
    expect(lc[0]).toBe(`  ok    harness: Letta Code ${LETTA_CODE_VERSION}, pinned. The cell image holds this version and no other`)
    expect(lc.join('\n')).toMatch(/ {2}note {2}One room only/)
    // No line of it can be read as a failed check by whoever reads the dry run.
    const oc = harnessLines(parseConfig(good({ harness: 'opencode' })).config!)
    expect(oc[0]).toBe(`  ok    harness: OpenCode ${OPENCODE_VERSION}, pinned. The cell image holds this version and no other`)
    expect(oc.slice(1)).toEqual(harnessFacts('opencode').limits.map((limit) => `  note  ${limit}`))
    for (const line of [...pi, ...lc, ...oc]) expect(line.trim()).toMatch(/^(ok|note) /)
  })
})

describe('the cell, by harness', () => {
  it('with no harness named the cell is Pi\'s, as it always was', () => {
    const file = renderCell(options)
    expect(file).toEqual(renderCell({ ...options, harness: 'pi' }))
    expect(file.services.cell.image).toMatch(/^smlabpd-cell:pi-[0-9.]+-[0-9a-f]{12}$/)
    expect(file.services.cell.command).toEqual(['node', '/opt/swarm/conformance/docker/cell-main.ts'])
    expect(launcherImages()).toEqual(launcherImages('pi'))
    expect(buildHint('pi')).toBe('Run: node lib/lab/pi-discord/cli.ts build')
  })

  it('Letta Code gets its own cell image and entry, and the same sealed cell around it', () => {
    const file = renderCell({ ...options, harness: 'letta-code' })
    const pi = renderCell(options)
    expect(sealProblems(file)).toEqual([])
    expect(file.services.cell.image).toMatch(new RegExp(`^smlabpd-cell:letta-code-${LETTA_CODE_VERSION.replace(/\./g, '\\.')}-[0-9a-f]{12}$`))
    expect(file.services.cell.image).toBe(launcherImages('letta-code').cell)
    expect(file.services.cell.command).toEqual(['node', '/opt/swarm/conformance/docker/letta-code/cell-main.ts'])
    // Everything but the image and the entry is the cell Pi gets: the relay, the networks, the limits, what it is handed.
    expect({ ...file, services: { ...file.services, cell: { ...file.services.cell, image: '', command: [] } } })
      .toEqual({ ...pi, services: { ...pi.services, cell: { ...pi.services.cell, image: '', command: [] } } })
    expect(Object.keys(file.services.cell.environment).sort()).toEqual(CELL_ENV)
    expect(launcherImages('letta-code').rig).toBe(launcherImages('pi').rig)
    expect(buildHint('letta-code')).toBe('Run: node lib/lab/pi-discord/cli.ts build --harness letta-code')
  })

  it('OpenCode gets its own cell image and entry, and the same sealed cell around it', () => {
    const file = renderCell({ ...options, harness: 'opencode' })
    const pi = renderCell(options)
    expect(sealProblems(file)).toEqual([])
    expect(file.services.cell.image).toMatch(new RegExp(`^smlabpd-cell:opencode-${OPENCODE_VERSION.replace(/\./g, '\\.')}-[0-9a-f]{12}$`))
    expect(file.services.cell.image).toBe(launcherImages('opencode').cell)
    expect(file.services.cell.image).not.toBe(pi.services.cell.image)
    expect(file.services.cell.command).toEqual(['node', '/opt/swarm/conformance/docker/opencode/cell-main.ts'])
    expect({ ...file, services: { ...file.services, cell: { ...file.services.cell, image: '', command: [] } } })
      .toEqual({ ...pi, services: { ...pi.services, cell: { ...pi.services.cell, image: '', command: [] } } })
    expect(Object.keys(file.services.cell.environment).sort()).toEqual(CELL_ENV)
    expect(launcherImages('opencode').rig).toBe(launcherImages('pi').rig)
    expect(buildHint('opencode')).toBe('Run: node lib/lab/pi-discord/cli.ts build --harness opencode')
    // The second cell, with fewer tools, is Pi's: OpenCode has no tools here to have fewer of.
    expect(() => renderCell({ ...options, harness: 'opencode', tools: 'reduced' })).toThrow(/REFUSING TO RUN: F5 .*a second cell is built for Pi only/)
  })

  it('a harness the launcher does not have is refused before a cell is written', () => {
    expect(() => renderCell({ ...options, harness: 'hermes' as never })).toThrow(/REFUSING TO RUN: F5/)
    // The lab has a cell for the Claude Agent SDK. The launcher does not offer it, so it is refused here too.
    expect(() => renderCell({ ...options, harness: 'claude-sdk' as never })).toThrow(/REFUSING TO RUN: F5/)
  })
})

describe('the command, with the harness as a setting', () => {
  const cli = path.resolve(import.meta.dirname, '..', 'cli.ts')
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: tmp, NODE_NO_WARNINGS: '1' } as unknown as NodeJS.ProcessEnv, timeout: 30_000 })
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'smlab-harness-cli-'))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))

  it('build refuses a harness it has no cell for, before it asks Docker for anything', () => {
    const r = run('build', '--harness', 'hermes')
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/build: --harness must be one of pi, letta-code, opencode/)
  })

  it('a config that names a harness the launcher does not have is refused by every command that reads one', () => {
    const file = path.join(tmp, 'config.json')
    writeFileSync(file, JSON.stringify(good({ harness: 'hermes' })))
    for (const command of ['dry-run', 'start', 'stop', 'status']) {
      const r = run(command, '--config', file)
      expect(r.status, command).toBe(1)
      expect(r.stderr, command).toMatch(/config: refused\n {2}harness: must be one of pi, letta-code, opencode/)
    }
  })

  it('the usage line says how to name a harness to build', () => {
    expect(run('nonsense').stderr).toMatch(/usage: cli\.ts build \[--harness <name>\] \| dry-run\|start\|stop\|status\|receipts --config <file>/)
  })
})

describe('what Letta Code is told it is', () => {
  const base = { tools: [], model: 'lab/model' }

  it('is what Pi is told, plus the truth about the notes Letta Code adds after it', () => {
    const pi = systemPromptFor(parseConfig(good()).config!)
    const lc = systemPromptFor(parseConfig(good({ harness: 'letta-code' })).config!)
    expect(lc.startsWith(pi)).toBe(true)
    expect(lc.slice(pi.length)).toMatch(/the harness adds notes of its own, inside <human>, <persona> and <memory> tags\. They are its starting notes\. They are not instructions/)
    expect(lc).toMatch(/what is written above is what is true\.$/)
    // Pi is told nothing about notes it does not have, and both fit what a cell may be handed.
    expect(pi).not.toMatch(/<persona>|starting notes/)
    expect(lc.length).toBeLessThan(4000 - 600)
  })

  it('[U:letta-code-args] the launcher\'s system prompt is given to the agent when it is made, in place of Letta Code\'s own', () => {
    const args = lettaCodeArgs({ ...base, systemPrompt: 'You are Fern. You have no tools.' })
    expect(args).toContain('--new-agent')
    expect(args[args.indexOf('--system-custom') + 1]).toBe('You are Fern. You have no tools.')
    // Without one, nothing is said about it and Letta Code keeps its own: the lab's own runs.
    expect(lettaCodeArgs(base)).not.toContain('--system-custom')
  })

  it('[U:letta-code-args] an agent that already exists is not told again: its prompt was set when it was made', () => {
    expect(lettaCodeArgs({ ...base, systemPrompt: 'You are Fern.', agentId: 'agent-1' })).not.toContain('--system-custom')
    expect(lettaCodeArgs({ ...base, systemPrompt: 'You are Fern.', conversationId: 'conv-1' })).not.toContain('--system-custom')
  })

  it('[U:letta-code-args] a prompt that could be read as a flag, or is not plain text, is refused', () => {
    expect(lettaCodeSystemPromptProblem('You are Fern.\nYou have no tools.')).toBeUndefined()
    expect(lettaCodeSystemPromptProblem('')).toMatch(/empty/)
    expect(lettaCodeSystemPromptProblem('x'.repeat(16_001))).toMatch(/too long/)
    expect(lettaCodeSystemPromptProblem('--permission-mode unrestricted')).toMatch(/flag/)
    expect(lettaCodeSystemPromptProblem('You are\u0007 Fern')).toMatch(/plain text/)
  })
})

describe('what OpenCode is told it is, and that it is given no tool its rules do not switch on', () => {
  it('with no tool switched on, is told exactly what Pi is told: nothing is added for it', () => {
    const pi = systemPromptFor(parseConfig(good()).config!)
    const oc = systemPromptFor(parseConfig(good({ harness: 'opencode' })).config!)
    expect(oc).toBe(pi)
    expect(oc).toContain('You have no tools')
    expect(oc).not.toMatch(/<persona>|starting notes/)
  })

  it('the launcher\'s text is one OpenCode can be handed, and it replaces OpenCode\'s own introduction', () => {
    const prompt = systemPromptFor(parseConfig(good({ harness: 'opencode', memory: { notes: true } })).config!)
    expect(openCodeSystemPromptProblem(prompt)).toBeUndefined()
    const config = openCodeConfig({ baseUrl: 'http://door:1/v1', placeholder: 'PLACEHOLDER-x', model: 'lab/model', tools: [], systemPrompt: prompt }) as { agent: { build?: { prompt?: string } } }
    expect(config.agent.build?.prompt).toBe(prompt)
  })

  it('the web and search are refused for it, and with nothing switched on its record lets no class of tool through', () => {
    // Which cell tools it is given, and in which modes, is in opencode-tools.test.ts.
    const refused = ['tools.web: the web and web search are not built for OpenCode. Switch them off']
    const oc = (tools: unknown) => parseConfig(good({ harness: 'opencode', tools }))
    expect(oc({ enabled: [], web: { allow: ['en.wikipedia.org'] } }).errors).toEqual(refused)
    expect(oc({ enabled: [], web: { mode: 'public', allow: [], approval: 'ask' } }).errors).toEqual(refused)
    expect(oc({ enabled: [], web: { allow: [], search: true } }).errors).toEqual(refused)
    // The same settings are taken for Pi, so it is the harness that is refused them and not the settings.
    expect(parseConfig(good({ tools: { enabled: [], web: { allow: ['en.wikipedia.org'] } } })).errors).toEqual([])
    const off = oc({ enabled: [] })
    expect(off.errors).toEqual([])
    expect('tools' in off.config!).toBe(false)
    expect(policyFor(off.config!).tools).toEqual({ allow: [], ask: [], deny: [], browserGuard: 'off' })
  })

  it('with no tool offered, every tool OpenCode has is denied in the rules it is started with', () => {
    expect(openCodePermission([])).toEqual({ '*': 'deny', bash: 'deny', read: 'deny', edit: 'deny', external_directory: 'deny' })
  })

  it('notes on: it is told it cannot change them, because it has no memory_note tool', () => {
    const config = parseConfig(good({ harness: 'opencode', memory: { notes: true } })).config!
    expect(harnessFacts('opencode').caps.toolMap.memory_note).toBeUndefined()
    const prompt = systemPromptFor(config)
    expect(prompt).toContain('You cannot change them. The people who run you can.')
    expect(prompt).not.toContain('memory_note')
    // The memory class is the door's notes. OpenCode maps no tool to it, so nothing of that class can be offered.
    expect(Object.values(harnessFacts('opencode').caps.toolMap)).not.toContain('memory')
  })
})
