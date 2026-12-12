import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dataFile, writeJsonAtomic } from './dataDir'
import { t } from './i18n'
import { IS_WIN } from './platform'

export interface NativeSessionInfo {
  sessionId: string
  cwd: string
  title: string
  permissionMode: string
  lastTs: number
  sizeBytes: number
  projectEncoded: string
  /** Owning engine — claude and codex ids share the UUID shape, so the renderer must not guess */
  engine?: string
  /** title is a user-defined name (takes priority over the auto title) */
  custom?: boolean
}

export function projectsRoot(): string {
  return path.join(os.homedir(), '.claude', 'projects')
}

export function encodeProjectDir(dir: string): string {
  return dir.replace(/[^A-Za-z0-9]/g, '-')
}

interface HeadInfo {
  title: string
  cwd: string
  permissionMode: string
}

function readHead(jsonlPath: string): HeadInfo {
  const info: HeadInfo = { title: '', cwd: '', permissionMode: '' }
  try {
    const raw = fs.readFileSync(jsonlPath, { encoding: 'utf-8', flag: 'r' })
    const lines = raw.split(/\r?\n/)
    const cap = Math.min(lines.length, 200)
    for (let i = 0; i < cap; i++) {
      const line = lines[i].trim()
      if (!line) continue
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      const t = ev.type
      if (t === 'permission-mode' && !info.permissionMode) {
        info.permissionMode = String(ev.permissionMode || '')
      }
      if (!info.cwd && typeof ev.cwd === 'string' && ev.cwd) info.cwd = ev.cwd
      if (t === 'user' && !ev.isSidechain && !ev.isMeta && !info.title) {
        const msg = ev.message as { content?: unknown } | undefined
        const c = msg?.content ?? ev.content
        let text = ''
        if (typeof c === 'string') text = c
        else if (Array.isArray(c)) {
          text = c
            .map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: string }).text || '') : ''))
            .join('\n')
        }
        text = text.trim()
        if (text && !text.startsWith('<')) {
          info.title = text.slice(0, 40) + (text.length > 40 ? '…' : '')
          if (info.cwd && info.permissionMode) break
        }
      }
    }
  } catch {
    // Skip unreadable files
  }
  return info
}

/** Max history sessions returned when the user has not configured a limit */
const DEFAULT_HISTORY_LIMIT = 500

/** User-configured cap (settings.json `maxHistory`); falls back to the default when unset/invalid */
export function historyLimit(): number {
  try {
    const v = Number(
      (JSON.parse(fs.readFileSync(dataFile('settings.json'), 'utf-8')) as { maxHistory?: unknown }).maxHistory
    )
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_HISTORY_LIMIT
  } catch {
    return DEFAULT_HISTORY_LIMIT
  }
}

/** Project groups the user removed from the history panel. Stored as on-disk encoded
 *  project dir names (e.g. E--Desktop-AIWORK) so nothing depends on lossy path decoding. */
export function loadHiddenProjects(): Set<string> {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile('hidden-projects.json'), 'utf-8')) as { hidden?: unknown }
    return new Set(Array.isArray(raw.hidden) ? raw.hidden.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Accepts either a cwd or an on-disk encoded project dir name; returns the encoded key. */
function encodedProjectKey(v: string): string {
  const s = String(v || '').trim()
  if (!s) return ''
  return /[\\/]/.test(s) ? encodeProjectDir(s) : s
}

/** Hide/unhide a project group in the history panel; returns the updated hidden list */
export function setHiddenProject(encoded: string, hidden: boolean): string[] {
  const key = encodedProjectKey(encoded)
  if (key) {
    const cur = loadHiddenProjects()
    if (hidden) cur.add(key)
    else cur.delete(key)
    writeJsonAtomic(dataFile('hidden-projects.json'), { hidden: [...cur] })
  }
  return [...loadHiddenProjects()]
}

/** Strip the drive-letter prefix so E--a-b and F--a-b compare equal after a drive remap */
function stripDrivePrefix(s: string): string {
  return String(s || '').replace(/^[A-Za-z]-/, '')
}

/** Re-adding a project (a new session in that directory) brings its history back */
export function unhideProject(cwd: string): void {
  if (!cwd) return
  const enc = encodeProjectDir(cwd)
  const tail = stripDrivePrefix(enc)
  const cur = loadHiddenProjects()
  const doomed = [...cur].filter((h) => h === enc || stripDrivePrefix(h) === tail)
  if (!doomed.length) return
  for (const k of doomed) cur.delete(k)
  writeJsonAtomic(dataFile('hidden-projects.json'), { hidden: [...cur] })
}

/** Tail of a cwd without the drive letter, lowercased, separators unified — lets F:\X\y
 *  and E:\X\y (same directory spelled through a remapped drive) compare equal */
function cwdTail(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/^[A-Za-z]:[\\/]*/, '')
    .replace(/[\\/]+/g, '-')
}

/** The renderer groups history by the cwd each jsonl self-reports. A drive remap (or a
 *  session started under a different drive spelling) splits one project into several
 *  groups. Within one on-disk project dir, if every cwd only differs by the drive letter,
 *  rewrite them all to the spelling that currently exists on disk (oldest as fallback). */
