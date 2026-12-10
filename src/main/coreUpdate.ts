import { existsSync, readFileSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { compareVersions } from 'compare-versions'
import type { Context } from 'cordis'
import { Hono, type Context as HonoContext } from 'hono'
import { version as runningVersion } from '../version'
import { canRestart, requestRestart } from './hostLifecycle'
import { currentInstance } from '@/common/instance'
import { runningInstances } from './instanceLock'
import { isManaged } from './manager/protocol'
import { dataDirOf, FAILED_RUNTIME_DIR_NAME, inContainer, RELEASE_NAMES, runtimeDir, RUNTIME_DIR_NAME } from './runtime'
import { isExactVersion, matches, Registries, RegistryError, type PackageVersion, type RegistryClient } from '../plugin/internal/tool/market/registry'
import { DEFAULT_GITHUB_MIRRORS, isGitHubMirror } from '../plugin/internal/tool/market/github-source'
import { MarketSchema, marketSettings, registriesOf, type MarketSettings } from '../plugin/internal/tool/market/settings'
import { extractPackage } from '../plugin/internal/tool/market/tar'

const gunzipAsync = promisify(gunzip)

/** The npm package releases of the bot itself are published as */
export const CORE_PACKAGE = '@luckylillia-dev/luckylillia'
/** Where release notes live on GitHub */
export const GITHUB_REPO = 'LuckyLilliaDev/LuckyLilliaBot'
export const releaseTagPageUrl = (tag: string) => `https://github.com/${GITHUB_REPO}/releases/tag/${encodeURIComponent(tag)}`
export const releasePageUrl = (version: string) => releaseTagPageUrl(`v${version}`)
/** Inside the installation: staged downloads and the files the last update replaced */
export const WORK_DIR = '.llbot-update'
/** Background checks: shortly after startup, then every 6 hours */
export const AUTO_CHECK_DELAY = 15_000
export const AUTO_CHECK_INTERVAL = 6 * 60 * 60 * 1000
/** Persistent release notes cache under data/state/, shared across restarts */
export const RELEASE_NOTES_CACHE_FILE = 'release-notes-cache.json'
export const releaseNotesCachePath = (cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env) => {
  const stateOverride = env.LLBOT_STATE_DIR?.trim()
  const stateDir = stateOverride ? path.resolve(cwd, stateOverride) : path.join(dataDirOf(cwd, env), 'state')
  return path.join(stateDir, RELEASE_NOTES_CACHE_FILE)
}
const RELEASE_NOTES_CACHE_TTL = 24 * 60 * 60 * 1000
const EMPTY_RELEASE_NOTES_CACHE_TTL = 10 * 60 * 1000
const RELEASE_NOTES_CACHE_MAX = 20
const RELEASE_NOTES_TIMEOUT = 15_000
/** Never replaced, whatever a package carries: the user's data, and this updater's own work */
const PROTECTED = new Set(['data', WORK_DIR])
const INSTALLED_MANIFEST = 'installed-files.json'
/** Release entries a previous version may have placed before INSTALLED_MANIFEST existed */
const KNOWN_RELEASE_ENTRIES = new Set([
  'llbot.js',
  'llbot.js.map',
  'llbot-core.js',
  'llbot-core.js.map',
  'llbot-manager.js',
  'llbot-manager.js.map',
  'chunks',
  'webui',
  'node_modules',
  'package.json',
])
const MAX_TAR = 1024 * 1024 * 1024

export class CoreUpdateError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 502 = 400) {
    super(message)
  }
}

export interface ReleaseNotes {
  version: string
  title: string
  body: string
  url: string
  publishedAt?: string
}

interface CachedReleaseNotes {
  notes: ReleaseNotes
  fetchedAt: number
  source: string
}

export interface CoreUpdateStatus {
  current: string
  /** The newest published version, once checked */
  latest?: string
  /** `latest` is newer than the running version and fits this installation */
  available: boolean
  /** Why this installation cannot update itself at all, e.g. it runs from the source tree */
  blocked?: string
  /** Why `latest` cannot be installed here, e.g. it needs a newer Node.js */
  incompatible?: string
  state: 'idle' | 'checking' | 'downloading' | 'installing' | 'restarting'
  /** What went wrong with the last check or update */
  error?: string
  checkedAt?: number
}

export interface CoreUpdaterOptions {
  /** Where llbot.js and llbot-core.js are */
  installDir: string
  current?: string
  registry: () => RegistryClient
  /** GitHub mirror prefixes (`https://gh-proxy.com/`, etc.), tried in order before direct GitHub */
  githubMirrors?: () => readonly string[]
  /** For GitHub release notes; passes through ctx.http so the builtin proxy applies */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** Why it cannot update itself right now, if it cannot */
  blocker?: () => Promise<string | undefined>
  /** Runs after download/extract/verify and right before files are replaced (e.g. manager stops all instances) */
  beforeReplace?: () => Promise<void>
  /** Runs when replacing files failed after `beforeReplace` already stopped instances */
  onReplaceFailed?: () => Promise<void>
  /** Shuts down and has the supervisor start the new version; false when nothing would start it again */
  restart?: () => boolean
  log?: { info(message: string): void; warn(message: string): void }
  /** Before restarting, so the answer to the update request reaches the browser */
  restartDelay?: number
  nodeVersion?: string
  /** In a container the release goes to the data volume (runtime.ts) instead of replacing the program's files */
  container?: boolean
  /** Where data/ is, the working directory by default */
  cwd?: string
  /** Automatically prefetch release notes in the background when check() finds a newer version (default true) */
  prefetchReleaseNotes?: boolean
}

