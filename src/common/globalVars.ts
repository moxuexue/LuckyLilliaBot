import path from 'node:path'
import * as os from 'node:os'
import fs from 'fs'
import { existsSync, mkdirSync } from 'node:fs'
import { resolveDataDir, resolveLogDir, resolveStateDir, resolveTempDir } from './dataDir'

export const DATA_DIR: string = resolveDataDir()
if (!existsSync(DATA_DIR)) {
  mkdirSync(DATA_DIR, { recursive: true })
}
export const TEMP_DIR: string = resolveTempDir()
export const LOG_DIR = resolveLogDir()

// Config, plugin data and the WebUI password are per instance or under data/, see common/configPaths.ts
/** The bot's private files: locks. Not for hand edits. */
export const STATE_DIR = resolveStateDir()

export function getFixedDataDir() {
  let dataDir: string = ''
  if (process.platform === 'win32') {
    dataDir = path.join(process.env['LOCALAPPDATA']!, 'llonebot')
  }
  else {
    let home = ''
    try {
      home = os.homedir()
    } catch {
      home = ''
    }
    if (!home || (process.platform === 'android' && home === '/' && !process.env.HOME)) {
      dataDir = DATA_DIR
    } else {
      dataDir = path.join(home, '.llonebot')
    }
  }
  if (!fs.existsSync(dataDir)) {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
    }catch (e) {

    }
  }
  return dataDir
}
