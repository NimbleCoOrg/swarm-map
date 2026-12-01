// @vitest-environment node
//
// Which of the launcher's tools each harness is given, and that the same
// answer is given three times: by the parser, by the check a start makes on
// the rules it is about to hand the door, and by what the agent is told.
// OpenCode gets the three cell tools with an admin's yes; Letta Code gets
// none; Pi is as it was. Needs no Docker.
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { labSubnetBase, pickSubnets } from '../../../../conformance/docker/subnets.ts'
import { TOOL_SLICE_CLASSES, type SliceClass, type ToolMode } from '../../../core/tools/call.ts'
import { DEFAULT_COMMANDS } from '../../../core/tools/command-policy.ts'
import { openCodePermission } from '../../../runtimes/opencode/shim.ts'
import { renderCell, sealProblems, type CellOptions } from '../cell.ts'
import { commandsOf, parseConfig, policyFor, reducedRoomsOf, systemPromptFor, toolModes, toolsLine, type LabConfig } from '../config.ts'
import { harnessFacts, harnessPolicyProblems, hasCellTools, LAUNCHER_HARNESSES, toolSupport, type LauncherHarness } from '../harnesses.ts'
import { start } from '../launch.ts'

const GUILD = '700000000000000001'
const HOME = '710000000000000001'
const OTHER = '710000000000000002'
const ADMIN = '800000000000000001'
const good = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  agentId: 'lab-agent',
  discord: { guildId: GUILD, channelId: HOME, adminUserIds: [ADMIN] },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 5 },
  ...extra,
})
const oc = (tools: unknown, extra: Record<string, unknown> = {}) => parseConfig(good({ harness: 'opencode', tools, ...extra }))
/** Rules that never went through the parser for this harness: read as Pi's, then given another harness's name. */
const bypass = (harness: LauncherHarness, extra: Record<string, unknown>): LabConfig => {
  const asPi = parseConfig(good(extra))
  expect(asPi.errors).toEqual([])
  return harness === 'pi' ? asPi.config! : { ...asPi.config!, harness }
}
const tmp = mkdtempSync(path.join(os.tmpdir(), 'smlab-opencode-tools-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

describe('OpenCode is given the three cell tools, each with an admin\'s yes', () => {
  it('the shell, alone: it asks, and no command skips the yes', () => {
    const r = oc({ enabled: ['shell'] })
    expect(r.errors).toEqual([])
    expect(toolModes(r.config!)).toEqual({ file_read: 'never', file_write: 'never', shell: 'ask' })
    const policy = policyFor(r.config!)
    expect(policy.tools.allow).toEqual([])
    expect(policy.tools.ask).toEqual(['shell'])
    // The block list is the shipped one. The allow list is empty: every command that is not blocked asks.
    expect(policy.tools.commands).toEqual({ allow: [], block: [...DEFAULT_COMMANDS.block] })
    expect(commandsOf(r.config!)).toEqual({ allow: [], block: [...DEFAULT_COMMANDS.block] })
    // The same config for Pi keeps the shipped allow list.
    expect(policyFor(parseConfig(good({ tools: { enabled: ['shell'] } })).config!).tools.commands!.allow).toEqual([...DEFAULT_COMMANDS.allow])
  })

  it('all three, with no mode named: every one asks', () => {
    const r = oc({ enabled: ['shell', 'file_read', 'file_write'] })
    expect(r.errors).toEqual([])
    expect(toolModes(r.config!)).toEqual({ file_read: 'ask', file_write: 'ask', shell: 'ask' })
    expect(policyFor(r.config!).tools).toMatchObject({ allow: [], ask: ['file_read', 'file_write', 'shell'] })
    // For Pi, the same config reads files without asking, as it always did.
    expect(toolModes(parseConfig(good({ tools: { enabled: ['shell', 'file_read', 'file_write'] } })).config!)).toEqual({ file_read: 'allow', file_write: 'ask', shell: 'ask' })
  })

  it('with no shell, reading files may be allowed, but only when the config says so: a class with no mode named asks, whatever else is on', () => {
    const unnamed = oc({ enabled: ['file_read', 'file_write'] })
    expect(unnamed.errors).toEqual([])
    expect(toolModes(unnamed.config!)).toEqual({ file_read: 'ask', file_write: 'ask', shell: 'never' })
    expect(policyFor(unnamed.config!).tools).toMatchObject({ allow: [], ask: ['file_read', 'file_write'] })
    // Every way of switching classes on with no mode named: nothing is ever allowed.
    for (const enabled of [['file_read'], ['file_write'], ['shell'], ['file_read', 'file_write'], ['file_read', 'shell'], ['file_write', 'shell'], ['file_read', 'file_write', 'shell']]) {
      const c = oc({ enabled }).config!
      expect(Object.values(toolModes(c)).filter((m) => m === 'allow'), enabled.join()).toEqual([])
      expect(policyFor(c).tools.allow, enabled.join()).toEqual([])
    }
    const r = oc({ enabled: ['file_read', 'file_write'], mode: { file_read: 'allow' } })
    expect(r.errors).toEqual([])
    expect(toolModes(r.config!)).toEqual({ file_read: 'allow', file_write: 'ask', shell: 'never' })
    expect(policyFor(r.config!).tools).toMatchObject({ allow: ['file_read'], ask: ['file_write'] })
    expect(policyFor(r.config!).tools.commands).toBeUndefined()
    expect(oc({ enabled: ['file_read'], mode: { file_read: 'ask' } }).errors).toEqual([])
    // For Pi, writing with no shell is allowed by default. Not here.
    expect(toolModes(parseConfig(good({ tools: { enabled: ['file_write'] } })).config!).file_write).toBe('allow')
    expect(toolModes(oc({ enabled: ['file_write'] }).config!).file_write).toBe('ask')
  })

  it('a class set to never is off, as for Pi', () => {
    const r = oc({ enabled: ['shell', 'file_read'], mode: { shell: 'never' } })
    expect(r.errors).toEqual([])
    expect(toolModes(r.config!)).toEqual({ file_read: 'ask', file_write: 'never', shell: 'never' })
  })

  it('several channels, each as the agent\'s own, all have the tools, in the one cell', () => {
    const r = oc({ enabled: ['shell'] }, { discord: { guildId: GUILD, channelIds: [HOME, OTHER], adminUserIds: [ADMIN] } })
    expect(r.errors).toEqual([])
    expect(reducedRoomsOf(r.config!)).toEqual([])
    expect(policyFor(r.config!).tools.perRoom).toBeUndefined()
  })

  it('the tools its shim is started with are the ones its rules switch on, each set to ask', () => {
    expect(openCodePermission(['bash', 'read', 'edit'])).toEqual({ '*': 'deny', bash: 'ask', read: 'ask', edit: 'ask', external_directory: 'deny' })
    expect(openCodePermission(['read'])).toEqual({ '*': 'deny', bash: 'deny', read: 'ask', edit: 'deny', external_directory: 'deny' })
  })
})

describe('what OpenCode is refused, each with its reason', () => {
  it('a shell that does not ask', () => {
    const r = oc({ enabled: ['shell'], mode: { shell: 'allow' } })
    expect(r.config).toBeUndefined()
    expect(r.errors).toEqual(['tools.mode.shell: on OpenCode every shell command waits for an admin. Set it to ask, or switch it off. OpenCode runs its own shell, and the launcher\'s time and output limits are not applied to it'])
  })

  it('file writing that does not ask, with a shell or without', () => {
    const why = ['tools.mode.file_write: on OpenCode every file write waits for an admin. Set it to ask, or switch it off. OpenCode writes the file itself, and a path is checked only as it is written']
    expect(oc({ enabled: ['file_write'], mode: { file_write: 'allow' } }).errors).toEqual(why)
    expect(oc({ enabled: ['file_write', 'shell'], mode: { file_write: 'allow' } }).errors).toEqual(why)
    expect(oc({ enabled: ['file_write', 'file_read'], mode: { file_write: 'allow' } }).config).toBeUndefined()
  })

  it('reading files without asking while the shell is on', () => {
    const r = oc({ enabled: ['file_read', 'shell'], mode: { file_read: 'allow' } })
    expect(r.config).toBeUndefined()
    expect(r.errors).toEqual(['tools.mode.file_read: on OpenCode, with the shell on, reading files has to ask too (or be off). OpenCode follows a link in the scratch folder, and a shell command can make one'])
  })

  it('a list of commands that run without a yes', () => {
    const r = oc({ enabled: ['shell'], commands: { allow: ['ls'], block: ['dd'] } })
    expect(r.config).toBeUndefined()
    expect(r.errors).toEqual(['tools.commands.allow: on OpenCode every shell command waits for an admin, so this list has to be empty. OpenCode runs its own shell, and the launcher\'s time and output limits are not applied to it'])
    // With the shell off, or not switched on at all, it is refused the same way: a list that does nothing is not stored.
    expect(oc({ enabled: ['shell', 'file_read'], mode: { shell: 'never' }, commands: { allow: ['ls'], block: [] } }).errors).toEqual(r.errors)
    expect(oc({ enabled: ['file_read'], commands: { allow: ['ls'], block: [] } }).errors).toEqual(r.errors)
    expect(oc({ enabled: [], commands: { allow: ['ls'], block: [] } }).errors).toEqual(r.errors)
    expect(oc({ enabled: ['file_read'], commands: { allow: [], block: ['dd'] } }).errors).toEqual([])
    // An empty one, with a block list of the operator's own, is taken.
    const own = oc({ enabled: ['shell'], commands: { allow: [], block: ['dd'] } })
    expect(own.errors).toEqual([])
    expect(policyFor(own.config!).tools.commands).toEqual({ allow: [], block: ['dd'] })
  })

  it('the web and search, which are the door\'s tools through Pi\'s gate', () => {
    const why = ['tools.web: the web and web search are not built for OpenCode. Switch them off']
    expect(oc({ enabled: [], web: { allow: ['en.wikipedia.org'] } }).errors).toEqual(why)
    expect(oc({ enabled: [], web: { mode: 'public', allow: [], approval: 'ask' } }).errors).toEqual(why)
    expect(oc({ enabled: [], web: { allow: [], search: true } }).errors).toEqual(why)
    expect(oc({ enabled: ['shell'], web: { allow: ['en.wikipedia.org'] } }).errors).toEqual(why)
  })

  it('a kept scratch folder', () => {
    const r = oc({ enabled: ['shell'], keepScratch: true })
    expect(r.config).toBeUndefined()
    expect(r.errors).toEqual(['tools.keepScratch: keeping the scratch folder is not built for OpenCode. Leave it off'])
  })

  it('tools for an agent with a channel that has fewer, or one that hears anyone: there is no second cell to put that channel in', () => {
    const two = (perChannel: unknown, tools: unknown = { enabled: ['shell'] }) =>
      oc(tools, { discord: { guildId: GUILD, channelIds: [HOME, OTHER], adminUserIds: [ADMIN], perChannel: { [OTHER]: perChannel } } })
    const why = [`discord.perChannel.${OTHER}: OpenCode has one cell for every channel, so an agent with a channel that hears anyone, or one with fewer tools, gets no shell or file tools. Switch the tools off, or make that channel as the agent's own`]
    expect(two({ tools: 'none' }).errors).toEqual(why)
    expect(two({ tools: 'web-only' }).errors).toEqual(why)
    expect(two({ anyoneInChannel: true, tools: 'none' }).errors).toEqual(why)
    expect(two({ tools: 'none' }, { enabled: ['file_read'] }).errors).toEqual(why)
    // Hearing anyone there with the agent's own tools is refused the same way: Pi's remedy, a channel with fewer tools, is not one OpenCode has.
    expect(two({ anyoneInChannel: true }).errors).toEqual(why)
    expect(parseConfig(good({ tools: { enabled: ['shell'] }, discord: { guildId: GUILD, channelIds: [HOME, OTHER], adminUserIds: [ADMIN], perChannel: { [OTHER]: { anyoneInChannel: true } } } })).errors[0])
      .toMatch(/a channel that hears anyone gets no shell or file tools\. Set its tools to web-only or none/)
    // With no tool switched on, such a channel is taken: it is a chat-only agent.
    expect(two({ anyoneInChannel: true, tools: 'none' }, { enabled: [] }).errors).toEqual([])
    // An agent that hears anyone in its own channel gets none either, in the words every harness is told.
    expect(oc({ enabled: ['shell'] }, { discord: { guildId: GUILD, channelId: HOME, adminUserIds: [ADMIN], anyoneInChannel: true } }).errors)
      .toEqual(['tools.enabled: an agent that hears anyone in the channel gets no tools. Switch the tools off, or name who it hears'])
  })

  it('the same settings are taken for Pi: it is the harness that is refused them, not the settings', () => {
    for (const tools of [
      { enabled: ['shell'], mode: { shell: 'allow' } }, { enabled: ['file_write'], mode: { file_write: 'allow' } },
      { enabled: ['file_read', 'shell'], mode: { file_read: 'allow' } }, { enabled: ['shell'], commands: { allow: ['ls'], block: ['dd'] } },
      { enabled: [], web: { allow: ['en.wikipedia.org'] } }, { enabled: ['shell'], keepScratch: true },
    ]) expect(parseConfig(good({ tools })).errors, JSON.stringify(tools)).toEqual([])
  })
})

describe('Letta Code stays chat only', () => {
  it('every tool, the web and search are refused for it', () => {
    const lc = (tools: unknown) => parseConfig(good({ harness: 'letta-code', tools }))
    const why = ['tools.enabled: the launcher gives Letta Code no tools. Switch the tools off']
    for (const enabled of [['file_read'], ['file_write'], ['shell'], ['shell', 'file_read', 'file_write']]) {
      expect(lc({ enabled }).config, enabled.join()).toBeUndefined()
      expect(lc({ enabled }).errors, enabled.join()).toEqual(why)
      expect(lc({ enabled, mode: Object.fromEntries(enabled.map((k) => [k, 'ask'])) }).errors, enabled.join()).toEqual(why)
    }
    expect(lc({ enabled: [], web: { allow: ['en.wikipedia.org'] } }).errors).toEqual(why)
    expect(lc({ enabled: [], web: { allow: [], search: true } }).errors).toEqual(why)
    expect(lc({ enabled: [] }).errors).toEqual([])
    expect(hasCellTools('letta-code')).toBe(false)
    expect(hasCellTools('opencode')).toBe(true)
    expect(hasCellTools('pi')).toBe(true)
  })
})

describe('what an OpenCode agent with tools is told, and what the dry run says', () => {
  const all = oc({ enabled: ['shell', 'file_read', 'file_write'], approvalSeconds: 60 }).config!

  it('it is told it has the tools, that each waits for an admin, and that a command runs from its scratch folder', () => {
    const prompt = systemPromptFor(all)
    expect(prompt).toContain('You also have tools. With them you can: read and list files, write files, run shell commands.')
    expect(prompt).toContain('Before you read and list files or write files or run shell commands, an admin is shown exactly what you asked for, in the channel, and has to say yes.')
    expect(prompt).toContain('Every shell command runs from your scratch folder. One that names another working folder is refused: change folder inside the command.')
    expect(prompt).toContain('one small scratch folder, which is emptied when you are restarted')
    expect(prompt).toContain(`These never run, whoever says yes: ${DEFAULT_COMMANDS.block.join(', ')}`)
    // No command skips the yes, so it is not told that some do.
    expect(prompt).not.toMatch(/runs without anyone being asked/)
    expect(prompt).not.toMatch(/web_fetch|web_search|memory_note|You have no tools/)
  })

  it('Pi, with the same tools, is told what it always was: nothing of OpenCode\'s is said to it', () => {
    const pi = systemPromptFor(parseConfig(good({ tools: { enabled: ['shell', 'file_read', 'file_write'] } })).config!)
    expect(pi).toMatch(/runs without anyone being asked: /)
    expect(pi).toContain('Before you write files or run shell commands, an admin is shown')
    expect(pi).not.toMatch(/names another working folder/)
  })

  it('with reading only, and allowed, nothing is said about an admin or a shell', () => {
    expect(systemPromptFor(oc({ enabled: ['file_read'] }).config!)).toContain('Before you read and list files, an admin is shown exactly what you asked for')
    const prompt = systemPromptFor(oc({ enabled: ['file_read'], mode: { file_read: 'allow' } }).config!)
    expect(prompt).toContain('With them you can: read and list files.')
    expect(prompt).toContain('What you cannot do: write files, run shell commands, reach anything on a network')
    expect(prompt).not.toMatch(/an admin is shown|working folder|never run/)
  })

  it('the dry run\'s line says every shell command waits', () => {
    expect(toolsLine(all)).toBe(`tools, all inside the cell: read files (an admin has to say yes), write files (an admin has to say yes), shell (an admin has to say yes). Shell commands: every one waits for a yes, ${DEFAULT_COMMANDS.block.length} never run. An admin has 60 seconds to answer`)
    expect(toolsLine(parseConfig(good({ tools: { enabled: ['shell'] } })).config!)).toContain(`Shell commands: ${DEFAULT_COMMANDS.allow.length} names run without a yes, ${DEFAULT_COMMANDS.block.length} never run`)
  })

  it('Pi\'s line is the one it always printed, for every setting of its shell and its lists: the new wording is OpenCode\'s alone', () => {
    // The wording on origin/main, written out: the count of names that run without a yes, whatever the shell's mode.
    const base = (c: LabConfig): string => `. Shell commands: ${commandsOf(c).allow.length} names run without a yes, ${commandsOf(c).block.length} never run`
    let seen = 0
    for (const shell of ['ask', 'allow'] as const) for (const commands of [undefined, { allow: [], block: [] }, { allow: [], block: ['dd'] }, { allow: ['ls', 'cat'], block: ['dd'] }]) {
      const c = parseConfig(good({ tools: { enabled: ['shell'], mode: { shell }, approvalSeconds: 60, ...(commands ? { commands } : {}) } })).config!
      expect(toolsLine(c), `${shell} ${JSON.stringify(commands)}`).toBe(`tools, all inside the cell: shell (${shell === 'ask' ? 'an admin has to say yes' : 'allowed'})${base(c)}${shell === 'ask' ? '. An admin has 60 seconds to answer' : ''}`)
      expect(toolsLine(c)).not.toContain('every one waits')
      seen++
    }
    expect(seen).toBe(8)
    // A Pi shell that is allowed, with an empty list, asks nobody: it is not said to wait.
    expect(toolsLine(parseConfig(good({ tools: { enabled: ['shell'], mode: { shell: 'allow' }, commands: { allow: [], block: [] } } })).config!)).toBe('tools, all inside the cell: shell (allowed). Shell commands: 0 names run without a yes, 0 never run')
  })

  it('its limits say what tools it can have and what is not held for it, and Letta Code\'s still say none', () => {
    const limits = harnessFacts('opencode').limits.join('\n')
    expect(limits).toMatch(/No tools unless its rules switch one on: a shell, reading files and writing files, inside its sealed cell\./)
    expect(limits).toMatch(/Every shell command and every file write waits for an admin\./)
    expect(limits).toMatch(/time and output limits are OpenCode's own/)
    expect(limits).toMatch(/No web and no search\. No tools for an agent with a channel that hears anyone, or one with fewer tools\./)
    expect(harnessFacts('letta-code').limits).toContain('No tools: it reads the messages it is sent and answers in text.')
    // What the lines say is what the table holds.
    expect(toolSupport('opencode')).toMatchObject({ modes: { shell: ['ask'], file_write: ['ask'], file_read: ['ask', 'allow'] }, readAllowNeedsNoShell: true, commandAllowList: false, web: false, secondCell: false, keepScratch: false })
    expect(toolSupport('letta-code').modes).toEqual({ shell: [], file_write: [], file_read: [] })
  })
})

describe('a start checks the rules it is about to hand the door against the harness', () => {
  const problems = (harness: LauncherHarness, extra: Record<string, unknown>): string[] => {
    const c = bypass(harness, extra)
    return harnessPolicyProblems(harness, policyFor(c), { reducedRooms: reducedRoomsOf(c), keepScratch: c.tools?.keepScratch === true })
  }
  const twoChannels = (perChannel: unknown) => ({ guildId: GUILD, channelIds: [HOME, OTHER], adminUserIds: [ADMIN], perChannel: { [OTHER]: perChannel } })

  it('rules that give Letta Code a tool are refused, whichever tool and however it is set', () => {
    expect(problems('letta-code', { tools: { enabled: ['shell'] } })).toEqual(['shell tools set to ask are not built for Letta Code'])
    expect(problems('letta-code', { tools: { enabled: ['file_read'] } })).toEqual(['file_read tools set to ask are not built for Letta Code'])
    expect(problems('letta-code', { tools: { enabled: ['file_write'], mode: { file_write: 'ask' } } })).toEqual(['file_write tools set to ask are not built for Letta Code'])
    expect(problems('letta-code', { tools: { enabled: [], web: { allow: ['en.wikipedia.org'] } } })).toEqual(['network tools are not built for Letta Code', 'the web is not built for Letta Code'])
    expect(problems('letta-code', { tools: { enabled: [], web: { allow: [], search: true } } })).toEqual(['search tools are not built for Letta Code'])
    // Chat only, with the door's notes: nothing to refuse.
    expect(problems('letta-code', {})).toEqual([])
    expect(problems('letta-code', { memory: { notes: true } })).toEqual([])
  })

  it('rules that give OpenCode more than it is given are refused', () => {
    expect(problems('opencode', { tools: { enabled: ['shell'], mode: { shell: 'allow' }, commands: { allow: [], block: [] } } })).toEqual(['shell tools set to allow are not built for OpenCode'])
    expect(problems('opencode', { tools: { enabled: ['file_write'], mode: { file_write: 'allow' } } })).toEqual(['file_write tools set to allow are not built for OpenCode'])
    expect(problems('opencode', { tools: { enabled: ['shell', 'file_read'], mode: { file_read: 'allow' }, commands: { allow: [], block: [] } } })).toEqual(['file_read tools set to allow, with a shell, are not built for OpenCode'])
    // The record the launcher writes for it never lists a command that skips the yes, whatever the config says. One made by hand that does is refused.
    const listed = bypass('opencode', { tools: { enabled: ['shell'], commands: { allow: ['ls'], block: [] } } })
    expect(policyFor(listed).tools.commands).toEqual({ allow: [], block: [] })
    const byHand = structuredClone(policyFor(listed))
    byHand.tools.commands = { allow: ['ls'], block: [] }
    expect(harnessPolicyProblems('opencode', byHand)).toEqual(['shell commands that run without a yes are not built for OpenCode'])
    expect(harnessPolicyProblems('pi', byHand)).toEqual([])
    expect(problems('opencode', { tools: { enabled: [], web: { allow: ['en.wikipedia.org'] } } })).toEqual(['network tools are not built for OpenCode', 'the web is not built for OpenCode'])
    expect(problems('opencode', { tools: { enabled: [], web: { mode: 'public', allow: [], approval: 'ask' } } })).toEqual(['network tools are not built for OpenCode', 'the web is not built for OpenCode'])
    expect(problems('opencode', { tools: { enabled: ['shell'], keepScratch: true, commands: { allow: [], block: [] } } })).toEqual(['keeping the scratch folder is not built for OpenCode'])
    expect(problems('opencode', { tools: { enabled: ['file_read'] }, discord: twoChannels({ tools: 'none' }) }))
      .toEqual(['a second cell is not built for OpenCode', 'a channel with fewer tools than the agent\'s own is not built for OpenCode with tools'])
    expect(problems('opencode', { tools: { enabled: ['file_read'] }, discord: twoChannels({ anyoneInChannel: true, tools: 'none' }) }))
      .toEqual(['a second cell is not built for OpenCode', 'a channel with fewer tools than the agent\'s own is not built for OpenCode with tools', 'a channel that hears anyone is not built for OpenCode with tools'])
  })

  it('a class the launcher writes for no harness is refused for every one, in a record made by hand', () => {
    const policy = structuredClone(policyFor(bypass('pi', {})))
    policy.tools.allow.push('code_exec')
    policy.tools.ask.push('memory')
    for (const h of LAUNCHER_HARNESSES) {
      expect(harnessPolicyProblems(h, policy).map((p) => p.replace(/ for .*$/, ''))).toEqual(['code_exec tools set to allow are not built', 'memory tools set to ask are not built'])
    }
  })

  it('what OpenCode is given passes, and so does everything Pi is given', () => {
    expect(problems('opencode', {})).toEqual([])
    expect(problems('opencode', { memory: { notes: true } })).toEqual([])
    expect(problems('opencode', { discord: twoChannels({ anyoneInChannel: true, tools: 'none' }) })).toEqual([])
    for (const tools of [{ enabled: ['shell'] }, { enabled: ['shell', 'file_read', 'file_write'] }, { enabled: ['file_read', 'file_write'] }]) {
      const c = oc(tools).config!
      expect(harnessPolicyProblems('opencode', policyFor(c), { reducedRooms: reducedRoomsOf(c), keepScratch: false })).toEqual([])
    }
    expect(problems('pi', { tools: { enabled: ['shell', 'file_read', 'file_write'], mode: { shell: 'allow', file_write: 'allow' }, keepScratch: true, web: { mode: 'public', allow: [], search: true } }, memory: { notes: true } })).toEqual([])
    expect(problems('pi', { tools: { enabled: ['shell'] }, discord: twoChannels({ anyoneInChannel: true, tools: 'web-only' }) })).toEqual([])
  })

  it('the parser and the start check agree on every setting of the three classes, for every harness', () => {
    const MODES: ToolMode[] = ['never', 'ask', 'allow']
    let accepted = 0
    for (const harness of LAUNCHER_HARNESSES) for (const file_read of MODES) for (const file_write of MODES) for (const shell of MODES) for (const allowList of [true, false]) {
      const mode: Record<SliceClass, ToolMode> = { file_read, file_write, shell }
      const tools = { enabled: TOOL_SLICE_CLASSES.filter((k) => mode[k] !== 'never'), mode: Object.fromEntries(Object.entries(mode).filter(([, m]) => m !== 'never')), ...(allowList ? {} : { commands: { allow: [], block: ['dd'] } }) }
      const asPi = parseConfig(good({ tools }))
      if (asPi.errors.length > 0) continue // a pairing no harness is given
      const parsed = parseConfig(good({ tools, ...(harness === 'pi' ? {} : { harness }) }))
      const handed = { ...asPi.config!, ...(harness === 'pi' ? {} : { harness }) } as LabConfig
      const atStart = harnessPolicyProblems(harness, policyFor(handed), { reducedRooms: reducedRoomsOf(handed), keepScratch: false })
      const what = `${harness} ${JSON.stringify(tools)}`
      expect(parsed.errors.length === 0, what).toBe(atStart.length === 0)
      if (parsed.config) {
        expect(harnessPolicyProblems(harness, policyFor(parsed.config), { reducedRooms: reducedRoomsOf(parsed.config), keepScratch: false }), what).toEqual([])
        accepted++
      }
    }
    // Not vacuous: Pi takes most pairings, OpenCode some, Letta Code only the one with nothing on.
    expect(accepted).toBeGreaterThan(30)
  })

  it('start refuses such rules before it makes a folder, asks Docker anything or starts a cell', async () => {
    const run = (config: LabConfig, dir: string) => start({ config, secrets: { discordToken: 'unused-in-this-test', modelKey: 'unused-in-this-test' }, stateDir: dir, log: () => {} })
    const cases: [string, LabConfig, RegExp][] = [
      ['lc-shell', bypass('letta-code', { tools: { enabled: ['shell'] } }), /^the rules give Letta Code what the launcher does not hold for it: shell tools set to ask are not built for Letta Code/],
      ['lc-read', bypass('letta-code', { tools: { enabled: ['file_read'] } }), /file_read tools set to ask are not built for Letta Code/],
      ['oc-shell-allow', bypass('opencode', { tools: { enabled: ['shell'], mode: { shell: 'allow' } } }), /shell tools set to allow are not built for OpenCode/],
      ['oc-web', bypass('opencode', { tools: { enabled: [], web: { allow: ['en.wikipedia.org'] } } }), /network tools are not built for OpenCode/],
      ['oc-read-allow', bypass('opencode', { tools: { enabled: ['shell', 'file_read'], mode: { file_read: 'allow' } } }), /file_read tools set to allow, with a shell, are not built for OpenCode/],
      ['oc-fewer', bypass('opencode', { tools: { enabled: ['file_read'] }, discord: { guildId: GUILD, channelIds: [HOME, OTHER], adminUserIds: [ADMIN], perChannel: { [OTHER]: { tools: 'none' } } } }), /a second cell is not built for OpenCode/],
    ]
    for (const [name, config, why] of cases) {
      const dir = path.join(tmp, name)
      await expect(run(config, dir), name).rejects.toThrow(why)
      expect(existsSync(dir), name).toBe(false)
    }
  })
})

describe('the cell, broken on purpose for the launcher\'s own checks', () => {
  const cellNonce = '0123456789abcdef'.repeat(2)
  const [cell, egress, outside] = pickSubnets(3, [], labSubnetBase(), 0)
  const options: CellOptions = {
    harness: 'opencode', nonce: '0badf00d', cellNonce, brainToken: `BRAIN-${cellNonce}-0123456789abcdef`, brainPort: 50001, routePort: 50002,
    model: 'lab/model', systemPrompt: 'You are Fern.', subnets: { cell, egress, outside },
  }

  it('an OpenCode that acts on a no is one named setting of its cell, and only a check told to expect it lets it pass', () => {
    expect(renderCell(options).services.cell.environment.SMLAB_GATE).toBe('real')
    const broken = renderCell({ ...options, broken: 'agent-ignores-reject' })
    expect(broken.services.cell.environment.SMLAB_GATE).toBe('ignores-reject')
    // It is not a sealed cell to any check that was not told to expect exactly this.
    expect(sealProblems(broken)).toEqual(['the cell is not started with its real gate'])
    expect(sealProblems(broken, [], 'own', 'ignores-reject')).toEqual([])
    // And a check told to expect the broken one does not take the real one for it.
    expect(sealProblems(renderCell(options), [], 'own', 'ignores-reject')).toEqual(['the cell is not started with its real gate'])
    expect(sealProblems(renderCell(options))).toEqual([])
  })

  it('any value of the gate but the real one is a seal problem, for every harness, whatever wrote it', () => {
    for (const harness of ['pi', 'letta-code', 'opencode'] as const) for (const value of ['allows-all', 'ignores-reject', 'no-gate', '', 'REAL', 'real ']) {
      const file = renderCell({ ...options, harness })
      file.services.cell.environment.SMLAB_GATE = value
      expect(sealProblems(file), `${harness} ${JSON.stringify(value)}`).toEqual(['the cell is not started with its real gate'])
    }
  })

  it('it is OpenCode\'s only: Pi has no agent that is asked, so the setting is refused for it', () => {
    expect(() => renderCell({ ...options, harness: 'pi', broken: 'agent-ignores-reject' })).toThrow(/OpenCode/)
    expect(() => renderCell({ ...options, harness: 'letta-code', broken: 'agent-ignores-reject' })).toThrow(/OpenCode/)
  })
})
