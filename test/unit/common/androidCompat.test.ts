import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveDataDir, resolveLogDir, resolveStateDir, resolveTempDir, writableTmpDir } from '@/common/dataDir'
import { releaseNotesCachePath } from '@/main/coreUpdate'
import { chooseCore, dataDirOf, failedRuntimeDir, runtimeDir } from '@/main/runtime'
import { listDirectory } from '@/plugin/internal/service/webui/BE/routes/files'
import { createDashboardRoutes } from '@/plugin/internal/tool/dashboard/routes'
import { fitsPlatform } from '@/plugin/internal/tool/market/installer'

const originalPlatform = process.platform
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Android data/temp/log/state directory env overrides', () => {
  it('defaults to <cwd>/data subdirectories when env vars are unset', () => {
    const cwd = path.resolve('/app/llbot')
    expect(resolveDataDir(cwd, {})).toBe(path.resolve(cwd, 'data'))
    expect(resolveTempDir(cwd, {})).toBe(path.join(path.resolve(cwd, 'data'), 'temp'))
    expect(resolveLogDir(cwd, {})).toBe(path.join(path.resolve(cwd, 'data'), 'logs'))
    expect(resolveStateDir(cwd, {})).toBe(path.join(path.resolve(cwd, 'data'), 'state'))
  })

  it('honors LLBOT_DATA_DIR and individual LLBOT_*_DIR overrides for APK launchers', () => {
    const cwd = path.resolve('/app/llbot')
    const customData = path.resolve('/data/user/0/app.llbot/files/data')
    const customLogs = path.resolve('/data/user/0/app.llbot/cache/logs')
    const customState = path.resolve('/data/user/0/app.llbot/files/state')
    const customTemp = path.resolve('/data/user/0/app.llbot/cache/tmp')

    const withDataOnly = { LLBOT_DATA_DIR: customData }
    expect(resolveDataDir(cwd, withDataOnly)).toBe(customData)
    expect(resolveTempDir(cwd, withDataOnly)).toBe(path.join(customData, 'temp'))
    expect(resolveLogDir(cwd, withDataOnly)).toBe(path.join(customData, 'logs'))
    expect(resolveStateDir(cwd, withDataOnly)).toBe(path.join(customData, 'state'))

    const withAll = {
      LLBOT_DATA_DIR: customData,
      LLBOT_LOG_DIR: customLogs,
      LLBOT_STATE_DIR: customState,
      LLBOT_TEMP_DIR: customTemp,
    }
    expect(resolveLogDir(cwd, withAll)).toBe(customLogs)
    expect(resolveStateDir(cwd, withAll)).toBe(customState)
    expect(resolveTempDir(cwd, withAll)).toBe(customTemp)
  })

  it('falls back to bot temp dir on android when TMPDIR/TMP/TEMP are unset', () => {
    const cwd = path.resolve('/app/llbot')
    const customData = path.resolve('/data/user/0/app.llbot/files/data')

    expect(writableTmpDir({ LLBOT_DATA_DIR: customData }, 'android', cwd)).toBe(path.join(customData, 'temp'))
    expect(writableTmpDir({ TMPDIR: '/data/user/0/app.llbot/cache' }, 'android', cwd)).toBe(os.tmpdir())
    expect(writableTmpDir({}, 'linux', cwd)).toBe(os.tmpdir())
    expect(writableTmpDir({}, 'win32', cwd)).toBe(os.tmpdir())
  })

  it('honors LLBOT_DATA_DIR in runtimeDir, failedRuntimeDir, chooseCore, and releaseNotesCachePath', () => {
    const base = makeTempDir('llbot-android-runtime-')
    const installDir = path.join(base, 'image')
    const customData = path.join(base, 'apk-data')
    const env = { LLBOT_DATA_DIR: customData }

    expect(dataDirOf(base, env)).toBe(customData)
    expect(runtimeDir(base, env)).toBe(path.join(customData, 'llbot-runtime'))
    expect(failedRuntimeDir(base, env)).toBe(path.join(customData, 'llbot-runtime.failed'))
    expect(releaseNotesCachePath(base, env)).toBe(path.join(customData, 'state', 'release-notes-cache.json'))
    expect(releaseNotesCachePath(base, { ...env, LLBOT_STATE_DIR: path.join(base, 'custom-state') }))
      .toBe(path.join(base, 'custom-state', 'release-notes-cache.json'))

    mkdirSync(installDir, { recursive: true })
    writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: '@luckylillia-dev/luckylillia', version: '9.0.0' }))
    writeFileSync(path.join(installDir, 'llbot.js'), '')
    writeFileSync(path.join(installDir, 'llbot-core.js'), '')

    const rtDir = runtimeDir(base, env)
    mkdirSync(rtDir, { recursive: true })
    writeFileSync(path.join(rtDir, 'package.json'), JSON.stringify({ name: '@luckylillia-dev/luckylillia', version: '9.1.0' }))
    writeFileSync(path.join(rtDir, 'llbot.js'), '')
    writeFileSync(path.join(rtDir, 'llbot-core.js'), '')

    const choice = chooseCore({ installDir, cwd: base, env, container: true })
    expect(choice.core).toBe(path.join(rtDir, 'llbot-core.js'))
    expect(choice.runtime?.version).toBe('9.1.0')
  })
})