/**
 * Updates the installation the bot runs from to the newest release on npm, then restarts into it. Only the
 * entries the package carries are replaced, each moved aside into a backup first and all moved back if one fails;
 * data/ and anything else the package does not carry (a bundled node.exe, logs) stay as they are.
 *
 * In a container the program's files belong to the image and are lost when the container is recreated: there the
 * whole release goes to data/llbot-runtime/ on the data volume, which the supervisor of the image starts instead
 * of its own while it is newer. No backup is kept there: the image's own version is the one to fall back to.
 */
export class CoreUpdater {
  private state: CoreUpdateStatus['state'] = 'idle'
  private latest?: PackageVersion
  private error?: string
  private checkedAt?: number
  private blocked?: string
  private notesCache = new Map<string, CachedReleaseNotes>()
  private notesCacheLoaded = false
  private notesInFlight = new Map<string, Promise<ReleaseNotes>>()
  private notesCacheWrite: Promise<void> = Promise.resolve()
  readonly current: string

  constructor(private readonly options: CoreUpdaterOptions) {
    this.current = options.current ?? runningVersion
  }

  status(): CoreUpdateStatus {
    const latest = this.latest
    const incompatible = latest && this.incompatibility(latest)
    return {
      current: this.current,
      latest: latest?.version,
      available: !!latest && newer(latest.version, this.current) && !incompatible && !this.blocked,
      blocked: this.blocked,
      incompatible,
      state: this.state,
      error: this.error,
      checkedAt: this.checkedAt,
    }
  }

  async check(options: { background?: boolean } = {}): Promise<CoreUpdateStatus> {
    if (this.state !== 'idle') return this.status()
    this.state = 'checking'
    if (!options.background) this.error = undefined
    try {
      this.blocked = await this.options.blocker?.()
      const document = await this.options.registry().packument(CORE_PACKAGE)
      const tag = document['dist-tags']?.latest
      const latest = tag !== undefined && Object.hasOwn(document.versions ?? {}, tag) ? document.versions[tag] : undefined
      if (!latest || !isExactVersion(latest.version)) throw new CoreUpdateError('npm 上的版本信息不完整：没有有效的 latest 版本', 502)
      this.latest = latest
      this.checkedAt = Date.now()
      this.error = undefined
      if (newer(latest.version, this.current)) {
        this.prefetchReleaseNotes(latest.version)
      }
    } catch (e) {
      if (!options.background) this.error = describe(e)
    } finally {
      this.state = 'idle'
    }
    return this.status()
  }

  private notesCacheFile(): string {
    return releaseNotesCachePath(this.options.cwd)
  }

  private isNotesCacheFresh(entry: CachedReleaseNotes, now = Date.now()): boolean {
    const ttl = entry.notes.body.trim() ? RELEASE_NOTES_CACHE_TTL : EMPTY_RELEASE_NOTES_CACHE_TTL
    return now - entry.fetchedAt < ttl
  }