function canonicalizeGroupCwd(items: NativeSessionInfo[]): void {
  const byDir = new Map<string, Map<string, number>>()
  for (const it of items) {
    if (!it.cwd) continue
    let variants = byDir.get(it.projectEncoded)
    if (!variants) {
      variants = new Map()
      byDir.set(it.projectEncoded, variants)
    }
    variants.set(it.cwd, (variants.get(it.cwd) || 0) + 1)
  }
  for (const [enc, variants] of byDir) {
    if (variants.size < 2) continue
    const tails = new Set([...variants.keys()].map(cwdTail))
    if (tails.size !== 1) continue
    let want = ''
    for (const cwd of variants.keys()) {
      if (want) break
      try {
        if (fs.existsSync(cwd)) want = cwd
      } catch {
        // Skip paths that cannot be probed
      }
    }
    if (!want) {
      let best = Infinity
      for (const it of items) {
        if (it.projectEncoded === enc && variants.has(it.cwd) && it.lastTs < best) {
          best = it.lastTs
          want = it.cwd
        }
      }
    }
    if (!want) want = [...variants.keys()][0]
    for (const it of items) if (it.projectEncoded === enc) it.cwd = want
  }
}

export function scanNativeSessions(limit = DEFAULT_HISTORY_LIMIT): NativeSessionInfo[] {
  const root = projectsRoot()
  if (!fs.existsSync(root)) return []
  const hidden = loadHiddenProjects()
  const hiddenTails = new Set([...hidden].map(stripDrivePrefix))
  const found: NativeSessionInfo[] = []
  let encodedDirs: string[] = []
  try {
    encodedDirs = fs.readdirSync(root)
  } catch {
    return []
  }
  for (const encoded of encodedDirs) {
    if (hidden.has(encoded) || hiddenTails.has(stripDrivePrefix(encoded))) continue
    const dir = path.join(root, encoded)
    try {
      if (!fs.statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    let names: string[] = []
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
    } catch {
      continue
    }
    for (const name of names) {
      const full = path.join(dir, name)
      try {
        const st = fs.statSync(full)
        found.push({
          sessionId: name.slice(0, -'.jsonl'.length),
          cwd: '',
          title: '',
          permissionMode: '',
          lastTs: Math.round(st.mtimeMs),
          sizeBytes: st.size,
          projectEncoded: encoded
        })
      } catch {
        continue
      }
    }
  }
  found.sort((a, b) => b.lastTs - a.lastTs)
  const top = found.slice(0, limit)
  for (const item of top) {
    const head = readHead(path.join(projectsRoot(), item.projectEncoded, item.sessionId + '.jsonl'))
    item.title = head.title || t('history.noTitle')
    item.cwd = head.cwd || decodeEncodedDir(item.projectEncoded)
    item.permissionMode = head.permissionMode || 'default'
  }
  canonicalizeGroupCwd(top)
  return top
}

function decodeEncodedDir(encoded: string): string {
  // Lossy reconstruction, display fallback only; the real cwd comes from the jsonl cwd field
  return encoded.replace(/-/g, IS_WIN ? '\\' : '/')
}

/** Permanently delete a session history (removes the jsonl under ~/.claude/projects) */
export function deleteNativeSession(claudeSessionId: string): boolean {
  const root = projectsRoot()
  const target = claudeSessionId + '.jsonl'
  let dirs: string[] = []
  try {
    dirs = fs.readdirSync(root)
  } catch {
    return false
  }
  let deleted = false
  for (const encoded of dirs) {
    const full = path.join(root, encoded, target)
    try {
      if (fs.existsSync(full)) {
        fs.rmSync(full, { force: true })
        deleted = true
      }
    } catch {
      // Skip files that cannot be deleted
    }
  }
  return deleted
}

/** List existing session jsonl ids in a working directory (used to snapshot before spawn) */
export function listExistingSessionIds(cwd: string): Set<string> {
  const dir = path.join(projectsRoot(), encodeProjectDir(cwd))
  const out = new Set<string>()
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.jsonl')) out.add(name.slice(0, -'.jsonl'.length))
    }
  } catch {
    // Directory missing = no prior sessions
  }
  return out
}

/** Watch a working directory for a newly created session jsonl to sniff the new session id
 *  (excluding pre-spawn files). The CLI creates its jsonl only on the first exchange, which
 *  can come minutes after spawn (idle session) — poll fast, then slow down but never give
 *  up; stop() is invoked on PTY exit or respawn. */
export function sniffNewSessionFile(
  cwd: string,
  knownSessionIds: Set<string>,
  onFound: (sessionId: string) => void,
  fastPollMs = 120_000
): () => void {
  const dir = path.join(projectsRoot(), encodeProjectDir(cwd))
  let stopped = false
  const startedAt = Date.now()
  let timer: ReturnType<typeof setInterval> | undefined
  const scan = (intervalMs: number): void => {
    timer = setInterval(() => {
      if (stopped) return
      try {
        if (fs.existsSync(dir)) {
          for (const name of fs.readdirSync(dir)) {
            if (!name.endsWith('.jsonl')) continue
            const sessionId = name.slice(0, -'.jsonl'.length)
            if (knownSessionIds.has(sessionId)) continue
            stopped = true
            if (timer) clearInterval(timer)
            onFound(sessionId)
            return
          }
        }
      } catch {
        // Directory not created yet; check again next tick
      }
      if (intervalMs === 600 && Date.now() - startedAt > fastPollMs) {
        if (timer) clearInterval(timer)
        scan(5_000)
      }
    }, intervalMs)
  }
  scan(600)
  const stop = () => {
    stopped = true
    if (timer) clearInterval(timer)
  }
  return stop
}
