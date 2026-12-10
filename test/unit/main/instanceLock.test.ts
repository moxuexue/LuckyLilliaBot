import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'llbot-lock-android-'))
const STATE_DIR = path.join(DATA_DIR, 'state')
const unlinkCalls: string[] = []

vi.mock('@/common/globalVars', () => ({
  DATA_DIR,
  STATE_DIR,
  TEMP_DIR: path.join(DATA_DIR, 'temp'),
  LOG_DIR: path.join(DATA_DIR, 'logs'),
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    unlinkSync: (file: Parameters<typeof actual.unlinkSync>[0]) => {
      unlinkCalls.push(String(file))
      return actual.unlinkSync(file)
    },
  }
})

const { endpointsFor, InstanceLockedError, isAbstractSocket, lockInstance, lockManager, runningInstances } =
  await import('@/main/instanceLock')

const originalPlatform = process.platform

function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

interface MockNetOptions {
  refuseFs?: boolean
  staleEndpoints?: Set<string>
}

/** Simulates Linux/Android Unix socket behavior (both abstract namespace and filesystem) on any host OS. */
function installMockNet(options: MockNetOptions = {}) {
  const bound = new Set<string>()
  const listened: string[] = []
  const stale = options.staleEndpoints ?? new Set<string>()

  const createServerSpy = vi.spyOn(net, 'createServer').mockImplementation(() => {
    const server = new EventEmitter() as unknown as net.Server
    let activeEndpoint: string | undefined
    ;(server as any).listen = (endpoint: string, cb?: () => void) => {
      listened.push(endpoint)
      queueMicrotask(() => {
        if (!isAbstractSocket(endpoint) && options.refuseFs) {
          server.emit('error', Object.assign(new Error(`listen EACCES ${endpoint}`), { code: 'EACCES' }))
          return
        }
        if (bound.has(endpoint) || stale.has(endpoint)) {
          server.emit('error', Object.assign(new Error(`listen EADDRINUSE ${endpoint}`), { code: 'EADDRINUSE' }))
          return
        }
        bound.add(endpoint)
        activeEndpoint = endpoint
        cb?.()
      })
      return server
    }
    ;(server as any).unref = () => server
    ;(server as any).close = () => {
      if (activeEndpoint) {
        bound.delete(activeEndpoint)
        activeEndpoint = undefined
      }
      return server
    }
    return server
  })

  const connectSpy = vi.spyOn(net, 'connect').mockImplementation((endpoint: unknown) => {
    const socket = new EventEmitter() as unknown as net.Socket
    const target = typeof endpoint === 'string' ? endpoint : String((endpoint as { path?: string })?.path ?? '')
    ;(socket as any).destroy = () => socket
    queueMicrotask(() => {
      if (bound.has(target)) socket.emit('connect')
      else socket.emit('error', Object.assign(new Error(`connect ECONNREFUSED ${target}`), { code: 'ECONNREFUSED' }))
    })
    return socket
  })

  return { bound, listened, stale, createServerSpy, connectSpy }
}

beforeEach(() => {
  unlinkCalls.length = 0
  rmSync(STATE_DIR, { recursive: true, force: true })
  setPlatform(originalPlatform)
})

afterEach(() => {
  setPlatform(originalPlatform)
  vi.restoreAllMocks()
})

afterAll(() => {
  setPlatform(originalPlatform)
  rmSync(DATA_DIR, { recursive: true, force: true })
})

describe('instanceLock endpoint selection', () => {
  it('identifies Linux/Android abstract namespace sockets by leading NUL byte', () => {
    expect(isAbstractSocket('\0llbot-1234567890ab-default')).toBe(true)
    expect(isAbstractSocket('/tmp/llbot-1234567890ab-default.sock')).toBe(false)
    expect(isAbstractSocket('\\\\.\\pipe\\llbot-1234567890ab-default')).toBe(false)
  })

  it('puts abstract namespace socket first on android', () => {
    const endpoints = endpointsFor('default', 'android')
    expect(endpoints[0]).toMatch(/^\0llbot-[0-9a-f]{12}-default$/)
    expect(isAbstractSocket(endpoints[0])).toBe(true)
    expect(endpoints.length).toBeGreaterThanOrEqual(2)
  })

  it('keeps filesystem sockets first on linux with abstract socket as fallback', () => {
    const endpoints = endpointsFor('default', 'linux')
    expect(isAbstractSocket(endpoints[0])).toBe(false)
    expect(endpoints[0].endsWith('.sock')).toBe(true)
    expect(endpoints.at(-1)).toMatch(/^\0llbot-[0-9a-f]{12}-default$/)
  })

  it('uses only filesystem sockets on darwin and named pipe on win32', () => {
    const macEndpoints = endpointsFor('default', 'darwin')
    expect(macEndpoints.every(ep => !isAbstractSocket(ep) && ep.endsWith('.sock'))).toBe(true)

    const winEndpoints = endpointsFor('default', 'win32')
    expect(winEndpoints).toHaveLength(1)
    expect(winEndpoints[0]).toMatch(/^\\\\\.\\pipe\\llbot-[0-9a-f]{12}-default$/)
  })
})