  private loadNotesCache(): void {
    if (this.notesCacheLoaded) return
    this.notesCacheLoaded = true
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.notesCacheFile(), 'utf8'))
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const now = Date.now()
    for (const [version, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isExactVersion(version) || !value || typeof value !== 'object' || Array.isArray(value)) continue
      const record = value as Partial<CachedReleaseNotes>
      const notes = record.notes as Partial<ReleaseNotes> | undefined
      if (!notes || typeof notes !== 'object') continue
      if (notes.version !== version || typeof notes.title !== 'string' || typeof notes.body !== 'string' || typeof notes.url !== 'string') continue
      if (typeof record.fetchedAt !== 'number' || !Number.isFinite(record.fetchedAt) || typeof record.source !== 'string') continue
      const entry: CachedReleaseNotes = {
        notes: {
          version: notes.version,
          title: notes.title,
          body: notes.body,
          url: notes.url,
          ...(typeof notes.publishedAt === 'string' && !Number.isNaN(Date.parse(notes.publishedAt)) ? { publishedAt: notes.publishedAt } : {}),
        },
        fetchedAt: record.fetchedAt,
        source: record.source,
      }
      if (this.isNotesCacheFresh(entry, now)) this.notesCache.set(version, entry)
    }
  }

  private cachedNotes(version: string): CachedReleaseNotes | undefined {
    this.loadNotesCache()
    const entry = this.notesCache.get(version)
    if (!entry) return undefined
    if (!this.isNotesCacheFresh(entry)) {
      this.notesCache.delete(version)
      return undefined
    }
    return entry
  }

  private saveNotesCache(): Promise<void> {
    const snapshot = [...this.notesCache.entries()]
      .filter(([, entry]) => this.isNotesCacheFresh(entry))
      .sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)
      .slice(0, RELEASE_NOTES_CACHE_MAX)
    const content = JSON.stringify(Object.fromEntries(snapshot), null, 2) + '\n'
    const file = this.notesCacheFile()
    const write = async () => {
      const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
      try {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(tmp, content, 'utf8')
        await rename(tmp, file)
      } catch {
        await rm(tmp, { force: true }).catch(() => {})
      }
    }
    const next = this.notesCacheWrite.then(write, write)
    this.notesCacheWrite = next
    return next
  }

  private prefetchReleaseNotes(version: string): void {
    if (this.options.prefetchReleaseNotes === false) return
    if (this.cachedNotes(version) || this.notesInFlight.has(version)) return
    this.options.log?.info(`发现新版本 v${version}，开始后台预获取更新日志`)
    void this.releaseNotes(version).catch(() => {})
  }

  /**
   * Fetches the GitHub release notes for `version` by scraping the public release HTML page (avoiding `api.github.com`'s
   * strict unauthenticated rate limit), trying configured GitHub mirrors in order before direct GitHub.
   * Results are cached in memory and persisted locally under `data/state/release-notes-cache.json`.
   */
  async releaseNotes(version: string): Promise<ReleaseNotes> {
    if (!isExactVersion(version)) throw new CoreUpdateError('要填写完整的版本号')
    const cached = this.cachedNotes(version)
    if (cached) {
      this.options.log?.info(`已从本地缓存返回 v${version} 更新日志（来源：${cached.source}）`)
      return cached.notes
    }
    const pending = this.notesInFlight.get(version)
    if (pending) return pending

    const task = this.fetchReleaseNotes(version).finally(() => {
      if (this.notesInFlight.get(version) === task) this.notesInFlight.delete(version)
    })
    this.notesInFlight.set(version, task)
    return task
  }

  private async fetchReleaseNotes(version: string): Promise<ReleaseNotes> {
    const doFetch = this.options.fetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init))
    const mirrors = [...new Set(
      (this.options.githubMirrors?.() ?? [])
        .filter(isGitHubMirror)
        .map(url => url.replace(/\/+$/, '') + '/'),
    )]
    const headers = {
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'user-agent': `LuckyLilliaBot/${this.current}`,
    }

    let sawNotFound = false
    let directNotFound = false
    let sawRateLimited = false
    let lastStatus: number | undefined
    let lastError: string | undefined

    for (const tag of [`v${version}`, version]) {
      const official = releaseTagPageUrl(tag)
      const candidates = [
        ...mirrors.map(prefix => ({ url: prefix + official, direct: false, source: `镜像 ${prefix}` })),
        { url: official, direct: true, source: 'GitHub 直连' },
      ]
      for (const { url, direct, source } of candidates) {
        let response: Response
        try {
          response = await doFetch(url, {
            headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(RELEASE_NOTES_TIMEOUT),
          })
        } catch (e) {
          lastError = describe(e)
          this.options.log?.warn(`获取 v${version} 更新日志失败（${source}）：${lastError}`)
          continue
        }
        if (response.status === 404) {
          sawNotFound = true
          if (direct) directNotFound = true
          this.options.log?.warn(`获取 v${version} 更新日志未找到（${source}，HTTP 404）：${url}`)
          continue
        }
        if (response.status === 429 || response.status === 403) {
          sawRateLimited = true
          this.options.log?.warn(`获取 v${version} 更新日志受限（${source}，HTTP ${response.status}）`)
          continue
        }
        if (!response.ok) {
          lastStatus = response.status
          this.options.log?.warn(`获取 v${version} 更新日志失败（${source}，HTTP ${response.status}）`)
          continue
        }
        let html: string
        try {
          html = await response.text()
        } catch (e) {
          lastError = describe(e)
          this.options.log?.warn(`读取 v${version} 更新日志响应失败（${source}）：${lastError}`)
          continue
        }
        const parsed = parseReleaseHtml(html, version, official)
        if (parsed === 'not-found') {
          sawNotFound = true
          if (direct) directNotFound = true
          this.options.log?.warn(`获取 v${version} 更新日志未找到发布说明（${source}）：${url}`)
          continue
        }
        if (parsed === 'invalid') {
          lastError = direct ? 'GitHub 返回的发布页面格式无效' : 'GitHub 镜像未返回有效的发布页面'
          this.options.log?.warn(`获取 v${version} 更新日志失败（${source}）：${lastError}`)
          continue
        }
        this.options.log?.info(`已通过 ${source} 获取 v${version} 更新日志（${url}）`)
        this.notesCache.set(version, { notes: parsed, fetchedAt: Date.now(), source })
        await this.saveNotesCache()
        return parsed
      }
    }

    if (directNotFound || (sawNotFound && !sawRateLimited && lastStatus === undefined && lastError === undefined)) {
      throw new CoreUpdateError(`GitHub 上还没有 v${version} 的发布说明`, 404)
    }
    if (sawRateLimited) {
      throw new CoreUpdateError('GitHub 访问受限，请稍后重试或在插件市场设置中配置 GitHub 镜像源', 502)
    }
    if (lastStatus !== undefined) {
      throw new CoreUpdateError(`无法读取更新日志（返回 ${lastStatus}）`, 502)
    }
    throw new CoreUpdateError(`无法连接 GitHub：${lastError ?? '未知错误'}`, 502)
  }

  /** Installs `version`, the one a check reported as latest, and restarts into it */
  async update(version: string): Promise<CoreUpdateStatus> {
    if (this.state !== 'idle') throw new CoreUpdateError('正在检查或安装更新，请稍候', 409)
    if (!isExactVersion(version)) throw new CoreUpdateError('要填写完整的版本号')
    this.state = 'checking'
    this.error = undefined
    const container = this.options.container ?? inContainer()
    const runtime = runtimeDir(this.options.cwd)
    const work = path.join(this.options.installDir, WORK_DIR)
    // Staged next to where it goes, so moving it into place is a rename on the same filesystem
    const staged = container ? `${runtime}.staging-${version}` : path.join(work, `staging-${version}`)
    try {
      this.blocked = await this.options.blocker?.()
      if (this.blocked) throw new CoreUpdateError(this.blocked, 409)
      if (!newer(version, this.current)) throw new CoreUpdateError(`${version} 不比正在运行的 ${this.current} 新`, 409)
      // A mirror may not have a version just published yet: the next registry is asked then
      const document = await this.options.registry().packument(CORE_PACKAGE, false, doc => Object.hasOwn(doc.versions ?? {}, version), 'install')
      const release = Object.hasOwn(document.versions ?? {}, version) ? document.versions[version] : undefined
      if (!release) throw new CoreUpdateError(`npm 上没有 ${CORE_PACKAGE}@${version}`, 404)
      if (release.name !== CORE_PACKAGE || release.version !== version) throw new CoreUpdateError('npm 返回的包与请求的版本不符', 502)
      const incompatible = this.incompatibility(release)
      if (incompatible) throw new CoreUpdateError(incompatible, 409)

      this.state = 'downloading'
      const compressed = await this.options.registry().tarball(release)
      this.state = 'installing'
      let tar: Buffer
      try {
        tar = await gunzipAsync(compressed, { maxOutputLength: MAX_TAR })
      } catch {
        throw new CoreUpdateError('下载的更新包无法解压', 502)
      }
      await rm(staged, { recursive: true, force: true })
      await extractPackage(tar, staged)
      await checkStaged(staged, version)
      let stoppedForReplace = false
      if (this.options.beforeReplace) {
        await this.options.beforeReplace()
        stoppedForReplace = true
      }
      try {
        if (container) {
          await replaceRuntime(staged, runtime)
          this.options.log?.info(`已把 ${version} 安装到数据卷中的 ${runtime}；正在重启`)
        } else {
          const backup = path.join(work, `backup-${this.current}`)
          await rm(backup, { recursive: true, force: true })
          await mkdir(backup, { recursive: true })
          await replaceInstall(this.options.installDir, staged, backup)
          await rm(staged, { recursive: true, force: true })
          this.options.log?.info(`已更新到 ${version}，旧版本的文件在 ${backup}；正在重启`)
        }
      } catch (replaceError) {
        if (stoppedForReplace) await this.options.onReplaceFailed?.().catch(() => {})
        throw replaceError
      }
      this.state = 'restarting'
      setTimeout(() => {
        if (this.options.restart?.() ?? requestRestart()) return
        // Not expected: the blocker refuses an update no supervisor would restart into
        this.state = 'idle'
        this.error = `已更新到 ${version}，请手动重启 Bot`
      }, this.options.restartDelay ?? 1000)
      return this.status()
    } catch (e) {
      this.state = 'idle'
      this.error = describe(e)
      await rm(staged, { recursive: true, force: true }).catch(() => {})
      throw e instanceof CoreUpdateError ? e : new CoreUpdateError(this.error, e instanceof RegistryError ? 502 : 400)
    }
  }

  /** Leftovers of interrupted updates, and backups but the newest */
  async cleanup(): Promise<void> {
    const runtime = runtimeDir(this.options.cwd)
    for (const name of await readdir(path.dirname(runtime)).catch(() => [] as string[])) {
      if (name.startsWith(`${RUNTIME_DIR_NAME}.staging-`) || name === `${RUNTIME_DIR_NAME}.old`) {
        await rm(path.join(path.dirname(runtime), name), { recursive: true, force: true })
      }
    }
    const work = path.join(this.options.installDir, WORK_DIR)
    let names: string[]
    try {
      names = await readdir(work)
    } catch {
      return
    }
    const backups: { name: string; time: number }[] = []
    for (const name of names) {
      if (name.startsWith('staging-')) await rm(path.join(work, name), { recursive: true, force: true })
      else if (name.startsWith('backup-')) backups.push({ name, time: (await lstat(path.join(work, name))).mtimeMs })
    }
    backups.sort((a, b) => b.time - a.time)
    for (const { name } of backups.slice(1)) await rm(path.join(work, name), { recursive: true, force: true })
  }

  private incompatibility(release: PackageVersion): string | undefined {
    const node = release.engines?.node
    const running = this.options.nodeVersion ?? process.versions.node
    if (node && !matches(running, node)) return `${release.version} 需要 Node.js ${node}，当前是 ${running}`
  }
}

