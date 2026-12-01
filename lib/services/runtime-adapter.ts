/**
 * ContainerRuntimeAdapter — the container-runtime seam.
 *
 * HSM's discovery/detail code currently hardcodes Hermes assumptions inline
 * (the `hermes-`/`seraph-` name gate, `~/.hermes*` data dir, the SOUL/model
 * readers). This interface factors those out so `HarnessService.discover()`
 * dispatches on a runtime adapter instead of branching on string prefixes —
 * making room for `claude-code-proxy`/`custom` later.
 *
 * SCOPE (slice A1 / design Phase 2): the full container surface — discovery
 * (slice 1) plus provisioning (`serviceName`, `generateCompose`, `scaffold`)
 * and the CD image-ref rewrite (`readImageRef`/`setImageRef`,
 * `defaultImageRepo`). The Hermes implementation delegates to the same module
 * functions the call sites used inline, so extraction is behavior-preserving.
 *
 * This interface is exclusively the *container* seam. A runtime with no
 * registered adapter is never driven: see RETIRED_RUNTIMES and
 * UnsupportedRuntimeError below.
 */

import type { Harness } from '@/lib/types'
import type { ComposeOptions } from './harness-compose'

export interface ContainerRuntimeAdapter {
  /** The `runtime` value stamped on harnesses this adapter discovers. */
  runtime: Harness['runtime']

  /**
   * Discovery gate: does this live container belong to this runtime? Replaces
   * the inline `containerName.startsWith('hermes-')` test in discover().
   */
  matches(containerName: string): boolean

  /** Where the agent's world lives on disk (SOUL.md, config). */
  dataDir(serviceName: string, containerName: string): string

  /** Short persona/identity string read off the data dir. */
  readPersona(dataDir: string): string

  /** Configured model handles read off the data dir. */
  readModels(dataDir: string): string[]

  // --- Provisioning (Phase 2) ---

  /** Compose service/container name for an agent name (Hermes: `hermes-<name>`). */
  serviceName(name: string): string

  /** Render the standalone compose file for a new agent of this runtime. */
  generateCompose(name: string, port: number, dataDir: string, options?: ComposeOptions): string

  /** Write the scaffold files for a brand-new agent data directory. */
  scaffold(
    dataDir: string,
    name: string,
    port: number,
    opts?: { selection?: { surface: 'private' | 'team' | 'public'; packs: string[] }; searchBackend?: string },
  ): Promise<void>

  // --- CD image-ref rewrite (Phase 2) ---

  /** The image ref the agent service in this compose currently runs, or null if it builds from source. */
  readImageRef(compose: string): string | null

  /** Rewrite the agent service's source block to `image: <ref>`, returning the new compose text. */
  setImageRef(compose: string, ref: string): string

  /** Registry repo the CD path resolves `:latest` against when no pin exists. */
  defaultImageRepo: string
}

/**
 * Runtimes Swarm Map once tagged rows with and no longer drives. A stored row
 * carrying one of these is kept, labelled, and never handed to an adapter.
 * The value is the one-line reason shown to the operator.
 */
export const RETIRED_RUNTIMES: Readonly<Record<string, string>> = {
  letta: 'Retired runtime: the old self-hosted Letta server path was removed. Swarm Map no longer manages this row.',
  'letta-server': 'Retired runtime: the old self-hosted Letta server path was removed. Swarm Map no longer manages this row.',
}

// Runtime tags that have a registered container adapter. Hermes is built in;
// HarnessService adds to this when an adapter is registered. It lives here,
// not beside the adapters, so the question can be asked without loading
// HarnessService.
const drivableRuntimes = new Set<string>(['hermes'])

export function markRuntimeDrivable(runtime: string): void {
  drivableRuntimes.add(runtime)
}

/**
 * Why a stored runtime tag cannot be driven, or null when it can. A row with
 * no tag is Hermes (rows written before the `runtime` field existed), and so
 * is one whose tag is null. Any other tag must have a registered adapter.
 * There is no fallback, and nothing but the tag is looked at.
 */
export function unsupportedRuntimeReason(runtime?: string | null): 'retired' | 'unknown' | null {
  if (runtime == null) return null
  if (drivableRuntimes.has(runtime)) return null
  return Object.hasOwn(RETIRED_RUNTIMES, runtime) ? 'retired' : 'unknown'
}

/**
 * Why a stored ROW cannot be driven, or null when it can: its tag, and only
 * its tag. `runtime` is the label to show for it.
 */
export function unsupportedRowReason(
  row: { runtime?: string | null } | undefined,
): { reason: 'retired' | 'unknown'; runtime: string } | null {
  const reason = unsupportedRuntimeReason(row?.runtime)
  return reason ? { reason, runtime: String(row?.runtime) } : null
}

