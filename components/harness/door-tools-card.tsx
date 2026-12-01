'use client'

import { useState } from 'react'
import { parseWebEntry, SUGGESTED_WEB } from '@/lib/core/tools/web'
import { SHIPPED_ALLOW, SHIPPED_BLOCK } from '@/lib/core/tools/command-defaults'
import { channelIdsOf, channelRulesOf } from '@/lib/lab/pi-discord/channels'
import type { LabConfig, ToolsConfig } from '@/lib/lab/pi-discord/config'
import { DEFAULT_HARNESS, harnessFacts, hasCellTools, toolSupport, type LauncherHarness } from '@/lib/lab/pi-discord/harnesses'

/**
 * The Tools card on a door agent's Rules tab. Three classes of tool, each
 * off, asking an admin, or allowed. All off by default. It edits the `tools`
 * part of the rules record and nothing else; what the choices mean is decided
 * by the launcher's own parser and by the door, never here.
 *
 * Which choices an agent's harness is given comes from the launcher's own
 * table (harnesses.ts, plain data), so the card offers what the parser takes.
 * From the launcher's config code only types are imported: it hashes records,
 * which a page has no use for. The three class names and the defaults are
 * written out here, and a test holds them to the launcher's.
 */

type ToolClass = ToolsConfig['enabled'][number]
type Mode = 'never' | 'ask' | 'allow'

export const TOOL_ROWS: { key: ToolClass; label: string; hint: string }[] = [
  { key: 'file_read', label: 'Read files', hint: 'Read and list files in its scratch folder.' },
  { key: 'file_write', label: 'Write files', hint: 'Write and edit files in its scratch folder.' },
  { key: 'shell', label: 'Shell', hint: 'Run commands inside its sealed cell. No network, no secrets, nothing of this machine.' },
]
const EMPTY: ToolsConfig = { enabled: [], mode: {}, approvalSeconds: 120 }

/**
 * How one class is set: off unless it is switched on, then its mode, or the default for its class.
 * Writing files asks by default when the shell asks, as in the launcher. For a harness whose
 * omitted modes ask, or one that is not given the default, it is `ask`, as in the launcher too.
 */
export function modeOf(tools: ToolsConfig | undefined, key: ToolClass, harness: LauncherHarness = DEFAULT_HARNESS): Mode {
  const t = tools ?? EMPTY
  if (!t.enabled.includes(key)) return 'never'
  const support = toolSupport(harness)
  const shell = (): Mode => modeOf(t, 'shell', harness)
  const usual: Mode = key === 'shell' ? 'ask' : key === 'file_read' ? (support.readAllowNeedsNoShell && shell() !== 'never' ? 'ask' : 'allow') : shell() === 'ask' ? 'ask' : 'allow'
  return t.mode[key] ?? (support.omittedModeAsks || (usual === 'allow' && !support.modes[key].includes('allow')) ? 'ask' : usual)
}

/**
 * Whether a choice is one the launcher takes. A shell that asks with file writing that does not is
 * refused there: a yes to `sh run.sh` would run whatever the agent wrote into run.sh unseen. So is a
 * mode the agent's harness is not given, and, for a harness that reads a path as it is written,
 * reading files without asking while the shell is on.
 */
export function mayChoose(tools: ToolsConfig | undefined, key: ToolClass, mode: Mode, harness: LauncherHarness = DEFAULT_HARNESS): boolean {
  if (mode === 'never') return true
  const support = toolSupport(harness)
  if (!support.modes[key].includes(mode)) return false
  if (key === 'file_read' && mode === 'allow' && support.readAllowNeedsNoShell && modeOf(tools, 'shell', harness) !== 'never') return false
  return !(key === 'file_write' && mode === 'allow' && modeOf(tools, 'shell', harness) === 'ask')
}

/**
 * The tools part of the rules with one class set. A class that is off is taken off both lists.
 * Setting the shell to ask brings file writing that was allowed down to ask with it. For a harness
 * that reads a path as it is written, switching the shell on brings reading files down to ask too.
 */