const newer = (version: string, than: string) => {
  try {
    return compareVersions(version, than) > 0
  } catch {
    return false
  }
}

const describe = (e: unknown) => e instanceof RegistryError && e.status === 404
  ? `npm 上还没有 ${CORE_PACKAGE}`
  : e instanceof Error ? e.message : String(e)

/** The download must be a whole release of this very version, supervisor included */
async function checkStaged(staged: string, version: string): Promise<void> {
  let manifest: { name?: unknown; version?: unknown }
  try {
    manifest = JSON.parse(await readFile(path.join(staged, 'package.json'), 'utf8'))
  } catch {
    throw new CoreUpdateError('更新包里没有有效的 package.json', 502)
  }
  if (!RELEASE_NAMES.includes(manifest.name as string) || manifest.version !== version) {
    throw new CoreUpdateError('更新包的包名或版本与请求的不符', 502)
  }
  for (const file of ['llbot.js', 'llbot-core.js']) {
    if (!existsSync(path.join(staged, file))) throw new CoreUpdateError(`更新包里缺少 ${file}`, 502)
  }
}

/**
 * Moves a staged release into place as the data volume's runtime: the current one aside, the staged one in, the
 * current one back if that fails. A release set aside after failing to start is moot then.
 */
export async function replaceRuntime(staged: string, target: string): Promise<void> {
  const old = `${target}.old`
  await rm(old, { recursive: true, force: true })
  const had = await exists(target)
  if (had) await rename(target, old)
  try {
    await rename(staged, target)
  } catch (error) {
    if (had) await rename(old, target).catch(() => {})
    throw new CoreUpdateError(`安装到 ${target} 失败：${(error as Error).message}`, 409)
  }
  await rm(old, { recursive: true, force: true }).catch(() => {})
  await rm(path.join(path.dirname(target), FAILED_RUNTIME_DIR_NAME), { recursive: true, force: true }).catch(() => {})
}

