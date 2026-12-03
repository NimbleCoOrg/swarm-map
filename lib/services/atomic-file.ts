import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

/**
 * Replace a file's content so that a crash or a full disk never leaves it
 * truncated. An agent's .env holds its keys, and the agent rewrites the same
 * file itself, so a plain writeFileSync (truncate, then write) can lose it.
 *
 * The content goes to a temp file in the same directory, is synced to disk,
 * takes the original's mode and owner (when this process may set it), and
 * is renamed over the target, then the directory is synced. A
 * symlink at the target is refused rather than followed or replaced. A new
 * file gets `opts.mode` (default 0600).
 */
export function writeFileAtomic(target: string, content: string, opts: { mode?: number } = {}): void {
  let existing: fs.Stats | null = null
  try {
    existing = fs.lstatSync(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (existing?.isSymbolicLink()) throw new Error(`Refusing to write ${path.basename(target)}: it is a symlink`)
  if (existing && !existing.isFile()) throw new Error(`Refusing to write ${path.basename(target)}: it is not a regular file`)

  const mode = existing ? existing.mode & 0o7777 : (opts.mode ?? 0o600)
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  let fd: number | undefined
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeSync(fd, content)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    if (existing) {
      const made = fs.statSync(tmp)
      if (made.uid !== existing.uid || made.gid !== existing.gid) {
        try {
          fs.chownSync(tmp, existing.uid, existing.gid)
        } catch (err) {
          // Only root can give a file away. A non-root process goes ahead,
          // logged, only when the old owner can still read the new copy
          // through its group or world bits; otherwise the write is refused.
          if ((err as NodeJS.ErrnoException).code !== 'EPERM' || process.getuid?.() === 0) throw err
          if ((mode & 0o044) === 0) throw err
          console.warn(`[atomic-file] could not keep the owner of ${path.basename(target)}; the new file is owned by this process`)
        }
      }
    }
    fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, target)
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
  // Make the rename itself durable where the platform allows a directory sync.
  try {
    const dirFd = fs.openSync(path.dirname(target), 'r')
    try { fs.fsyncSync(dirFd) } finally { fs.closeSync(dirFd) }
  } catch {}
}
