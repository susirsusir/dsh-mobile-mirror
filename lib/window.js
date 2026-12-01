/**
 * 独立镜像窗口的宿主侧封装。
 *
 * macOS：`osascript -l JavaScript lib/window.jxa` 创建 NSWindow + WKWebView。
 * Windows：`lib/window-helper/DshMobileMirror.Window.exe` 创建 WinForms + WebView2。
 *
 * 两边使用同一套状态文件协议（frame/focus/heartbeat/pin/right），
 * 这里只负责进程生命周期、窗口去重、心跳和 Edge 降级。
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const HEARTBEAT_MS = 5_000
const WEBVIEW2_INSTALL_URL = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703'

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

function appendQuery(url, query) {
  return `${url}${url.includes('?') ? '&' : '?'}${query}`
}

function findEdge() {
  const roots = [
    process.env['ProgramFiles(x86)'],
    process.env.ProgramFiles,
    process.env.LOCALAPPDATA,
  ].filter(Boolean)
  for (const root of roots) {
    const candidate = join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    if (existsSync(candidate)) return candidate
  }
  return null
}

function windowsArch() {
  if (process.arch === 'arm64') return 'arm64'
  if (process.arch === 'ia32') return 'x86'
  return 'x64'
}

/**
 * @param {{ scriptPath: string, helperPath: string, stateDir: string, log?: (message: string) => void }} options
 */