export interface RenameOps {
  rename(from: string, to: string): Promise<void>
}

/**
 * Moves each entry of `staged` into `installDir`, the entry it replaces into `backup` first, and moves away
 * obsolete release entries that no longer exist in `staged` (never touching user files like `node.exe` or `data/`).
 * When a move fails, every move made so far is undone in reverse, so the installation is the old one again.
 */
export async function replaceInstall(installDir: string, staged: string, backup: string, ops: RenameOps = { rename }): Promise<void> {
  const names = (await readdir(staged)).filter(name => !PROTECTED.has(name))
  const stagedSet = new Set(names)
  const manifestPath = path.join(installDir, WORK_DIR, INSTALLED_MANIFEST)
  const knownOld = new Set(KNOWN_RELEASE_ENTRIES)
  try {
    const previous = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (Array.isArray(previous)) {
      for (const entry of previous) {
        if (typeof entry === 'string' && !PROTECTED.has(entry)) knownOld.add(entry)
      }
    }
  } catch {
    // First update before manifest existed
  }
  const stale = (await readdir(installDir)).filter(
    name => !PROTECTED.has(name) && !stagedSet.has(name) && knownOld.has(name),
  )

  const done: { name: string; replaced: boolean; placed: boolean }[] = []
  try {
    for (const name of stale) {
      const target = path.join(installDir, name)
      await ops.rename(target, path.join(backup, name))
      done.push({ name, replaced: true, placed: false })
    }
    for (const name of names) {
      const target = path.join(installDir, name)
      const step = { name, replaced: false, placed: false }
      if (await exists(target)) {
        await ops.rename(target, path.join(backup, name))
        step.replaced = true
      }
      done.push(step)
      await ops.rename(path.join(staged, name), target)
      step.placed = true
    }
  } catch (error) {
    const stuck: string[] = []
    for (const step of done.reverse()) {
      try {
        if (step.placed) await ops.rename(path.join(installDir, step.name), path.join(staged, step.name))
        if (step.replaced) await ops.rename(path.join(backup, step.name), path.join(installDir, step.name))
      } catch {
        stuck.push(step.name)
      }
    }
    const reason = (error as NodeJS.ErrnoException).code === 'EBUSY' || (error as NodeJS.ErrnoException).code === 'EPERM'
      ? '有文件正被占用' : (error as Error).message
    if (stuck.length) {
      throw new CoreUpdateError(`替换文件失败（${reason}），且 ${stuck.join('、')} 没能还原：旧文件在 ${backup}`, 409)
    }
    throw new CoreUpdateError(`替换文件失败（${reason}），已还原为原来的版本`, 409)
  }
  if (existsSync(path.join(installDir, WORK_DIR))) {
    await writeFile(manifestPath, JSON.stringify(names, null, 2) + '\n').catch(() => {})
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file)
    return true
  } catch {
    return false
  }
}

