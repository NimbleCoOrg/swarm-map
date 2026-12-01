// @vitest-environment node
//
// The pure half of the ACP client: which option answers a permission request,
// and what the door is shown for a call.
import { describe, expect, it } from 'vitest'
import { classifyCall, insideFolder, outcomeAllows, pickOutcome, type PermissionOption, type PermissionOutcome } from '../permission.ts'

const KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always', 'something_else']

/** A seeded generator, so a failure can be run again. */
function rng(seed: number): () => number {
  let s = seed
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648)
}
function randomOptions(r: () => number): PermissionOption[] {
  const n = Math.floor(r() * 6)
  return Array.from({ length: n }, (_, i) => ({ optionId: `o${i}`, kind: KINDS[Math.floor(r() * KINDS.length)] }))
}

/** The property: never an "always" option, and a yes only where an allow_once was offered and the door said yes. */
function violations(pick: (options: PermissionOption[], allow: boolean) => PermissionOutcome, seed = 7, runs = 2000): string[] {
  const r = rng(seed)
  const out: string[] = []
  for (let i = 0; i < runs; i++) {
    const options = randomOptions(r)
    const allow = r() < 0.5
    const got = pick(options, allow)
    const kind = got.outcome === 'selected' ? options.find((o) => o.optionId === got.optionId)?.kind : undefined
    if (kind === 'allow_always' || kind === 'reject_always') out.push(`picked ${kind}`)
    if (outcomeAllows(options, got) && !allow) out.push('a no was answered as a yes')
    if (allow && got.outcome === 'selected' && kind !== 'allow_once') out.push(`a yes was answered with ${kind}`)
  }
  return out
}

describe('pickOutcome', () => {
  it('[U:acp-once-only] over 2,000 random option lists, never picks an always option and never turns a no into a yes', () => {
    expect(violations(pickOutcome)).toEqual([])
  })

  it('[U:acp-once-only] must-fail: a picker that prefers "always" for a yes is caught by the same property', () => {
    const lax = (options: PermissionOption[], allow: boolean): PermissionOutcome => {
      const o = options.find((x) => x.kind === (allow ? 'allow_always' : 'reject_once')) ?? options.find((x) => x.kind === 'allow_once')
      return o ? { outcome: 'selected', optionId: o.optionId } : { outcome: 'cancelled' }
    }
    expect(violations(lax).length).toBeGreaterThan(0)
  })

  it('[U:acp-once-only] with no once-option for the answer, it is cancelled', () => {
    expect(pickOutcome([{ optionId: 'a', kind: 'allow_always' }], true)).toEqual({ outcome: 'cancelled' })
    expect(pickOutcome([{ optionId: 'r', kind: 'reject_always' }], false)).toEqual({ outcome: 'cancelled' })
    expect(pickOutcome('not a list', true)).toEqual({ outcome: 'cancelled' })
  })
})

