/**
 * 独立镜像窗口的宿主侧封装。
 *
 * 真正的窗口由 `osascript -l JavaScript lib/window.jxa` 创建：macOS 自带 osascript，
 * 不需要编译，也不需要用户另装一个 App。这里只负责进程生命周期、窗口去重和心跳。
 */

import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const HEARTBEAT_MS = 5_000

function touch(path) {
  try {
    writeFileSync(path, String(Date.now()))
  } catch {
    /* 心跳/焦点文件写不进去不影响窗口本身 */
  }
}

function fileNameOf(serial) {
  return serial.replace(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * @param {{ scriptPath: string, stateDir: string, log?: (message: string) => void }} options
 */
export function createWindowManager(options) {
  const { scriptPath, stateDir } = options
  const log = typeof options.log === 'function' ? options.log : () => {}
  const windows = new Map()

  function open(serial, url) {
    if (process.platform !== 'darwin') {
      const error = new Error('独立窗口目前只支持 macOS。')
      error.code = 'WINDOW_UNSUPPORTED'
      throw error
    }

    const existing = windows.get(serial)
    if (existing !== undefined && existing.child.exitCode === null && existing.child.signalCode === null) {
      touch(existing.focusFile)
      return Promise.resolve({ ok: true, existing: true, pid: existing.child.pid, serial })
    }

    mkdirSync(stateDir, { recursive: true })
    const name = fileNameOf(serial)
    const frameFile = join(stateDir, `${name}.frame`)
    const focusFile = join(stateDir, `${name}.focus`)
    const heartbeatFile = join(stateDir, `${name}.heartbeat`)
    const pinFile = join(stateDir, `${name}.pin`)
    const rightFile = join(stateDir, `${name}.right`)

    touch(heartbeatFile)
    touch(focusFile)
    // 每次打开都从「不置顶」开始；贴右标记先清空，避免旧值一启动就触发移动。
    try {
      writeFileSync(pinFile, '0')
      writeFileSync(rightFile, '0')
    } catch {
      /* 状态文件写不进去时窗口仍然可用，只是置顶/贴右不生效 */
    }

    const child = spawn(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', scriptPath, url, frameFile, focusFile, heartbeatFile, pinFile, rightFile],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )

    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4096)
    })

    const heartbeat = setInterval(() => touch(heartbeatFile), HEARTBEAT_MS)
    heartbeat.unref?.()

    const entry = { child, heartbeat, focusFile, heartbeatFile, pinFile, rightFile }
    windows.set(serial, entry)

    const cleanup = (code) => {
      clearInterval(heartbeat)
      if (windows.get(serial) === entry) windows.delete(serial)
      if (code !== 0 && code !== null) {
        log(`[phone-mirror] window helper exited ${code}: ${stderr.trim()}`)
      }
    }
    child.once('exit', cleanup)
    child.once('error', (error) => {
      cleanup(null)
      log(`[phone-mirror] window helper failed: ${error.message}`)
    })

    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve({ ok: true, pid: child.pid, serial })
      }, 250)
      timer.unref?.()

      child.once('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.once('exit', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const message = stderr.trim() || `窗口进程启动后立即退出（code ${code}）`
        const error = new Error(message)
        error.code = 'WINDOW_FAILED'
        reject(error)
      })
    })
  }

  function requireEntry(serial) {
    const entry = windows.get(serial)
    if (entry === undefined || entry.child.exitCode !== null || entry.child.signalCode !== null) {
      const error = new Error('独立窗口还没有打开。')
      error.code = 'WINDOW_NOT_OPEN'
      throw error
    }
    return entry
  }

  /** 置顶开关；helper 每秒轮询 pin 文件并切换窗口层级。 */
  function setPinned(serial, pinned) {
    const entry = requireEntry(serial)
    writeFileSync(entry.pinFile, pinned ? '1' : '0')
    return { ok: true, serial, pinned: Boolean(pinned) }
  }

  /** 贴右；写一个新的标记值，helper 看到变化后把窗口移到屏幕右侧。 */
  function snapRight(serial) {
    const entry = requireEntry(serial)
    writeFileSync(entry.rightFile, String(Date.now()))
    return { ok: true, serial }
  }

  function closeAll() {
    for (const entry of windows.values()) {
      clearInterval(entry.heartbeat)
      try {
        entry.child.kill('SIGTERM')
      } catch {
        /* 已经退出 */
      }
    }
    windows.clear()
  }

  return { open, setPinned, snapRight, closeAll }
}