/** Extracts release notes from a GitHub `/releases/tag/<tag>` HTML document, converting `.markdown-body` HTML to Markdown */
export function parseReleaseHtml(html: string, version: string, canonicalUrl: string): ReleaseNotes | 'not-found' | 'invalid' {
  const embedded = parseEmbeddedReleaseJson(html, version, canonicalUrl)
  if (embedded) return embedded

  const bodyHtml = extractBalancedDiv(html, /<div\b[^>]*\bdata-test-selector=["']body-content["'][^>]*>/i)
    ?? extractBalancedDiv(html, /<div\b[^>]*\bclass=["'][^"']*\bmarkdown-body\b[^"']*["'][^>]*>/i)
  const hasReleaseAssets = /\/releases\/expanded_assets\//i.test(html)
  const hasTagUrl = /<meta\b[^>]*\bproperty=["']og:url["'][^>]*\bcontent=["'][^"']*\/releases\/tag\//i.test(html)
    || /<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["'][^"']*\/releases\/tag\//i.test(html)

  if (bodyHtml === undefined && !hasReleaseAssets) {
    return hasTagUrl ? 'not-found' : 'invalid'
  }

  const title = extractReleaseTitle(html) || `v${version}`
  const publishedAt = extractPublishedAt(html)
  const body = bodyHtml !== undefined ? htmlToMarkdown(bodyHtml) : ''
  return {
    version,
    title,
    body: /^[_*]?No description provided\.?[_*]?$/i.test(body.trim()) ? '' : body,
    url: canonicalUrl,
    ...(publishedAt ? { publishedAt } : {}),
  }
}

function parseEmbeddedReleaseJson(html: string, version: string, canonicalUrl: string): ReleaseNotes | undefined {
  const regex = /<script\b[^>]*\btype=["']application\/json["'][^>]*\bdata-target=["']react-app\.embeddedData["'][^>]*>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1]) as { payload?: { release?: Record<string, unknown> } }
      const release = parsed?.payload?.release
      if (!release || typeof release !== 'object') continue
      const rawTitle = typeof release.name === 'string' && release.name.trim()
        ? release.name.trim()
        : typeof release.tagName === 'string' && release.tagName.trim() ? release.tagName.trim() : `v${version}`
      const body = typeof release.body === 'string'
        ? release.body.trim()
        : typeof release.bodyHtml === 'string' ? htmlToMarkdown(release.bodyHtml) : ''
      const publishedRaw = typeof release.publishedAt === 'string' ? release.publishedAt : undefined
      return {
        version,
        title: rawTitle,
        body,
        url: canonicalUrl,
        ...(publishedRaw && !Number.isNaN(Date.parse(publishedRaw)) ? { publishedAt: publishedRaw } : {}),
      }
    } catch {
      // Ignore unrelated JSON payloads
    }
  }
  return undefined
}

function extractBalancedDiv(html: string, openTagPattern: RegExp): string | undefined {
  const startMatch = openTagPattern.exec(html)
  if (!startMatch) return undefined
  const contentStart = startMatch.index + startMatch[0].length
  const tagScan = /<\/?div\b[^>]*>/gi
  tagScan.lastIndex = contentStart
  let depth = 1
  let tag: RegExpExecArray | null
  while ((tag = tagScan.exec(html)) !== null) {
    const raw = tag[0]
    if (raw.startsWith('</')) {
      depth--
      if (depth === 0) return html.slice(contentStart, tag.index)
    } else if (!raw.endsWith('/>')) {
      depth++
    }
  }
  return undefined
}

function extractReleaseTitle(html: string): string | undefined {
  const h1Match = /<h1\b[^>]*\bclass=["'][^"']*\bd-inline\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i.exec(html)
    ?? /<div\b[^>]*\bdata-hpc\b[\s\S]*?<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)
  if (h1Match) {
    const text = decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, '')).trim()
    if (text) return text
  }
  const ogMatch = /<meta\b[^>]*\bproperty=["']og:title["'][^>]*\bcontent=["']([^"']*)["']/i.exec(html)
    ?? /<meta\b[^>]*\bcontent=["']([^"']*)["'][^>]*\bproperty=["']og:title["']/i.exec(html)
  if (ogMatch) {
    const cleaned = decodeHtmlEntities(ogMatch[1])
      .replace(/^Release\s+/i, '')
      .replace(/\s+·\s+[\s\S]*$/, '')
      .trim()
    if (cleaned) return cleaned
  }
  return undefined
}

function extractPublishedAt(html: string): string | undefined {
  const timeMatch = /<(?:relative-time|local-time|time)\b[^>]*\bdatetime=["']([^"']+)["']/i.exec(html)
  if (!timeMatch) return undefined
  const value = decodeHtmlEntities(timeMatch[1]).trim()
  return !Number.isNaN(Date.parse(value)) ? value : undefined
}

function htmlToMarkdown(rawHtml: string): string {
  const tokens: string[] = []
  const stash = (markdown: string) => `\u0000MDTOKEN_${tokens.push(markdown) - 1}_\u0000`

  let text = rawHtml
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, '')
    .replace(/<a\b[^>]*\bclass=["'][^"']*\banchor\b[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, '')
    .replace(/<div\b[^>]*\bclass=["'][^"']*\bmarkdown-heading\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi, '$1')

  // Fenced code blocks (GitHub syntax-highlighted <div class="highlight ..."><pre>...</pre></div> and raw <pre><code>)
  const fenceCode = (lang: string, inner: string) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/^\n+|\n+$/g, '')
    const backticks = (code.match(/`{3,}/g) ?? []).reduce((max, run) => Math.max(max, run.length + 1), 3)
    const fence = '`'.repeat(backticks)
    return `\n\n${stash(`${fence}${lang}\n${code}\n${fence}`)}\n\n`
  }
  text = text.replace(
    /<div\b[^>]*\bclass=["'][^"']*\bhighlight(?:-source-([a-z0-9_+-]+))?\b[^"']*["'][^>]*>\s*<pre\b[^>]*>([\s\S]*?)<\/pre>\s*<\/div>/gi,
    (_, lang: string | undefined, inner: string) => fenceCode(lang ?? '', inner),
  )
  text = text.replace(
    /<pre\b[^>]*>(?:\s*<code\b([^>]*)>)?([\s\S]*?)(?:<\/code>\s*)?<\/pre>/gi,
    (_, codeAttrs: string | undefined, inner: string) => {
      const lang = /\blanguage-([a-z0-9_+-]+)/i.exec(codeAttrs ?? '')?.[1] ?? ''
      return fenceCode(lang, inner)
    },
  )

  // Inline code
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner: string) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\n+/g, ' ')
    const ticks = code.includes('`') ? '``' : '`'
    const pad = ticks.length > 1 && (code.startsWith('`') || code.endsWith('`')) ? ' ' : ''
    return stash(`${ticks}${pad}${code}${pad}${ticks}`)
  })

  // Unwrap GitHub's auto-linked images (<a href="..."><img ...></a>)
  text = text.replace(/<a\b[^>]*>\s*(<img\b[^>]*>)\s*<\/a>/gi, '$1')
  text = text.replace(/<img\b([^>]*)>/gi, (_, attrs: string) => {
    const src = resolveGitHubHref(attrOf(attrs, 'src') ?? '')
    const alt = decodeHtmlEntities(attrOf(attrs, 'alt') ?? '').replace(/[\[\]\n]/g, ' ').trim()
    return src ? stash(`![${alt}](${src})`) : ''
  })
  text = text.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs: string, inner: string) => {
    const href = resolveGitHubHref(attrOf(attrs, 'href') ?? '')
    const rawLabel = inlineToMarkdown(inner).replace(/\s*\n\s*/g, ' ').trim()
    if (!href || href.startsWith('#')) return rawLabel
    const label = decodeHtmlEntities(rawLabel)
    return stash(`[${label || href}](${href})`)
  })

  // Tables
  text = text.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, tableInner: string) => {
    const rows: string[][] = []
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
    let rowMatch: RegExpExecArray | null
    while ((rowMatch = rowRe.exec(tableInner)) !== null) {
      const cells: string[] = []
      const cellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi
      let cellMatch: RegExpExecArray | null
      while ((cellMatch = cellRe.exec(rowMatch[1])) !== null) {
        cells.push(inlineToMarkdown(cellMatch[1]).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim())
      }
      if (cells.length) rows.push(cells)
    }
    if (!rows.length) return ''
    const width = Math.max(...rows.map(r => r.length))
    const padRow = (r: string[]) => `| ${Array.from({ length: width }, (_, idx) => r[idx] ?? '').join(' | ')} |`
    const header = padRow(rows[0])
    const sep = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`
    const bodyRows = rows.slice(1).map(padRow)
    return `\n\n${[header, sep, ...bodyRows].join('\n')}\n\n`
  })

  // GitHub markdown alerts -> blockquotes
  text = text.replace(/<div\b[^>]*\bclass=["'][^"']*\bmarkdown-alert\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi, '<blockquote>$1</blockquote>')

  // Nested lists (innermost first)
  const listPattern = /<(ul|ol)\b([^>]*)>((?:(?!<\/?(?:ul|ol)\b)[\s\S])*?)<\/\1>/i
  for (let guard = 0; guard < 20 && listPattern.test(text); guard++) {
    text = text.replace(listPattern, (_, tag: string, attrs: string, listInner: string) => {
      const ordered = tag.toLowerCase() === 'ol'
      let index = Number.parseInt(attrOf(attrs, 'start') ?? '1', 10)
      if (!Number.isFinite(index) || index < 1) index = 1
      const items: string[] = []
      const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi
      let liMatch: RegExpExecArray | null
      while ((liMatch = liRe.exec(listInner)) !== null) {
        const cleaned = blockFragmentToMarkdown(liMatch[1]).trim()
        const lines = cleaned.split('\n')
        const bullet = ordered ? `${index++}. ` : '* '
        const head = `${bullet}${lines[0] ?? ''}`
        const rest = lines.slice(1).map(line => (line.trim() ? `  ${line}` : '')).join('\n')
        items.push(rest ? `${head}\n${rest}` : head)
      }
      return `\n\n${items.join('\n')}\n\n`
    })
  }

  // Nested blockquotes (innermost first)
  const quotePattern = /<blockquote\b[^>]*>((?:(?!<\/?blockquote\b)[\s\S])*?)<\/blockquote>/i
  for (let guard = 0; guard < 10 && quotePattern.test(text); guard++) {
    text = text.replace(quotePattern, (_, quoteInner: string) => {
      const content = blockFragmentToMarkdown(quoteInner).trim()
      const quoted = content.split('\n').map(line => (line.trim() ? `> ${line}` : '>')).join('\n')
      return `\n\n${quoted}\n\n`
    })
  }

  // Decode HTML entities once after all block/inline tags are stripped so literal `<...>` placeholders
  // inside lists, blockquotes and tables are not removed by a later tag-stripping pass.
  text = decodeHtmlEntities(blockFragmentToMarkdown(text))
  for (let guard = 0; guard < 16 && /\u0000MDTOKEN_\d+_\u0000/.test(text); guard++) {
    text = text.replace(/\u0000MDTOKEN_(\d+)_\u0000/g, (_, idx: string) => tokens[Number(idx)] ?? '')
  }
  return text
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function blockFragmentToMarkdown(fragment: string): string {
  const replaced = fragment
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => `\n\n${'#'.repeat(Number(level))} ${inlineToMarkdown(inner).trim()}\n\n`)
    .replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n')
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<p\b[^>]*>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<div\b[^>]*>/gi, '\n')
  return inlineToMarkdown(replaced)
}

function inlineToMarkdown(fragment: string): string {
  return fragment
    .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
    .replace(/<(?:del|s)\b[^>]*>([\s\S]*?)<\/(?:del|s)>/gi, '~~$1~~')
    .replace(/<input\b[^>]*\btype=["']checkbox["'][^>]*\bchecked\b[^>]*\/?>/gi, '[x] ')
    .replace(/<input\b[^>]*\btype=["']checkbox["'][^>]*\/?>/gi, '[ ] ')
    .replace(/<[^>]+>/g, '')
}

function attrOf(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  const match = re.exec(attrs)
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined
}

function resolveGitHubHref(raw: string): string {
  const href = decodeHtmlEntities(raw).trim()
  if (!href) return ''
  if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href) || href.startsWith('#')) return href
  if (href.startsWith('/')) return `https://github.com${href}`
  return href
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  nbsp: ' ',
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (full, dec?: string, hex?: string, named?: string) => {
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (named !== undefined) {
      const lower = named.toLowerCase()
      if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]
    }
    return full
  })
}

/** Resolves dist/ even when this module is placed inside dist/chunks/ by the bundler */
export function installDirOf(fromDir: string): string {
  if (existsSync(path.join(fromDir, 'llbot-core.js'))) return fromDir
  const parent = path.dirname(fromDir)
  if (existsSync(path.join(parent, 'llbot-core.js'))) return parent
  return fromDir
}

export interface UpdateBlockerOptions {
  /** Whether a supervisor will restart this process on RESTART_EXIT_CODE (defaults to canRestart()) */
  supervised?: boolean
  /** Instances that will be stopped by this updater itself and therefore do not block an update */
  ignoreInstances?: Iterable<string>
}

/** Why the installation in `installDir` cannot update itself, checked in order of what the user can change */
export async function updateBlocker(installDir: string, options: UpdateBlockerOptions = {}): Promise<string | undefined> {
  let name: unknown
  try {
    name = JSON.parse(readFileSync(path.join(installDir, 'package.json'), 'utf8')).name
  } catch {
    // The source tree has none next to the entry
  }
  if (!RELEASE_NAMES.includes(name as string) || !existsSync(path.join(installDir, 'llbot-core.js'))) {
    return '从源码运行时不能自动更新'
  }
  if (!(options.supervised ?? canRestart())) return '以 --no-supervisor 启动时不能自动更新'
  const ignored = new Set(options.ignoreInstances ?? [currentInstance().name])
  const others = (await runningInstances()).filter(instance => !ignored.has(instance))
  if (others.length) return `实例 ${others.join('、')} 也在用这份程序运行，请先停止它们再更新`
}

export interface AutoCheckOptions {
  delay?: number
  interval?: number
  log?: { info(message: string): void; warn(message: string): void }
}

/** Runs a background check shortly after startup and periodically after that; returns a disposer. */
export function scheduleAutoCheck(updater: CoreUpdater, options: AutoCheckOptions = {}): () => void {
  const delay = options.delay ?? AUTO_CHECK_DELAY
  const interval = options.interval ?? AUTO_CHECK_INTERVAL
  let announced: string | undefined
  let stopped = false

  const run = async (allowCached = false) => {
    if (stopped) return
    const current = updater.status()
    const fresh = allowCached && current.checkedAt !== undefined && Date.now() - current.checkedAt < interval
    const status = fresh ? current : await updater.check({ background: true })
    if (!stopped && status.available && status.latest && status.latest !== announced) {
      announced = status.latest
      options.log?.info(`发现新版本 ${status.latest}（当前 ${status.current}），可在 WebUI 更新`)
    }
  }

  let periodic: ReturnType<typeof setInterval> | undefined
  const initial = setTimeout(() => {
    void run(true)
    if (!stopped) {
      periodic = setInterval(() => { void run(false) }, interval)
      periodic.unref?.()
    }
  }, delay)
  initial.unref?.()

  return () => {
    stopped = true
    clearTimeout(initial)
    if (periodic) clearInterval(periodic)
  }
}

export const name = 'core-update'
export const inject = ['plugins', 'http']

/** Mounts the updater: /api/core-update/status, /check, /update and /release-notes, behind the WebUI login */
export function apply(ctx: Context) {
  // Under llbot-manager.js the manager owns core updates for all instances and serves /api/core-update/* directly
  if (isManaged()) return
  const installDir = installDirOf(import.meta.dirname)
  const log = ctx.logger('core-update')
  const readMarketSettings = () => {
    const raw = ctx.plugins.entrySettings('builtin:market')?.config as MarketSettings | undefined
    return new MarketSchema(raw ? marketSettings.normalize?.(raw) ?? raw : undefined)
  }
  const updater = new CoreUpdater({
    installDir,
    registry: () => new Registries(registriesOf(readMarketSettings()), (url, init) => ctx.http.fetch(url, init)),
    githubMirrors: () => readMarketSettings().githubMirrors ?? DEFAULT_GITHUB_MIRRORS,
    fetch: (url, init) => ctx.http.fetch(url, init),
    blocker: () => updateBlocker(installDir),
    log,
  })
  updater.cleanup().catch(e => log.warn(e))
  ctx.effect(() => scheduleAutoCheck(updater, { log }))
  ctx.inject(['webuiServer'], (ctx) => {
    ctx.webuiServer.route('/api/core-update', new Hono().route('/api/core-update', createCoreUpdateRoutes(updater)))
  })
}

export function createCoreUpdateRoutes(updater: CoreUpdater): Hono {
  const router = new Hono()
  const respond = async (c: HonoContext, task: () => Promise<unknown>) => {
    try {
      return c.json({ success: true, data: await task() })
    } catch (e) {
      const status = e instanceof CoreUpdateError ? e.status : 500
      return c.json({ success: false, message: e instanceof Error ? e.message : String(e) }, status)
    }
  }
  router.get('/status', c => respond(c, async () => updater.status()))
  router.post('/check', c => respond(c, () => updater.check()))
  router.post('/update', c => respond(c, async () => {
    const body = await c.req.json().catch(() => ({})) as { version?: unknown }
    return updater.update(String(body.version ?? ''))
  }))
  router.get('/release-notes', c => respond(c, async () => {
    const version = c.req.query('version') ?? updater.status().latest ?? ''
    return updater.releaseNotes(version)
  }))
  return router
}
