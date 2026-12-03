// @vitest-environment node
/**
 * writeFileAtomic: an agent's .env holds its keys, so a write must never
 * leave it truncated. The new content goes to a temp file in the same
 * directory, is synced, takes the original's mode, and is renamed over it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { writeFileAtomic } from '../atomic-file'

let dir = ''
const target = () => path.join(dir, '.env')

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-atomic-')) })
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('writeFileAtomic', () => {
  it('replaces the content and keeps the original mode', () => {
    fs.writeFileSync(target(), 'A=1\n', { mode: 0o640 })
    fs.chmodSync(target(), 0o640)
    writeFileAtomic(target(), 'A=2\n')
    expect(fs.readFileSync(target(), 'utf-8')).toBe('A=2\n')
    expect(fs.statSync(target()).mode & 0o777).toBe(0o640)
  })

  it('creates a missing file with the given mode', () => {
    writeFileAtomic(target(), 'A=1\n', { mode: 0o600 })
    expect(fs.statSync(target()).mode & 0o777).toBe(0o600)
  })

  it('leaves the original intact and no temp file behind when the write fails', () => {
    fs.writeFileSync(target(), 'KEY=keep\n')
    vi.spyOn(fs, 'writeSync').mockImplementation(() => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) })
    expect(() => writeFileAtomic(target(), 'KEY=new\n')).toThrow(/no space/)
    expect(fs.readFileSync(target(), 'utf-8')).toBe('KEY=keep\n')
    expect(fs.readdirSync(dir)).toEqual(['.env'])
  })

  it('refuses to write through a symlink', () => {
    const real = path.join(dir, 'real.env')
    fs.writeFileSync(real, 'A=1\n')
    fs.symlinkSync(real, target())
    expect(() => writeFileAtomic(target(), 'A=2\n')).toThrow(/symlink/)
    expect(fs.readFileSync(real, 'utf-8')).toBe('A=1\n')
    expect(fs.lstatSync(target()).isSymbolicLink()).toBe(true)
  })

  // A non-root process cannot give the new file back to its owner. That owner
  // can still read the file through group or world bits, or the write is refused.
  function failChown() {
    const realStat = fs.statSync
    vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
      const st = realStat(p, o) as fs.Stats
      return String(p).endsWith('.tmp') ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: st.uid + 1 }) : st
    }) as typeof fs.statSync)
    vi.spyOn(fs, 'chownSync').mockImplementation(() => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }) })
  }

  it('keeps going, with a warning, when the owner can still read the file through group or world', () => {
    if (process.getuid?.() === 0) return
    fs.writeFileSync(target(), 'A=1\n', { mode: 0o640 })
    fs.chmodSync(target(), 0o640)
    failChown()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeFileAtomic(target(), 'A=2\n')
    expect(fs.readFileSync(target(), 'utf-8')).toBe('A=2\n')
    expect(fs.statSync(target()).mode & 0o777).toBe(0o640)
    expect(warn).toHaveBeenCalled()
  })

  it('refuses the write when the owner could no longer read a file with no group or world read', () => {
    if (process.getuid?.() === 0) return
    fs.writeFileSync(target(), 'A=1\n', { mode: 0o600 })
    fs.chmodSync(target(), 0o600)
    failChown()
    expect(() => writeFileAtomic(target(), 'A=2\n')).toThrow(expect.objectContaining({ code: 'EPERM' }))
    expect(fs.readFileSync(target(), 'utf-8')).toBe('A=1\n')
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('syncs the directory after the rename', () => {
    fs.writeFileSync(target(), 'A=1\n')
    const sync = vi.spyOn(fs, 'fsyncSync')
    writeFileAtomic(target(), 'A=2\n')
    expect(sync).toHaveBeenCalledTimes(2)
  })
})