export function createWindowManager(options) {
  const { scriptPath, helperPath, stateDir } = options
  const log = typeof options.log === 'function' ? options.log : () => {}
  const windows = new Map()

  function stateFiles(serial) {
    const name = fileNameOf(serial)
    return {
      name,
      frameFile: join(stateDir, `${name}.frame`),
      focusFile: join(stateDir, `${name}.focus`),
      heartbeatFile: join(stateDir, `${name}.heartbeat`),
      pinFile: join(stateDir, `${name}.pin`),
      rightFile: join(stateDir, `${name}.right`),
    }
  }

  function existingEntry(serial) {
    const existing = windows.get(serial)
    if (
      existing !== undefined &&
      existing.child.exitCode === null &&
      existing.child.signalCode === null
    ) {
      touch(existing.focusFile)
      return Promise.resolve({ ok: true, existing: true, pid: existing.child.pid, serial })
    }
    return null
  }

  function prepare(serial) {
    mkdirSync(stateDir, { recursive: true })
    const files = stateFiles(serial)
    touch(files.heartbeatFile)
    touch(files.focusFile)
    // 每次打开都从「不置顶」开始；贴右标记先清空，避免旧值一启动就触发移动。
    try {
      writeFileSync(files.pinFile, '0')
      writeFileSync(files.rightFile, '0')
    } catch {
      /* 状态文件写不进去时窗口仍然可用，只是置顶/贴右不生效 */
    }
    return files
  }

  function track(serial, entry) {
    windows.set(serial, entry)
    const cleanup = (code) => {
      if (entry.heartbeat !== null) clearInterval(entry.heartbeat)
      if (windows.get(serial) === entry) windows.delete(serial)
      if (code !== 0 && code !== null) {
        log(`[phone-mirror] window helper exited ${code}: ${String(entry.stderr ?? '').trim()}`)
      }
    }
    entry.cleanup = cleanup
    entry.child.once('exit', cleanup)
    entry.child.once('error', (error) => {
      cleanup(null)
      log(`[phone-mirror] window helper failed: ${error.message}`)
    })
    return entry
  }

  function openMac(serial, url) {
    const files = prepare(serial)
    const child = spawn(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', scriptPath, url, files.frameFile, files.focusFile, files.heartbeatFile, files.pinFile, files.rightFile],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )

    const entry = track(serial, {
      child,
      heartbeat: setInterval(() => touch(files.heartbeatFile), HEARTBEAT_MS),
      focusFile: files.focusFile,
      heartbeatFile: files.heartbeatFile,
      pinFile: files.pinFile,
      rightFile: files.rightFile,
      fallback: false,
      stderr: '',
    })
    entry.heartbeat?.unref?.()
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      entry.stderr = (entry.stderr + chunk).slice(-4096)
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
        const message = String(entry.stderr).trim() || `窗口进程启动后立即退出（code ${code}）`
        const error = new Error(message)
        error.code = 'WINDOW_FAILED'
        reject(error)
      })
    })
  }

  function openEdgeFallback(serial, url, files) {
    const edge = findEdge()
    if (edge === null) {
      const error = new Error('未找到 WebView2 Runtime，也没有找到 Microsoft Edge。')
      error.code = 'WINDOW_EDGE_MISSING'
      throw error
    }

    const profileDir = join(stateDir, 'edge', files.name)
    mkdirSync(profileDir, { recursive: true })
    const child = spawn(
      edge,
      [
        `--app=${appendQuery(url, 'fallback=1')}`,
        '--window-size=360,780',
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
      ],
      { stdio: 'ignore', windowsHide: true },
    )

    track(serial, {
      child,
      heartbeat: null,
      focusFile: files.focusFile,
      heartbeatFile: files.heartbeatFile,
      pinFile: files.pinFile,
      rightFile: files.rightFile,
      fallback: true,
      stderr: '',
    })

    return { ok: true, fallback: 'edge', pid: child.pid, serial, installUrl: WEBVIEW2_INSTALL_URL }
  }

  function openWindows(serial, url) {
    const files = prepare(serial)
    const child = spawn(
      helperPath,
      [url, files.frameFile, files.focusFile, files.heartbeatFile, files.pinFile, files.rightFile, windowsArch()],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )

    const entry = track(serial, {
      child,
      heartbeat: setInterval(() => touch(files.heartbeatFile), HEARTBEAT_MS),
      focusFile: files.focusFile,
      heartbeatFile: files.heartbeatFile,
      pinFile: files.pinFile,
      rightFile: files.rightFile,
      fallback: false,
      stderr: '',
    })
    entry.heartbeat?.unref?.()
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      entry.stderr = (entry.stderr + chunk).slice(-4096)
    })

    return new Promise((resolve, reject) => {
      let settled = false
      let stdout = ''
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      const timer = setTimeout(() => {
        finish(Object.assign(new Error('窗口进程没有在 8 秒内就绪。'), { code: 'WINDOW_TIMEOUT' }))
        try {
          child.kill()
        } catch {
          /* 已经退出 */
        }
      }, 8_000)
      timer.unref?.()

      child.stdout?.on('data', (chunk) => {
        stdout += chunk
        if (!stdout.includes('READY')) return
        finish(null, { ok: true, pid: child.pid, serial })
      })

      child.once('error', (error) => finish(error))
      child.once('exit', (code) => {
        if (settled) return
        const text = String(entry.stderr).trim()
        if (code === 2 || text.includes('WEBVIEW2_MISSING') || text.includes('WEBVIEW2_INIT_FAILED')) {
          try {
            const result = openEdgeFallback(serial, url, files)
            finish(null, result)
          } catch (fallbackError) {
            const error = new Error(
              `WebView2 Runtime 未安装，Edge 降级也失败：${fallbackError.message}。安装地址：${WEBVIEW2_INSTALL_URL}`,
            )
            error.code = 'WINDOW_EDGE_MISSING'
            finish(error)
          }
          return
        }
        const error = new Error(text || `窗口进程启动后立即退出（code ${code}）`)
        error.code = 'WINDOW_FAILED'
        finish(error)
      })
    })
  }

  function open(serial, url) {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      const error = new Error('独立窗口目前只支持 macOS 和 Windows。')
      error.code = 'WINDOW_UNSUPPORTED'
      throw error
    }

    const existing = existingEntry(serial)
    if (existing !== null) return existing

    if (process.platform === 'darwin') return openMac(serial, url)
    return openWindows(serial, url)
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
    if (entry.fallback) {
      const error = new Error('Edge 降级窗口不支持置顶，请安装 WebView2 Runtime 后重新打开。')
      error.code = 'WINDOW_FALLBACK_LIMITED'
      throw error
    }
    writeFileSync(entry.pinFile, pinned ? '1' : '0')
    return { ok: true, serial, pinned: Boolean(pinned) }
  }

  /** 贴右；写一个新的标记值，helper 看到变化后把窗口移到屏幕右侧。 */
  function snapRight(serial) {
    const entry = requireEntry(serial)
    if (entry.fallback) {
      const error = new Error('Edge 降级窗口不支持贴右，请安装 WebView2 Runtime 后重新打开。')
      error.code = 'WINDOW_FALLBACK_LIMITED'
      throw error
    }
    writeFileSync(entry.rightFile, String(Date.now()))
    return { ok: true, serial }
  }

  function closeAll() {
    for (const entry of windows.values()) {
      if (entry.heartbeat !== null) clearInterval(entry.heartbeat)
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(entry.child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          })
        } else {
          entry.child.kill('SIGTERM')
        }
      } catch {
        /* 已经退出 */
      }
    }
    windows.clear()
  }

  return { open, setPinned, snapRight, closeAll }
}
