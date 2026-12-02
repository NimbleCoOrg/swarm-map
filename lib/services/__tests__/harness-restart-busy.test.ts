// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { HarnessService, readAgentActivity } from '../harness'
import { Storage } from '../storage'
import { DockerService } from '../docker'
import { AuditService } from '../audit'
import { ConfigService } from '../config'
import type { Harness } from '@/lib/types'
import fs from 'fs'
import path from 'path'
import os from 'os'

vi.mock('../docker')

// Log timestamps are UTC with no zone marker.
function stamp(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '').replace('.', ',')
}

describe('restart busy guard in HarnessService', () => {
  let tmpDir: string
  let home: string
  let storage: Storage
  let docker: DockerService
  let service: HarnessService

  function writeLog(name: string, text: string) {
    const dir = path.join(home, `.hermes-${name}`, 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'agent.log'), text)
  }

  function harness(name: string, extra: Partial<Harness> = {}): Harness {
    return { id: `h_${name}`, name, runtime: 'hermes', status: 'running', composeFile: '/c.yml', serviceName: `hermes-${name}`, ...extra } as Harness
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-busy-'))
    home = path.join(tmpDir, 'home')
    fs.mkdirSync(home)
    vi.spyOn(os, 'homedir').mockReturnValue(home)
    storage = new Storage(tmpDir)
    docker = new DockerService()
    service = new HarnessService(storage, docker, new AuditService(storage), new ConfigService(storage))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('reads a busy agent from the tail of its agent.log', () => {
    const now = Date.now()
    writeLog('busy', `${stamp(now - 5_000)} INFO [s] agent.tool_executor: tool terminal completed (0.11s, 539 chars)\n`)
    expect(readAgentActivity(harness('busy'), now).busy).toBe(true)
  })

  it('treats a missing log as not busy', () => {
    expect(readAgentActivity(harness('nolog'))).toEqual({ busy: false, lastActivityAt: null })
  })

  it('treats an unreadable log path as not busy', () => {
    fs.mkdirSync(path.join(home, '.hermes-dir', 'logs', 'agent.log'), { recursive: true })
    expect(readAgentActivity(harness('dir'))).toEqual({ busy: false, lastActivityAt: null })
  })

  it('treats a runtime other than hermes as not busy', () => {
    const now = Date.now()
    writeLog('other', `${stamp(now - 5_000)} INFO [s] agent.conversation_loop: API call #1: model=m\n`)
    expect(readAgentActivity(harness('other', { runtime: 'custom' }), now).busy).toBe(false)
  })

  it('marks a forced restart in the audit log, and leaves a plain one unmarked', () => {
    storage.write('settings.json', { dataDir: tmpDir })
    const composePath = path.join(tmpDir, 'compose', 'gamma', 'docker-compose.yml')
    fs.mkdirSync(path.dirname(composePath), { recursive: true })
    fs.writeFileSync(composePath, 'services:\n  hermes-gamma:\n    image: x\n')
    storage.write('harnesses.json', [{ id: 'h_gamma', name: 'gamma' }])

    service.restart('h_gamma', 'quick')
    service.restart('h_gamma', 'quick', { forced: true })

    const entries = storage.readLines<{ what: string; meta?: unknown }>('audit.jsonl')
    expect(entries.map((e) => [e.what, e.meta])).toEqual([
      ['restart:quick', undefined],
      ['restart:quick', { forced: true }],
    ])
  })

  describe('restartRunning', () => {
    beforeEach(() => {
      const now = Date.now()
      writeLog('busy', `${stamp(now - 5_000)} INFO [s] agent.conversation_loop: API call #3: model=m\n`)
      writeLog('idle', `${stamp(now - 600_000)} INFO [s] agent.conversation_loop: API call #3: model=m\n`)
      vi.spyOn(service, 'list').mockReturnValue([harness('busy'), harness('idle')])
    })

    it('skips busy agents and reports them', () => {
      const result = service.restartRunning()
      expect(result).toEqual({ restarted: ['h_idle'], skipped: ['h_busy'], errors: {} })
      expect(docker.restart).toHaveBeenCalledTimes(1)
      expect(docker.restart).toHaveBeenCalledWith('/c.yml', 'hermes-idle', 'quick')
    })

    it('restarts busy agents too when forced, and marks those as forced', () => {
      const result = service.restartRunning({ force: true })
      expect(result).toEqual({ restarted: ['h_busy', 'h_idle'], skipped: [], errors: {} })
      const entries = storage.readLines<{ target: string; meta?: unknown }>('audit.jsonl')
      expect(entries.map((e) => [e.target, e.meta])).toEqual([
        ['busy', { forced: true }],
        ['idle', undefined],
      ])
    })
  })
})