export function withMode(tools: ToolsConfig | undefined, key: ToolClass, mode: Mode, harness: LauncherHarness = DEFAULT_HARNESS): ToolsConfig {
  const t = tools ?? EMPTY
  const enabled = TOOL_ROWS.map((r) => r.key).filter((k) => (k === key ? mode !== 'never' : t.enabled.includes(k)))
  const modes = { ...t.mode }
  if (mode === 'never') delete modes[key]
  else modes[key] = mode
  if (key === 'shell' && mode === 'ask' && modeOf(t, 'file_write', harness) === 'allow') modes.file_write = 'ask'
  if (key === 'shell' && mode !== 'never' && toolSupport(harness).readAllowNeedsNoShell && modeOf(t, 'file_read', harness) === 'allow') modes.file_read = 'ask'
  return { ...t, enabled, mode: modes }
}

type WebConfig = NonNullable<ToolsConfig['web']>
/**
 * The tools part with the web changed. `null` switches it off. Entries are kept once each. With no
 * site listed, the public web off and search off, there is no web, and the part is left out.
 * `keep` keeps it even with nothing on yet: choosing "Listed sites" before adding one.
 */
export function withWeb(tools: ToolsConfig | undefined, patch: Partial<WebConfig> | null, keep = false): ToolsConfig {
  const t = tools ?? EMPTY
  const { web: old, ...rest } = t
  if (patch === null) return rest
  const next: WebConfig = { ...(old ?? { allow: [] }), ...patch }
  next.allow = [...new Set(next.allow)]
  if (next.search !== true) delete next.search
  // 'ask' is the default: only 'open' is written.
  if (next.anyoneRooms !== 'open') delete next.anyoneRooms
  const on = next.allow.length > 0 || next.mode === 'public' || next.search === true
  return on || keep ? { ...rest, web: next } : rest
}

/**
 * The command lists the shell is held to: the record's own, or the shipped ones (as in the launcher).
 * For a harness with no list of commands that skip the yes, that list is empty.
 */
export function commandsOf(tools: ToolsConfig | undefined, harness: LauncherHarness = DEFAULT_HARNESS): { allow: string[]; block: string[] } {
  const lists = tools?.commands ?? { allow: [...SHIPPED_ALLOW], block: [...SHIPPED_BLOCK] }
  return toolSupport(harness).commandAllowList ? lists : { allow: [], block: lists.block }
}

/** One list of command names from what was typed: split on spaces and commas. The launcher checks each name. */
export const namesIn = (text: string): string[] => text.split(/[\s,]+/).filter((n) => n !== '')

const inputClass = 'rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm'

