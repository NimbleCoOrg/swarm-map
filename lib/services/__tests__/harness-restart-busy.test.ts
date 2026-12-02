// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { HarnessService, readAgentActivity } from '../harness'
import { Storage } from '../storage'
import { DockerService } from '../docker'
import { AuditService } from '../audit'
import { markRestarting, clearRestarting } from '../restart-tracker'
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
    expect(readAgentActivity(harness('busy'), { now }).busy).toBe(true)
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
    expect(readAgentActivity(harness('other', { runtime: 'custom' }), { now }).busy).toBe(false)
  })

  it('reads the personal agent from ~/.hermes', () => {
    const now = Date.now()
    const dir = path.join(home, '.hermes', 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'agent.log'), `${stamp(now - 5_000)} INFO [s] agent.conversation_loop: API call #1: model=m\n`)
    expect(readAgentActivity(harness('personal'), { now }).busy).toBe(true)
  })

  it('falls back to agent.log.1 when a fresh rotation left the current file without a turn line', () => {
    const now = Date.now()
    writeLog('rotated', '')
    fs.writeFileSync(path.join(home, '.hermes-rotated', 'logs', 'agent.log.1'), `${stamp(now - 5_000)} INFO [s] agent.tool_executor: tool terminal completed (0.1s, 5 chars)\n`)
    expect(readAgentActivity(harness('rotated'), { now }).busy).toBe(true)
    // A current file with its own turn line is the one that counts.
    writeLog('rotated', `${stamp(now - 600_000)} INFO [s] agent.conversation_loop: API call #1: model=m\n`)
    expect(readAgentActivity(harness('rotated'), { now })).toEqual({ busy: false, lastActivityAt: now - 600_000 })
  })

  it('does not count lines the previous process wrote', () => {
    const now = Date.now()
    writeLog('bounced', `${stamp(now - 30_000)} INFO [s] agent.conversation_loop: API call #9: model=m\n`)
    expect(readAgentActivity(harness('bounced'), { now, since: now - 10_000 }).busy).toBe(false)
    expect(readAgentActivity(harness('bounced'), { now, since: now - 60_000 }).busy).toBe(true)
  })

  describe('activity', () => {
    beforeEach(() => {
      writeLog('gamma', `${stamp(Date.now() - 30_000)} INFO [s] agent.conversation_loop: API call #9: model=m\n`)
      vi.spyOn(service, 'get').mockReturnValue(harness('gamma'))
    })
    const startedAgo = (ms: number) =>
      vi.mocked(docker.inspectState).mockReturnValue({ running: true, status: 'running', restartCount: 0, startedAt: new Date(Date.now() - ms).toISOString() })

    it('is busy when the turn line is newer than the container start', () => {
      startedAgo(3_600_000)
      expect(service.activity('h_gamma').busy).toBe(true)
    })

    it('is idle when the container started after the newest turn line', () => {
      startedAgo(10_000)
      expect(service.activity('h_gamma').busy).toBe(false)
    })

    it('is idle when the container start is unknown or the container is down', () => {
      vi.mocked(docker.inspectState).mockReturnValue(null)
      expect(service.activity('h_gamma').busy).toBe(false)
      vi.mocked(docker.inspectState).mockReturnValue({ running: true, status: 'running', restartCount: 0, startedAt: '' })
      expect(service.activity('h_gamma').busy).toBe(false)
      vi.mocked(docker.inspectState).mockReturnValue({ running: false, status: 'exited', restartCount: 0, startedAt: new Date(Date.now() - 3_600_000).toISOString() })
      expect(service.activity('h_gamma').busy).toBe(false)
    })

    it('is idle while a restart this service started is under way', () => {
      startedAgo(3_600_000)
      markRestarting('h_gamma', 'recreate')
      try {
        expect(service.activity('h_gamma').busy).toBe(false)
      } finally {
        clearRestarting('h_gamma')
      }
      expect(service.activity('h_gamma').busy).toBe(true)
    })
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
      vi.mocked(docker.inspectState).mockReturnValue({ running: true, status: 'running', restartCount: 0, startedAt: new Date(now - 3_600_000).toISOString() })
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
