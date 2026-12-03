// @vitest-environment node
/**
 * A daily-limits save that needs a restart leaves a marker in Swarm Map's own
 * state, so the warning outlives the page. Each reason is cleared only by a
 * restart that really applies the change: a quick restart reloads the .env
 * (so it clears 'paused' and 'multiplex'), but only a recreate drops a
 * removed line from the container's environment (so only recreate, rebuild
 * and purge clear 'cleared').
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Storage } from '../storage'
import { markRestartPending, readRestartPending, clearRestartPendingOnRestart } from '../restart-pending'
import { HarnessService } from '../harness'
import { DockerService } from '../docker'
import { AuditService } from '../audit'
import { ConfigService } from '../config'
import type { Harness } from '@/lib/types'

vi.mock('../docker')

let dir = ''
let storage: Storage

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
    expect(readRestartPending(storage, 'h_a')).toEqual([])
  })

  it('survives a reload: a fresh Storage on the same dir reads it back', () => {
    markRestartPending(storage, 'h_a', ['paused'])
    expect(readRestartPending(new Storage(dir), 'h_a')).toEqual(['paused'])
  })

  it('adds reasons without duplicates and keeps agents apart', () => {
    markRestartPending(storage, 'h_a', ['paused'])
    markRestartPending(storage, 'h_a', ['cleared', 'paused'])
    markRestartPending(storage, 'h_b', ['multiplex'])
    expect(readRestartPending(storage, 'h_a').sort()).toEqual(['cleared', 'paused'])
    expect(readRestartPending(storage, 'h_b')).toEqual(['multiplex'])
  })

  it('does nothing for an empty list', () => {
    markRestartPending(storage, 'h_a', [])
    expect(fs.existsSync(path.join(dir, 'daily-limits-restart.json'))).toBe(false)
  })

  it('a quick restart clears paused and multiplex, not a cleared value', () => {
    markRestartPending(storage, 'h_a', ['paused', 'multiplex', 'cleared'])
    clearRestartPendingOnRestart(storage, 'h_a', 'quick')
    expect(readRestartPending(storage, 'h_a')).toEqual(['cleared'])
  })

  it.each(['recreate', 'rebuild', 'purge'] as const)('a %s clears every reason', (mode) => {
    markRestartPending(storage, 'h_a', ['paused', 'multiplex', 'cleared'])
    markRestartPending(storage, 'h_b', ['paused'])
    clearRestartPendingOnRestart(storage, 'h_a', mode)
    expect(readRestartPending(storage, 'h_a')).toEqual([])
    expect(readRestartPending(storage, 'h_b')).toEqual(['paused'])
  })
})

describe('HarnessService restarts clear the marker', () => {
  let home = ''
  let docker: DockerService
  let service: HarnessService
  const h = { id: 'h_a', name: 'a', runtime: 'hermes', status: 'running', composeFile: '/c.yml', serviceName: 'hermes-a' } as Harness

  beforeEach(() => {
    home = path.join(dir, 'home')
    fs.mkdirSync(home)
    vi.spyOn(os, 'homedir').mockReturnValue(home)
    docker = new DockerService()
    service = new HarnessService(storage, docker, new AuditService(storage), new ConfigService(storage))
    vi.spyOn(service, 'get').mockReturnValue(h)
    vi.spyOn(service, 'list').mockReturnValue([h])
    markRestartPending(storage, 'h_a', ['paused', 'cleared'])
  })

  it('a recreate through restart() clears every reason', () => {
    service.restart('h_a', 'recreate')
    expect(readRestartPending(storage, 'h_a')).toEqual([])
  })

  it('a quick restart through restart() leaves a cleared value pending', () => {
    service.restart('h_a', 'quick')
    expect(readRestartPending(storage, 'h_a')).toEqual(['cleared'])
  })

  it('a failed restart clears nothing', () => {
    vi.mocked(docker.restart).mockImplementation(() => { throw new Error('compose failed') })
    expect(() => service.restart('h_a', 'recreate')).toThrow()
    expect(readRestartPending(storage, 'h_a').sort()).toEqual(['cleared', 'paused'])
  })

  it('restart-all (quick) clears paused only', () => {
    service.restartRunning({ force: true })
    expect(readRestartPending(storage, 'h_a')).toEqual(['cleared'])
  })
})
