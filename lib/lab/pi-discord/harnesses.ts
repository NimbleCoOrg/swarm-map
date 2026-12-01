// Which harness the launcher puts in the cell, and what is true of each.
//
// The launcher was written for Pi, and its folder keeps that name. The
// harness is now a setting: `harness` in the config, `pi` when it is left
// out. Everything here is read from what the harness's own shim declares
// (lib/runtimes/<harness>/caps.ts), so a limit is stated in one place.
//
// This file is plain data and is also read by the dashboard's pages: it
// imports nothing that touches a disk, Docker or the network.
import { keepsOneMemory } from '../../core/policy/fit.ts'
import type { PolicyRecord } from '../../core/policy/types.ts'
import type { SliceClass } from '../../core/tools/call.ts'
import type { Capabilities } from '../../door/protocol.ts'
import { LETTA_CODE_CAPS } from '../../runtimes/letta-code/caps.ts'
import { OPENCODE_CAPS } from '../../runtimes/opencode/caps.ts'
import { PI_CAPS } from '../../runtimes/pi/caps.ts'

export const LAUNCHER_HARNESSES = ['pi', 'letta-code', 'opencode'] as const
export type LauncherHarness = (typeof LAUNCHER_HARNESSES)[number]
/** The harness a config with no `harness` key asks for. */
export const DEFAULT_HARNESS = 'pi' satisfies LauncherHarness

export function isLauncherHarness(v: unknown): v is LauncherHarness {
  return typeof v === 'string' && (LAUNCHER_HARNESSES as readonly string[]).includes(v)
}

export interface HarnessFacts {
  harness: LauncherHarness
  /** The name a person reads. */
  label: string
  /** The one version the checks were run against. The cell image holds this version and no other. */
  version: string
  caps: Capabilities
  /**
   * Whether it keeps one memory for the whole agent, and so is given one room and no other. The
   * door enforces that from what the shim says at hello (`mem.one-scope`). This is the same fact,
   * read from the same declaration, for the pages and the dry run to say.
   */
  oneRoomOnly: boolean
  /** What it cannot do here, in plain lines. Shown by the dry run, the create form and the Rules tab. */
  limits: string[]
}

const LABELS: Record<LauncherHarness, string> = { pi: 'Pi', 'letta-code': 'Letta Code', opencode: 'OpenCode' }
const CAPS: Record<LauncherHarness, Capabilities> = { pi: PI_CAPS, 'letta-code': LETTA_CODE_CAPS, opencode: OPENCODE_CAPS }

const ONE_ROOM = 'One room only. It keeps one memory for the whole agent, so it is given its one channel and no other for as long as its door runs. To move it to another channel, stop it, change the channel, and start it again: the cell and what it remembered are removed at the stop.'
const NO_MEMORY = 'It keeps no memory of its own. It remembers a conversation only until it is restarted.'
// What the launcher says about each harness's tools. What it will start is in TOOL_SUPPORT below, and both are held together by a test.
const CHAT_ONLY = 'No tools: it reads the messages it is sent and answers in text.'
const TOOLS: Record<LauncherHarness, string[]> = {
  pi: ['No tools unless its rules switch one on. A tool runs inside its sealed cell, and a shell command waits for an admin.'],
  'letta-code': [CHAT_ONLY],
  opencode: [
    'No tools unless its rules switch one on: a shell, reading files and writing files, inside its sealed cell. Every shell command and every file write waits for an admin.',
    'A shell command\'s time and output limits are OpenCode\'s own.',
    'No web and no search. No tools for an agent with a channel that hears anyone, or one with fewer tools.',
  ],
}
const NO_DMS = 'No direct messages.'

export function harnessFacts(harness: LauncherHarness): HarnessFacts {
  const caps = CAPS[harness]
  const oneRoomOnly = keepsOneMemory(caps)
  return {
    harness, label: LABELS[harness], version: caps.version, caps, oneRoomOnly,
    limits: [oneRoomOnly ? ONE_ROOM : NO_MEMORY, ...TOOLS[harness], NO_DMS],
  }
}

/**
 * Which of the launcher's tools it will start a harness with. One table, read by the parser
 * (config.ts), by the check a start makes on the rules it is about to hand the door
 * (harnessPolicyProblems, called from launch.ts), and by the dashboard's Tools card.
 */
export interface ToolSupport {
  /** The modes each class of cell tool may be set to, besides off. Empty: the class is not offered. */
  modes: Record<SliceClass, readonly ('ask' | 'allow')[]>
  /**
   * Reading files may be `allow` only while the shell is off. For a harness whose file tools take a
   * path as written: only a shell can make a link in the scratch folder, and such a harness follows one.
   */
  readAllowNeedsNoShell: boolean
  /** Whether a class that is switched on with no mode named asks, whatever its class. Otherwise the usual defaults apply (config.ts). */
  omittedModeAsks: boolean
  /** Whether a shell command on the command policy's allow list may run without a yes. */
  commandAllowList: boolean
  /** The door's web tools: web_fetch and web_search. */
  web: boolean
  /** A second cell for the channels with fewer tools. Without one, an agent with such a channel, or one that hears anyone, gets no cell tools. */
  secondCell: boolean
  /** `tools.keepScratch`. */
  keepScratch: boolean
}

