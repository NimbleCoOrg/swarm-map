// @vitest-environment node
/**
 * A daily-limits save that needs a restart leaves a marker in Swarm Map's own
 * state, so the warning outlives the page. A marker resolves itself from what
 * the container did, not from a restart being asked for: paused and multiplex
 * once the container has started since, cleared once it was created since,
 * and paused also on a later UTC day. A corrupt store never throws.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Storage } from '../storage'
import { markRestartPending, readRestartPending, parseContainerTimes } from '../restart-pending'

let dir = ''
let storage: Storage
const T = Date.parse('2030-01-15T12:00:00Z')
const file = () => path.join(dir, 'daily-limits-restart.json')

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-restart-pending-'))
  storage = new Storage(dir)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('restart-pending marker', () => {
  it('is empty for an agent with nothing pending', () => {
    expect(readRestartPending(storage, 'h_a', null, T)).toEqual([])
  })

  it('survives a reload: a fresh Storage on the same dir reads it back', () => {
    markRestartPending(storage, 'h_a', ['paused'], T)
    expect(readRestartPending(new Storage(dir), 'h_a', null, T)).toEqual(['paused'])
  })

  it('keeps agents apart and does not duplicate a reason', () => {
    markRestartPending(storage, 'h_a', ['paused'], T)
    markRestartPending(storage, 'h_a', ['cleared', 'paused'], T)
    markRestartPending(storage, 'h_b', ['multiplex'], T)
    expect(readRestartPending(storage, 'h_a', null, T).sort()).toEqual(['cleared', 'paused'])
    expect(readRestartPending(storage, 'h_b', null, T)).toEqual(['multiplex'])
  })

  it('writes nothing for an empty list', () => {
    markRestartPending(storage, 'h_a', [], T)
    expect(fs.existsSync(file())).toBe(false)
  })

  it('stays pending while the container start is older than the marker, and resolves once it is newer', () => {
    markRestartPending(storage, 'h_a', ['paused', 'multiplex'], T)
    expect(readRestartPending(storage, 'h_a', { startedAt: T - 1000, createdAt: T - 1000 }, T).sort()).toEqual(['multiplex', 'paused'])
    expect(readRestartPending(storage, 'h_a', { startedAt: T + 1000, createdAt: T - 1000 }, T + 2000)).toEqual([])
  })

  it('resolves a cleared value only on a new container, not a new start', () => {
    markRestartPending(storage, 'h_a', ['cleared'], T)
    expect(readRestartPending(storage, 'h_a', { startedAt: T + 1000, createdAt: T - 1000 }, T + 2000)).toEqual(['cleared'])
    expect(readRestartPending(storage, 'h_a', { startedAt: T + 1000, createdAt: T + 500 }, T + 2000)).toEqual([])
  })

  it('stays pending when the container times are unknown', () => {
    markRestartPending(storage, 'h_a', ['cleared'], T)
    expect(readRestartPending(storage, 'h_a', null, T + 2000)).toEqual(['cleared'])
    expect(readRestartPending(storage, 'h_a', {}, T + 2000)).toEqual(['cleared'])
  })

  it('drops paused after UTC midnight, but not the other reasons', () => {
    const lateEvening = Date.parse('2030-01-15T23:59:00Z')
    markRestartPending(storage, 'h_a', ['paused', 'cleared'], lateEvening)
    expect(readRestartPending(storage, 'h_a', null, Date.parse('2030-01-15T23:59:59Z')).sort()).toEqual(['cleared', 'paused'])
    expect(readRestartPending(storage, 'h_a', null, Date.parse('2030-01-16T00:00:01Z'))).toEqual(['cleared'])
  })

  it('a reason marked again takes the new time', () => {
    markRestartPending(storage, 'h_a', ['cleared'], T)
    markRestartPending(storage, 'h_a', ['cleared'], T + 5000)
    expect(readRestartPending(storage, 'h_a', { createdAt: T + 1000 }, T + 6000)).toEqual(['cleared'])
  })

  it.each([
    ['a bare string', { h_a: 'paused' }],
    ['a number', 42],
    ['an unknown reason', { h_a: [{ reason: 'reboot', markedAt: T }] }],
    ['entries without a time', { h_a: [{ reason: 'paused' }] }],
    ['not json', null],
  ])('reads a corrupt store (%s) as nothing pending, and can still mark', (_label, content) => {
    fs.writeFileSync(file(), content === null ? '{not json' : JSON.stringify(content))
    expect(readRestartPending(storage, 'h_a', null, T)).toEqual([])
    markRestartPending(storage, 'h_a', ['cleared'], T)
    expect(readRestartPending(storage, 'h_a', null, T)).toEqual(['cleared'])
  })

  it('keeps the known entries of a partly corrupt store', () => {
    fs.writeFileSync(file(), JSON.stringify({ h_a: [{ reason: 'reboot', markedAt: T }, { reason: 'cleared', markedAt: T }] }))
    expect(readRestartPending(storage, 'h_a', null, T)).toEqual(['cleared'])
  })

  it('never throws into its caller when the store cannot be written', () => {
    vi.spyOn(storage, 'write').mockImplementation(() => { throw new Error('read-only file system') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => markRestartPending(storage, 'h_a', ['paused'], T)).not.toThrow()
    expect(warn).toHaveBeenCalled()
  })
})

describe('parseContainerTimes', () => {
  it('reads docker inspect times, and treats a never-started container as unknown', () => {
    expect(parseContainerTimes({ startedAt: '2030-01-15T12:00:00.123456789Z', createdAt: '2030-01-15T11:00:00Z' }))
      .toEqual({ startedAt: Date.parse('2030-01-15T12:00:00.123Z'), createdAt: Date.parse('2030-01-15T11:00:00Z') })
    expect(parseContainerTimes({ startedAt: '0001-01-01T00:00:00Z', createdAt: '' })).toEqual({ startedAt: undefined, createdAt: undefined })
    expect(parseContainerTimes(null)).toBeNull()
  })
})