/** One sentence for the UI and for a refused request. */
export function unmanagedRowNote(u: { reason: 'retired' | 'unknown'; runtime: string }): string {
  return u.reason === 'retired'
    ? RETIRED_RUNTIMES[u.runtime]
    : `Unknown runtime "${u.runtime}". Swarm Map does not manage this row.`
}

/**
 * Thrown instead of quietly treating a row as Hermes. `reason` is 'retired'
 * for a tag in RETIRED_RUNTIMES and 'unknown' for anything else that has no
 * registered adapter.
 */
export class UnsupportedRuntimeError extends Error {
  constructor(
    readonly runtime: string,
    readonly reason: 'retired' | 'unknown',
  ) {
    super(
      reason === 'retired'
        ? `Runtime "${runtime}" is retired. Swarm Map no longer manages it and will not treat it as Hermes.`
        : `Unknown runtime "${runtime}": no adapter is registered for it, and Swarm Map will not treat it as Hermes.`,
    )
    this.name = 'UnsupportedRuntimeError'
  }
}

/** A stored row Swarm Map keeps but does not manage. See HarnessService.listRetired(). */
export interface RetiredHarnessRow {
  id: string
  name: string
  /** The tag as stored. */
  runtime: string
  reason: 'retired' | 'unknown'
  /** One plain sentence for the UI. */
  note: string
}

// --- Door agents -------------------------------------------------------------
//
// A door agent's harness sits in a sealed cell, and a small guard process (the
// door) owns its chat connection, its keys and its rules. It has no container
// adapter, on purpose: every Hermes path treats its stored row like any other
// tag it cannot drive and leaves it alone. Door agents are listed and driven
// through DoorRuntimeAdapter instead (lib/services/door-agents.ts).

/** Runtime tags of agents that run behind a door. */
export const DOOR_RUNTIMES = ['pi', 'letta-code', 'opencode'] as const
export type DoorRuntime = (typeof DOOR_RUNTIMES)[number]

export function isDoorRuntime(runtime: unknown): runtime is DoorRuntime {
  return typeof runtime === 'string' && (DOOR_RUNTIMES as readonly string[]).includes(runtime)
}

/** What the door says about itself. Nothing here is guessed. */
export interface DoorStatus {
  /** Running means the door's own process is alive and on record. */
  state: 'running' | 'stopped'
  pid?: number
  startedAt?: string
  /**
   * Whether the cell was shown sealed by the last dry run: true, false, or
   * null when no dry run has been made yet.
   */
  cellSealed: boolean | null
  sealCheckedAt?: string
  /** Whether the running door was started from the rules now on record. Null when stopped. */
  rulesInForce: boolean | null
  /**
   * Who started the door that is running, and so who starts it again if it
   * exits. `page`: Swarm Map started it, as a plain background process that
   * nothing restarts. `supervisor`: its parent is a process supervisor.
   * `elsewhere`: Swarm Map has no note that it started it and no supervisor
   * was seen, as when it was started from a command line, or from the page
   * before Swarm Map kept that note. Null when stopped.
   */
  startedBy: 'page' | 'supervisor' | 'elsewhere' | null
  /**
   * The second cell, for the channels with fewer tools than the agent's own: built with no shell or
   * file tools. Running, it is there when the run has one; stopped, when the rules on record would
   * start one. Left out, there is one cell.
   */
  secondCell?: { channels: number }
}

/**
 * Who a start or a save left running the door. `page`: a background process this page started.
 * `supervisor`: the supervisor app named, asked to start it again on the start script as written.
 */
export type DoorStarted = { by: 'page' } | { by: 'supervisor'; supervisor: string }

/** Spend from the door's ledger. Null means the door keeps no such figure, or has none yet. */
export interface DoorUsage {
  /** The calendar month the figures are for, in UTC, as `2026-11`. */
  month: string
  spentThisMonthUsd: number | null
  budgetMonthlyUsd: number | null
  costToday: null
  invocations: null
}

/** The lifecycle seam for door agents: one implementation per launcher. */
export interface DoorRuntimeAdapter {
  /** Run the dry run, and start the door only if it ends ready. Says who started it: the page, or a supervisor asked to. */
  start(id: string): Promise<DoorStarted>
  stop(id: string): Promise<void>
  status(id: string): DoorStatus
  /** The tail of the door's own log. */
  logs(id: string, lines: number): string
  /** The door's decisions, newest first. Ids and sizes, never message text. */
  receipts(id: string, last: number): unknown[]
  usage(id: string): DoorUsage
}