export function DoorToolsCard({ rules, harness = DEFAULT_HARNESS, onChange, searchKeyFile, onSearchKeyFile }: {
  rules: LabConfig
  /** The agent's harness. The card offers the tools and the modes the launcher gives it, and no other. Left out, Pi. */
  harness?: LauncherHarness
  onChange: (tools: ToolsConfig) => void
  /** The search key file's path, kept with the record's other secret paths, never in the rules. */
  searchKeyFile?: string
  onSearchKeyFile?: (path: string) => void
}) {
  const tools = rules.tools
  const anyone = rules.discord.anyoneInChannel
  const support = toolSupport(harness)
  const label = harnessFacts(harness).label
  const noCellTools = !hasCellTools(harness)
  const noWeb = !support.web
  // With no second cell, a channel that hears anyone, or one with fewer tools, would share a cell with the tools.
  const unevenChannels = !support.secondCell && channelIdsOf(rules).slice(1).some((id) => { const c = channelRulesOf(rules, id); return c.anyoneInChannel || c.tools !== 'inherit' })
  const off = anyone || noCellTools || unevenChannels
  const web = tools?.web
  const webAllow = web?.allow ?? []
  const webOn = web !== undefined
  const asks = TOOL_ROWS.some((r) => modeOf(tools, r.key, harness) === 'ask') || (webOn && web?.approval === 'ask')
  const [entry, setEntry] = useState('')
  const read = entry.trim() === '' ? undefined : parseWebEntry(entry)
  const add = (more: string[]) => onChange(withWeb(tools, { allow: [...webAllow, ...more] }))
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3" data-testid="door-tools-card">
      <h3 className="font-medium text-sm">Tools</h3>
      <p className="text-xs text-muted-foreground">
        Off by default. Every tool runs inside the agent&apos;s sealed cell: a small scratch folder that is {tools?.keepScratch ? 'kept when it stops (see Memory)' : 'emptied when it stops'}, no network, no secrets.
        With &quot;Ask an admin&quot;, the door posts exactly what the agent wants to run in the channel, and it runs only if an admin replies approve or reacts ✅.
      </p>
      {noCellTools ? (
        <p role="note" className="text-xs text-amber-600">
          The launcher gives {label} no tools.
        </p>
      ) : anyone ? (
        <p role="note" className="text-xs text-amber-600">
          This agent hears anyone in the channel, so it gets no tools in its cell. Name who it hears to switch one on.{noWeb ? '' : ' It can still read listed web pages.'}
        </p>
      ) : unevenChannels && (
        <p role="note" className="text-xs text-amber-600">
          {label} has one cell for every channel, so an agent with a channel that hears anyone, or one with fewer tools, gets no shell or file tools. Make each channel as the agent&apos;s own to switch one on.
        </p>
      )}
      {TOOL_ROWS.map((row) => (
        <div key={row.key} className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm">{row.label}</p>
            <p className="text-xs text-muted-foreground">{row.hint}</p>
          </div>
          <select
            name={`tools.${row.key}`} aria-label={row.label} className={inputClass} disabled={off}
            value={off ? 'never' : modeOf(tools, row.key, harness)}
            onChange={(e) => onChange(withMode(tools, row.key, e.target.value as Mode, harness))}
          >
            <option value="never">Off</option>
            <option value="ask" disabled={!mayChoose(tools, row.key, 'ask', harness)}>Ask an admin</option>
            <option value="allow" disabled={!mayChoose(tools, row.key, 'allow', harness)}>Allow</option>
          </select>
        </div>
      ))}
      {!off && support.modes.shell.includes('allow') && modeOf(tools, 'shell', harness) === 'ask' && modeOf(tools, 'file_write', harness) !== 'never' && (
        <p className="text-xs text-muted-foreground">
          While the shell asks, writing files asks too: an admin is shown a command, not the files it runs.
        </p>
      )}
      {!off && !support.modes.shell.includes('allow') && (
        <p className="text-xs text-muted-foreground">
          {label} runs its own tools, so every shell command and every file write waits for an admin, and reading files does too while the shell is on.
          A file write is shown as its change. A shell command&apos;s time and output limits are {label}&apos;s own.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        A yes to a shell command is a yes to whatever it leaves behind in the cell, running or written, until the agent is stopped.
      </p>
      <div className="space-y-2 border-t border-[var(--border)] pt-3" data-testid="door-web">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm">Web</p>
            <p className="text-xs text-muted-foreground">
              Off by default. The door reads a page for the agent, never the cell: read-only, no logins or cookies, private and local addresses always refused.
              &quot;Listed sites&quot; reads only the sites below; a host is matched exactly, and a path allows only what is under it. &quot;Public web&quot; reads any public address.
              What a page says goes to the model as untrusted text, never into the channel.
            </p>
          </div>
          <select
            name="tools.web.mode" aria-label="Web" className={inputClass} disabled={noWeb}
            value={webOn ? (web?.mode ?? 'allowlist') : 'off'}
            onChange={(e) => onChange(e.target.value === 'off' ? withWeb(tools, null) : withWeb(tools, { mode: e.target.value as 'allowlist' | 'public' }, true))}
          >
            <option value="off">Off</option>
            <option value="allowlist">Listed sites</option>
            <option value="public">Public web</option>
          </select>
        </div>
        {noWeb && !noCellTools && (
          <p role="note" className="text-xs text-muted-foreground">The web and web search are not built for {label}.</p>
        )}
        {webOn && (
          <label className="flex items-center justify-between gap-4">
            <span className="text-sm">Each address or search</span>
            <select
              name="tools.web.approval" aria-label="Each address or search" className={inputClass} disabled={noWeb}
              value={web?.approval ?? 'allow'} onChange={(e) => onChange(withWeb(tools, { approval: e.target.value as 'allow' | 'ask' }))}
            >
              <option value="ask">Ask an admin</option>
              <option value="allow">Allow</option>
            </select>
          </label>
        )}
        {webOn && web?.mode === 'public' && (
          <p role="note" className="text-xs text-amber-600">The public web is on: the agent can read any public page, and what it puts in an address reaches that site.</p>
        )}
        {webOn && web?.mode === 'public' && (
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-sm">Public rooms</p>
              <p className="text-xs text-muted-foreground">
                Where anyone is heard (this agent, if it hears anyone, or a channel that does). &quot;Ask for each address&quot; holds every address there for an admin&apos;s yes.
                &quot;Open web&quot; reads it there with no yes: for an invite-only community where the agent holds no keys. Shell and file tools stay off there either way.
              </p>
            </div>
            <select
              name="tools.web.anyoneRooms" aria-label="Public rooms" className={inputClass} disabled={noWeb}
              value={web?.anyoneRooms ?? 'ask'} onChange={(e) => onChange(withWeb(tools, { anyoneRooms: e.target.value as 'ask' | 'open' }))}
            >
              <option value="ask">Ask for each address</option>
              <option value="open">Open web</option>
            </select>
          </div>
        )}
        {webOn && web?.mode === 'public' && web?.anyoneRooms === 'open' && (
          <p role="note" className="text-xs text-amber-600">Anyone the agent hears can send it to any public address, with no admin asked.</p>
        )}
        {web?.mode !== 'public' && webAllow.length > 0 && (
          <ul className="flex flex-wrap gap-1.5" aria-label="Allowed sites">
            {webAllow.map((site) => (
              <li key={site} className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2 py-0.5 text-xs">
                <span>{site}</span>
                <button type="button" aria-label={`Remove ${site}`} disabled={noWeb}
                  onClick={() => onChange(withWeb(tools, { allow: webAllow.filter((s) => s !== site) }))}>×</button>
              </li>
            ))}
          </ul>
        )}
        {!noWeb && web?.mode !== 'public' && (
          <>
            <div className="flex gap-2">
              <input
                name="tools.web.add" aria-label="Add a site" placeholder="en.wikipedia.org or github.com/some-org" className={`flex-1 ${inputClass}`}
                value={entry} onChange={(e) => setEntry(e.target.value)}
              />
              <button type="button" className={inputClass} disabled={!read || 'problem' in read}
                onClick={() => { if (read && !('problem' in read)) { add([`${read.host}${read.path}`]); setEntry('') } }}>Add</button>
            </div>
            {read && 'problem' in read && <p className="text-xs text-amber-600">That is not a site the door takes: {read.problem}.</p>}
            <div className="flex flex-wrap gap-1.5" aria-label="Suggested sites">
              {SUGGESTED_WEB.filter((s) => !s.entries.every((e) => webAllow.includes(e))).map((s) => (
                <button key={s.label} type="button" title={s.entries.join(', ')}
                  className="rounded-full border border-dashed border-[var(--border)] px-2 py-0.5 text-xs text-muted-foreground"
                  onClick={() => add(s.entries)}>+ {s.label}</button>
              ))}
            </div>
          </>
        )}
        <label className="flex items-center gap-2">
          <input type="checkbox" name="tools.web.search" disabled={noWeb} checked={web?.search === true}
            onChange={(e) => onChange(withWeb(tools, { search: e.target.checked }))} />
          <span className="text-sm">Web search (Brave)</span>
        </label>
        {web?.search === true && onSearchKeyFile && (
          <label className="block space-y-1">
            <span className="text-sm">Search key file</span>
            <input name="secrets.searchKeyFile" className={`w-full ${inputClass}`} placeholder="/full/path/to/the/file"
              value={searchKeyFile ?? ''} onChange={(e) => onSearchKeyFile(e.target.value)} />
            <span className="block text-xs text-muted-foreground">
              A file only you can read, outside the repo, holding the key. Only the door reads it; the agent never sees it.
              Results come back as titles, addresses and snippets, and a result is read only if the setting above allows it.
            </span>
          </label>
        )}
      </div>
      {!off && modeOf(tools, 'shell', harness) !== 'never' && (
        <CommandLists tools={tools ?? EMPTY} harness={harness} asks={modeOf(tools, 'shell', harness) === 'ask'} onChange={onChange} />
      )}
      {asks && !(noCellTools && noWeb) && (
        <label className="block space-y-1">
          <span className="text-sm">Seconds an admin has to answer</span>
          <input
            type="number" name="tools.approvalSeconds" min={10} max={600} step={1} className={`w-full ${inputClass}`}
            value={Number.isFinite((tools ?? EMPTY).approvalSeconds) ? (tools ?? EMPTY).approvalSeconds : ''}
            onChange={(e) => onChange({ ...(tools ?? EMPTY), approvalSeconds: e.target.value === '' ? Number.NaN : Number(e.target.value) })}
          />
          <span className="block text-xs text-muted-foreground">10 to 600. With no answer by then, the call does not run.</span>
        </label>
      )}
    </div>
  )
}

/**
 * The command policy, as three lists: what runs without asking, what never runs, and everything else,
 * which asks. A command runs without asking only if every part of it is on the first list and it
 * writes nothing; one with anything on the second never runs. The door reads the command; this only
 * edits the two lists.
 */
function CommandLists({ tools, harness, asks, onChange }: { tools: ToolsConfig; harness: LauncherHarness; asks: boolean; onChange: (tools: ToolsConfig) => void }) {
  const lists = commandsOf(tools, harness)
  const set = (key: 'allow' | 'block', text: string): void => onChange({ ...tools, commands: { ...lists, [key]: namesIn(text) } })
  const shipped = tools.commands === undefined
  // A harness with no list of commands that skip the yes has one list: what never runs.
  const skipsYes = toolSupport(harness).commandAllowList
  return (
    <div className="space-y-2 border-t border-[var(--border)] pt-3" data-testid="door-command-lists">
      <p className="text-sm">Shell commands</p>
      {(skipsYes ? ['allow', 'block'] as const : ['block'] as const).map((key) => (
        <label key={key} className="block space-y-1">
          <span className="text-xs">{key === 'allow' ? 'Run without asking' : 'Never run'}</span>
          <textarea
            name={`tools.commands.${key}`} rows={2} className={`w-full font-mono ${inputClass}`}
            // Typed freely, and read when the field is left, so a space being typed is not taken away.
            key={`${key}:${lists[key].join(' ')}`} defaultValue={lists[key].join(' ')}
            onBlur={(e) => { if (namesIn(e.target.value).join(' ') !== lists[key].join(' ')) set(key, e.target.value) }}
          />
        </label>
      ))}
      {skipsYes ? (
        <p className="text-xs">
          <span className="font-medium">{asks ? 'Ask an admin:' : 'Run, as the shell is allowed:'}</span> every other command, and any command with a part not on the first list, a substitution, or a write to a file.
        </p>
      ) : (
        <p className="text-xs">
          <span className="font-medium">Ask an admin:</span> every other command. None runs without a yes.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Deleting folders outside the scratch folder never runs either.{skipsYes ? ' A shell, an interpreter or a wrapper (sh, bash, python, env, xargs) cannot be on the first list.' : ''}
      </p>
      {!shipped && (
        <button type="button" className="text-xs underline" onClick={() => { const { commands: _drop, ...rest } = tools; void _drop; onChange(rest) }}>
          Use the shipped lists
        </button>
      )}
    </div>
  )
}