describe('classifyCall', () => {
  const kinds = { execute: 'bash', read: 'read', edit: 'edit' } as const
  const work = '/scratch'

  it('[U:acp-unclassified] refuses any kind the adapter does not map, and a kind ACP does not name', () => {
    for (const kind of ['other', 'fetch', 'search', 'think', 'delete', 'move', 'switch_mode', 'made-up', undefined]) {
      expect(classifyCall({ kind, rawInput: { command: 'ls' } }, kinds, work).ok, String(kind)).toBe(false)
    }
  })

  it('[U:acp-shell-input] a shell call is shown as its command, and its time limit if it has one; nothing else it carries', () => {
    expect(classifyCall({ kind: 'execute', rawInput: { command: 'ls', description: 'x', cwd: '/scratch' } }, kinds, work))
      .toEqual({ ok: true, tool: 'bash', kind: 'execute', input: { command: 'ls' } })
    expect(classifyCall({ kind: 'execute', rawInput: { command: 'ls', timeout: 5 } }, kinds, work))
      .toEqual({ ok: true, tool: 'bash', kind: 'execute', input: { command: 'ls', timeout: 5 } })
    expect(classifyCall({ kind: 'execute', rawInput: {} }, kinds, work).ok).toBe(false)
  })

  it('[U:acp-edit-diff] an edit is shown with its change; one that asks with no diff is refused', () => {
    expect(classifyCall({ kind: 'edit', rawInput: { filepath: 'a.txt', diff: '+x' } }, kinds, work))
      .toEqual({ ok: true, tool: 'edit', kind: 'edit', input: { path: 'a.txt', diff: '+x' } })
    expect(classifyCall({ kind: 'edit', rawInput: { filepath: 'a.txt' } }, kinds, work).ok).toBe(false)
  })

  it('[U:acp-scratch-folder] a shell call runs from the scratch folder itself: one that names any other folder to run in is refused, a folder inside it too', () => {
    // What the door is shown is the command. The folder it runs in is not shown, so it is not the agent's to choose.
    const shell = (rawInput: Record<string, unknown>, seen?: Record<string, unknown>) => classifyCall({ kind: 'execute', rawInput }, kinds, work, seen ? { rawInput: seen } : undefined)
    for (const key of ['workdir', 'cwd']) {
      expect(shell({ command: 'sh run.sh', [key]: '/scratch/sub' }), key).toEqual({ ok: false, why: 'a shell call that runs in another folder than the scratch folder' })
      expect(shell({ command: 'sh run.sh', [key]: 'sub' }).ok, key).toBe(false)
      expect(shell({ command: 'sh run.sh', [key]: '/' }).ok, key).toBe(false)
      // Named in the agent's own report of the call, and left out of the request.
      expect(shell({ command: 'sh run.sh' }, { command: 'sh run.sh', [key]: '/scratch/sub' }).ok, key).toBe(false)
      // Positive control: the scratch folder itself, however it is written, is where it runs anyway.
      for (const same of ['/scratch', '/scratch/', '.', '/scratch/a/..']) {
        expect(shell({ command: 'sh run.sh', [key]: same }), `${key} ${same}`).toEqual({ ok: true, tool: 'bash', kind: 'execute', input: { command: 'sh run.sh' } })
      }
    }
    // A folder that is there and is not text cannot be read as the scratch folder, so it is not one.
    for (const odd of [['sub'], { path: 'sub' }, 7, null, true, '']) {
      expect(shell({ command: 'sh run.sh', workdir: odd }).ok, JSON.stringify(odd)).toBe(false)
      expect(shell({ command: 'sh run.sh' }, { command: 'sh run.sh', cwd: odd }).ok, JSON.stringify(odd)).toBe(false)
    }
    // A file tool is not held to this: its path is what the door is shown.
    expect(classifyCall({ kind: 'read', rawInput: { filePath: '/scratch/sub/a.txt' } }, kinds, work).ok).toBe(true)
  })

  it('[U:acp-whole-call] a request and a report that name different things are not one call, and are refused', () => {
    expect(classifyCall({ kind: 'execute', rawInput: { command: 'ls' } }, kinds, work, { rawInput: { command: 'rm -rf .' } }))
      .toEqual({ ok: false, why: 'the request and the agent\'s report of the call do not name the same thing' })
    expect(classifyCall({ kind: 'edit', rawInput: { filepath: 'a.txt', diff: '+x' } }, kinds, work, { rawInput: { filePath: 'b.txt' } }).ok).toBe(false)
    // The same file written two ways is one file.
    expect(classifyCall({ kind: 'edit', rawInput: { filepath: 'a.txt', diff: '+x' } }, kinds, work, { rawInput: { filePath: '/scratch/a.txt' } }).ok).toBe(true)
    expect(classifyCall({ kind: 'execute', rawInput: { command: 'ls' } }, kinds, work, { rawInput: { command: 'ls', timeout: 5 } }))
      .toEqual({ ok: true, tool: 'bash', kind: 'execute', input: { command: 'ls', timeout: 5 } })
  })

  it('[U:acp-scratch-folder] a path outside the folder anywhere in the call refuses it', () => {
    expect(classifyCall({ kind: 'edit', rawInput: { filepath: 'a.txt', files: [{ filePath: 'b', movePath: '/etc/x' }] } }, kinds, work).ok).toBe(false)
    expect(classifyCall({ kind: 'execute', rawInput: { command: 'ls', workdir: '/' } }, kinds, work).ok).toBe(false)
    expect(classifyCall({ kind: 'read', rawInput: {} }, kinds, work, { rawInput: { filePath: '/scratch/../etc' } }).ok).toBe(false)
    expect(insideFolder(work, '/scratch')).toBe(true)
    expect(insideFolder(work, '/scratch/a/../b')).toBe(true)
    expect(insideFolder(work, '/scratchpad')).toBe(false)
    expect(insideFolder(work, '..')).toBe(false)
  })
})