describe('instanceLock on Android (abstract namespace sockets)', () => {
  it('acquires, detects conflict, lists runningInstances, and releases without calling unlinkSync on abstract sockets', async () => {
    setPlatform('android')
    const mock = installMockNet({ refuseFs: true })

    const release = await lockInstance('bot-a')
    expect(mock.listened).toHaveLength(1)
    expect(isAbstractSocket(mock.listened[0])).toBe(true)
    expect(mock.listened[0]).toMatch(/^\0llbot-[0-9a-f]{12}-bot-a$/)

    // Second lock hits EADDRINUSE on abstract socket -> immediately held without unlinking
    await expect(lockInstance('bot-a')).rejects.toBeInstanceOf(InstanceLockedError)
    expect(unlinkCalls).toEqual([])

    // runningInstances detects live abstract socket and ignores stale holder files
    const releaseB = await lockInstance('bot-b')
    writeFileSync(path.join(STATE_DIR, 'instances', 'bot-dead.json'), JSON.stringify({ pid: 999999, host: 'android', since: 0 }))
    const running = await runningInstances('bot-a')
    expect(running).toEqual(['bot-b'])

    // Release closes abstract socket and unlinks only the JSON holder file, never the \0 socket
    releaseB()
    expect(await runningInstances('bot-a')).toEqual([])
    release()

    expect(unlinkCalls.some(isAbstractSocket)).toBe(false)
    expect(unlinkCalls).toContain(path.join(STATE_DIR, 'instances', 'bot-a.json'))
    expect(unlinkCalls).toContain(path.join(STATE_DIR, 'instances', 'bot-b.json'))
    expect(existsSync(path.join(STATE_DIR, 'instances', 'bot-a.json'))).toBe(false)
  })

  it('locks and releases manager cleanly on android when filesystem sockets return EACCES', async () => {
    setPlatform('android')
    const mock = installMockNet({ refuseFs: true })

    const release = await lockManager()
    expect(mock.listened).toHaveLength(1)
    expect(mock.listened[0]).toMatch(/^\0llbot-[0-9a-f]{12}-_manager$/)

    await expect(lockManager()).rejects.toBeInstanceOf(InstanceLockedError)
    await expect(lockManager()).rejects.toThrow('已经有一个管理进程在使用这个数据目录')

    release()
    expect(unlinkCalls.some(isAbstractSocket)).toBe(false)
    expect(unlinkCalls).toContain(path.join(STATE_DIR, 'manager.json'))
  })
})

describe('instanceLock on Linux (filesystem first, abstract fallback)', () => {
  it('falls back to abstract socket on linux when filesystem sockets return EACCES and skips unlinkSync for it', async () => {
    setPlatform('linux')
    const mock = installMockNet({ refuseFs: true })

    const release = await lockInstance('linux-fallback')
    const boundEndpoint = [...mock.bound][0]
    expect(boundEndpoint).toMatch(/^\0llbot-[0-9a-f]{12}-linux-fallback$/)

    release()
    expect(unlinkCalls.some(isAbstractSocket)).toBe(false)
    expect(unlinkCalls).toContain(path.join(STATE_DIR, 'instances', 'linux-fallback.json'))
  })

  it('unlinks stale filesystem socket on EADDRINUSE and unlinks filesystem socket on release', async () => {
    setPlatform('linux')
    const fsEndpoint = endpointsFor('linux-fs', 'linux')[0]
    expect(isAbstractSocket(fsEndpoint)).toBe(false)

    mkdirSync(path.dirname(fsEndpoint), { recursive: true })
    writeFileSync(fsEndpoint, '')

    const stale = new Set([fsEndpoint])
    const mock = installMockNet({ staleEndpoints: stale })

    // When removeFile unlinks the stale file, clear it from the mock stale set so retry succeeds
    const actualUnlink = (await vi.importActual<typeof import('node:fs')>('node:fs')).unlinkSync
    const origLength = unlinkCalls.length
    const originalListen = mock.createServerSpy.getMockImplementation()!
    mock.createServerSpy.mockImplementation(() => {
      const srv = originalListen()
      const rawListen = (srv as any).listen
      ;(srv as any).listen = (ep: string, cb?: () => void) => {
        if (stale.has(ep) && unlinkCalls.includes(ep)) stale.delete(ep)
        return rawListen(ep, cb)
      }
      return srv
    })

    const release = await lockInstance('linux-fs')
    expect(unlinkCalls.slice(origLength)).toContain(fsEndpoint)
    expect(existsSync(fsEndpoint)).toBe(false)

    // Re-create dummy socket file to verify release() unlinks filesystem socket
    writeFileSync(fsEndpoint, '')
    unlinkCalls.length = 0
    release()
    expect(unlinkCalls).toContain(fsEndpoint)
    expect(unlinkCalls).toContain(path.join(STATE_DIR, 'instances', 'linux-fs.json'))
    expect(actualUnlink).toBeTypeOf('function')
  })
})