describe('market installer fitsPlatform on Android ARM64', () => {
  it('accepts android-arm64 optionalDependencies and skips desktop/other-arch packages', () => {
    expect(fitsPlatform({ os: ['android'], cpu: ['arm64'] }, 'android', 'arm64')).toBe(true)
    expect(fitsPlatform({ os: ['android'], cpu: ['arm64'] }, 'linux', 'arm64')).toBe(false)
    expect(fitsPlatform({ os: ['android'], cpu: ['x64'] }, 'android', 'arm64')).toBe(false)
    expect(fitsPlatform({ os: ['linux'], cpu: ['arm64'], libc: ['glibc'] }, 'android', 'arm64')).toBe(false)
    expect(fitsPlatform({ os: ['linux'], cpu: ['arm64'], libc: ['musl'] }, 'android', 'arm64')).toBe(false)
    expect(fitsPlatform({ os: ['win32'], cpu: ['x64'] }, 'android', 'arm64')).toBe(false)
    expect(fitsPlatform({ os: ['darwin'], cpu: ['arm64'] }, 'android', 'arm64')).toBe(false)
    expect(fitsPlatform({ os: ['!android'] }, 'android', 'arm64')).toBe(false)
    // Pure JS packages without platform filters always match
    expect(fitsPlatform({}, 'android', 'arm64')).toBe(true)
  })
})

describe('dashboard and file picker resilience on Android SELinux', () => {
  it('dashboard stats stay finite and report cores via availableParallelism when os.cpus() is empty', async () => {
    vi.spyOn(os, 'cpus').mockReturnValue([])
    vi.spyOn(os, 'availableParallelism').mockReturnValue(8)

    const app = createDashboardRoutes({} as any)
    const res = await app.request('/dashboard/stats')
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(Number.isFinite(data.bot.cpu)).toBe(true)
    expect(Number.isFinite(data.bot.memoryPercent)).toBe(true)
    expect(data.system.cpu).toBe(0)
    expect(data.system.label).toBe('8 核')
  })

  it('file picker falls back to cwd on android when HOME is unset and os.homedir() returns /', async () => {
    Object.defineProperty(process, 'platform', { value: 'android', configurable: true })
    vi.spyOn(os, 'homedir').mockReturnValue('/')
    const prevHome = process.env.HOME
    delete process.env.HOME
    try {
      const listing = await listDirectory('')
      expect(listing.path).toBe(path.resolve(process.cwd()))
      expect(listing.home).toBe(process.cwd())
    } finally {
      if (prevHome !== undefined) process.env.HOME = prevHome
    }
  })
})
