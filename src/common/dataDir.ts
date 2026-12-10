import { tmpdir } from 'node:os'
import path from 'node:path'

function resolveOverride(
  env: NodeJS.ProcessEnv,
  key: 'LLBOT_DATA_DIR' | 'LLBOT_TEMP_DIR' | 'LLBOT_LOG_DIR' | 'LLBOT_STATE_DIR',
  cwd: string,
): string | undefined {
  const override = env[key]?.trim()
  return override ? path.resolve(cwd, override) : undefined
}

/** Bot data directory: `LLBOT_DATA_DIR` if set, otherwise `<cwd>/data`. */
export function resolveDataDir(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  return resolveOverride(env, 'LLBOT_DATA_DIR', cwd) ?? path.resolve(cwd, 'data')
}

export function resolveTempDir(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  return resolveOverride(env, 'LLBOT_TEMP_DIR', cwd) ?? path.join(resolveDataDir(cwd, env), 'temp')
}

export function resolveLogDir(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  return resolveOverride(env, 'LLBOT_LOG_DIR', cwd) ?? path.join(resolveDataDir(cwd, env), 'logs')
}

export function resolveStateDir(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  return resolveOverride(env, 'LLBOT_STATE_DIR', cwd) ?? path.join(resolveDataDir(cwd, env), 'state')
}

/**
 * A writable temp directory. On Android `/tmp` does not exist and rootfs is read-only; when the launcher
 * does not set `TMPDIR`/`TMP`/`TEMP`, Node's `os.tmpdir()` falls back to `/tmp`, so use the bot's temp dir instead.
 */
export function writableTmpDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  cwd = process.cwd(),
): string {
  if (platform === 'android' && !env.TMPDIR && !env.TMP && !env.TEMP) {
    return resolveTempDir(cwd, env)
  }
  return tmpdir()
}