const BOTH = ['ask', 'allow'] as const
const TOOL_SUPPORT: Record<LauncherHarness, ToolSupport> = {
  // Pi's gate runs each tool: it follows every path, applies the time and output limits, and holds a second cell's smaller set.
  pi: { modes: { file_read: BOTH, file_write: BOTH, shell: BOTH }, readAllowNeedsNoShell: false, omittedModeAsks: false, commandAllowList: true, web: true, secondCell: true, keepScratch: true },
  // Its shim cannot hold a call while an admin answers, and checks no path (docs/lab/tools-slice.md).
  'letta-code': { modes: { file_read: [], file_write: [], shell: [] }, readAllowNeedsNoShell: false, omittedModeAsks: true, commandAllowList: false, web: false, secondCell: false, keepScratch: false },
  // OpenCode runs its own tools. Its shim holds a call for the door and ties a yes to it (docs/lab/acp.md). It does not apply
  // the time and output limits, and reads a path as written. So nothing that changes the cell runs without a yes, and
  // nothing runs without one unless the rules say `allow` in so many words.
  opencode: { modes: { file_read: BOTH, file_write: ['ask'], shell: ['ask'] }, readAllowNeedsNoShell: true, omittedModeAsks: true, commandAllowList: false, web: false, secondCell: false, keepScratch: false },
}

/** What a harness is given. A name that is not one of the launcher's is given nothing. */
export function toolSupport(harness: LauncherHarness): ToolSupport {
  return (Object.hasOwn(TOOL_SUPPORT, harness) ? TOOL_SUPPORT[harness] : undefined) ?? TOOL_SUPPORT['letta-code']
}

/** Whether the launcher gives a harness any tool that runs in its cell. */
export function hasCellTools(harness: LauncherHarness): boolean {
  return Object.values(toolSupport(harness).modes).some((modes) => modes.length > 0)
}

const CELL_CLASSES: readonly SliceClass[] = ['file_read', 'file_write', 'shell']
const isCellClass = (k: string): k is SliceClass => (CELL_CLASSES as readonly string[]).includes(k)

/**
 * What a rules record gives a harness that the launcher does not hold for it. Empty when it gives
 * nothing more. The parser refuses the same things with a line about the setting; this reads the
 * record the door is about to be handed, so rules that never went through the parser are held to
 * the same table. `started` is what a start adds that the record does not hold.
 */
export function harnessPolicyProblems(harness: LauncherHarness, policy: Pick<PolicyRecord, 'tools' | 'egress' | 'surfaces'>, started: { reducedRooms?: readonly string[]; keepScratch?: boolean } = {}): string[] {
  const support = toolSupport(harness)
  const label = (Object.hasOwn(LABELS, harness) ? LABELS[harness] : undefined) ?? 'this harness'
  const p: string[] = []
  const lists = { allow: policy.tools.allow, ask: policy.tools.ask } as const
  for (const mode of ['allow', 'ask'] as const) {
    for (const k of lists[mode]) {
      if (isCellClass(k)) {
        if (!support.modes[k].includes(mode)) p.push(`${k} tools set to ${mode} are not built for ${label}`)
      } else if (k === 'network' || k === 'search') {
        if (!support.web) p.push(`${k} tools are not built for ${label}`)
      } else if (k !== 'memory' || mode !== 'allow') {
        // The door's notes are its own tool, allowed or off. The launcher writes no other class for any harness.
        p.push(`${k} tools set to ${mode} are not built for ${label}`)
      }
    }
  }
  const granted = (k: SliceClass): boolean => lists.allow.includes(k) || lists.ask.includes(k)
  const anyCellTool = CELL_CLASSES.some(granted)
  if (support.readAllowNeedsNoShell && lists.allow.includes('file_read') && !lists.ask.includes('file_read') && granted('shell')) {
    p.push(`file_read tools set to allow, with a shell, are not built for ${label}`)
  }
  if (!support.commandAllowList && (policy.tools.commands?.allow.length ?? 0) > 0) p.push(`shell commands that run without a yes are not built for ${label}`)
  if (!support.web && (policy.egress.default !== 'deny' || policy.egress.hosts.length > 0)) p.push(`the web is not built for ${label}`)
  if (!support.secondCell) {
    if ((started.reducedRooms ?? []).length > 0) p.push(`a second cell is not built for ${label}`)
    if (anyCellTool && policy.tools.perRoom !== undefined) p.push(`a channel with fewer tools than the agent's own is not built for ${label} with tools`)
    if (anyCellTool && Object.values(policy.surfaces).some((s) => s?.anyoneInAllowedRoom === true || s?.rooms.some((r) => r.anyone === true))) {
      p.push(`a channel that hears anyone is not built for ${label} with tools`)
    }
  }
  if (!support.keepScratch && started.keepScratch === true) p.push(`keeping the scratch folder is not built for ${label}`)
  return p
}
