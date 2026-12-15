/**
 * iOS（CoreDevice）投屏通道。
 *
 * 这里刻意不内置 Apple 的私有实现：CoreDevice / DisplayService 的协议由
 * 外部 Python sidecar 负责（pymobiledevice3 + PyAV，单独分发，GPL）。插件只做
 * 三件事——发现 usbmux 设备、拉起/托管 sidecar、把它的流和输入接口代理给页面。
 * 这样 MIT 包本身不夹带 GPL 代码，用户也可以自己替换 sidecar。
 */

import { spawn, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer as createNetServer, connect as netConnect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

const READY_TIMEOUT_MS = 75_000
const REMOTE_TIMEOUT_MS = 4_000
const LIST_TIMEOUT_MS = 1_500

const LIST_DEVICES_PLIST = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0"><dict>',
  '<key>ClientVersionString</key><string>dsh-mobile-mirror</string>',
  '<key>MessageType</key><string>ListDevices</string>',
  '<key>ProgName</key><string>dsh-mobile-mirror</string>',
  '</dict></plist>',
].join('')

function buildUsbmuxPacket(xml) {
  const payload = Buffer.from(xml, 'utf8')
  const header = Buffer.allocUnsafe(16)
  header.writeUInt32LE(16 + payload.length, 0)
  header.writeUInt32LE(1, 4)
  header.writeUInt32LE(8, 8)
  header.writeUInt32LE(1, 12)
  return Buffer.concat([header, payload], 16 + payload.length)
}

/** usbmux 的 ListDevices 返回 plist；只抽 serial/connection，够列表用。 */
function parseProperties(xml) {
  const devices = []
  const propRegex = /<key>Properties<\/key>\s*<dict>([\s\S]*?)<\/dict>/g
  for (const match of xml.matchAll(propRegex)) {
    const block = match[1]
    const serial = /<key>SerialNumber<\/key>\s*<string>([^<]+)<\/string>/.exec(block)?.[1]?.trim() ?? ''
    if (serial === '') continue
    const connection = (/<key>ConnectionType<\/key>\s*<string>([^<]+)<\/string>/.exec(block)?.[1] ?? 'USB').trim()
    const productVersion = (/<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(block)?.[1] ?? '').trim()
    const deviceName = (/<key>DeviceName<\/key>\s*<string>([^<]+)<\/string>/.exec(block)?.[1] ?? 'iPhone').trim()
    devices.push({
      serial,
      connection: connection.toLowerCase() === 'network' ? 'wifi' : 'usb',
      productVersion,
      model: deviceName || 'iPhone',
    })
  }
  return devices
}

/**
 * 不依赖 Python 的设备发现：直接问本机 usbmuxd。
 * Windows 走 27015 端口，macOS/Linux 走 /var/run/usbmuxd。
 */
export function queryUsbmuxDevices(timeoutMs = LIST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const endpoint = process.platform === 'win32'
      ? { host: '127.0.0.1', port: 27015 }
      : { path: '/var/run/usbmuxd' }
    const socket = netConnect(endpoint)
    let buffer = Buffer.alloc(0)
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      resolve(result)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      try {
        socket.write(buildUsbmuxPacket(LIST_DEVICES_PLIST))
      } catch (error) {
        finish({ ok: false, error: error.message, hint: '检查 USB 线，或重新安装 Apple Devices / iTunes（Windows）后重试。', devices: [] })
      }
    })
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < 16) return
      const total = buffer.readUInt32LE(0)
      if (buffer.length < total) return
      const xml = buffer.subarray(16, total).toString('utf8')
      finish({ ok: true, error: '', devices: parseProperties(xml) })
    })
    socket.once('timeout', () => finish({ ok: false, error: '连接 Apple Mobile Device Service 超时', hint: 'Apple Mobile Device Service / usbmuxd 没有响应：重启该服务或重新插拔 USB。', devices: [] }))
    socket.once('error', (error) => {
      finish({
        ok: false,
        error: error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
          ? '未检测到 Apple Mobile Device Service（请安装 Apple Devices 或 iTunes）'
          : error.message,
        hint: 'macOS 检查 /var/run/usbmuxd；Windows 安装并启动 Apple Mobile Device Service；Linux 安装 usbmuxd。',
        devices: [],
      })
    })
  })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

function defaultBridgePath() {
  return join(homedir(), '.dsh', 'phone-mirror', 'ios-bridge', 'ios_bridge.py')
}

/**
 * 把 sidecar / Python / CoreDevice 的原始报错翻译成用户能执行的动作。
 * 不改变原始 message（调试仍能看到），只补一个 hint。
 */
function classifyIosFailure(message, fallback = 'iOS 投屏启动失败') {
  const raw = String(message ?? '').trim()
  const text = raw || fallback
  const lower = text.toLowerCase()
  if (/refused to trust|trust this computer|pairing|pair record|未信任|信任/.test(lower)) {
    return { message: text, hint: 'iPhone 尚未信任这台电脑：解锁手机，点「信任」，再重新点一次「连接」。' }
  }
  if (/developer mode|developermode|开发者模式/.test(lower)) {
    return { message: text, hint: 'iPhone 没有开启开发者模式：设置 → 隐私与安全性 → 开发者模式，打开后重启手机。' }
  }
  if (/ios (2[0-6]|[0-9])|requires ios 27|ios 27\+|unsupported ios|system version/.test(lower)) {
    return { message: text, hint: 'CoreDevice 实时投屏需要 iOS 27 及以上；当前 iPhone 的系统版本过低。' }
  }
  if (/developerdiskimage|developer disk image|mount|personalization|tunnel/.test(lower)) {
    return { message: text, hint: '开发者镜像没有挂载成功：保持 iPhone 解锁，重新插拔 USB 后再试；首次连接可能需要几十秒。' }
  }
  if (/no device|not found|mux|usbmux|connect.*device|device.*disconnect/.test(lower)) {
    return { message: text, hint: '没有找到可用的 iPhone：检查 USB 线、解锁并信任本机，确认 Apple Mobile Device Service / usbmuxd 正常。' }
  }
  if (/python|module|importerror|no module|exec format/.test(lower)) {
    return { message: text, hint: 'sidecar 的 Python 环境不完整：用 python3.11+ 安装 pymobiledevice3 和 PyAV，并在 iosPython 里指向它。' }
  }
  return { message: text, hint: '' }
}

/**
 * sidecar 的位置按优先级：
 * 1. 插件配置里的 iosBridge；2. 环境变量 PHONE_MIRROR_IOS_BRIDGE；
 * 3. ~/.dsh/phone-mirror/ios-bridge/ios_bridge.py（用户自己放）。
 * .py 用 python 跑，其余当可执行文件跑。
 */
export function resolveBridge({ bridgePath = '', python = '' } = {}) {
  const path = String(bridgePath || process.env.PHONE_MIRROR_IOS_BRIDGE || defaultBridgePath())
  if (!existsSync(path)) {
    return {
      configured: false,
      path,
      error: '未安装 iOS 投屏 sidecar',
      hint: '安装 pymobiledevice3 和 PyAV 后，把 ios_bridge.py 放到 ~/.dsh/phone-mirror/ios-bridge/，或在插件配置里填 iosBridge。',
    }
  }
  if (path.endsWith('.py')) {
    const bin = String(python || process.env.PHONE_MIRROR_IOS_PYTHON || 'python3')
    return { configured: true, path, python: bin, command: bin, prefix: [path] }
  }
  return { configured: true, path, command: path, prefix: [] }
}

function killTree(child) {
  if (!child?.pid) return
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
    } else {
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
  } catch {}
}

/**
 * 一个 sidecar 进程对应一台 iPhone。视频流保留 sidecar 的原始分帧，
 * 插件只做 HTTP 代理，不重新编码，避免 HEVC 画质/延迟损失。
 */
export function createIosManager({ bridgePath = '', python = '', log = () => {} } = {}) {
  const sessions = new Map()

  const bridgeInfo = () => {
    const resolved = resolveBridge({ bridgePath, python })
    return {
      configured: resolved.configured,
      path: resolved.path,
      error: resolved.error ?? '',
      hint: resolved.hint ?? '',
    }
  }

  const requireSession = (serial) => {
    const session = sessions.get(serial)
    if (session === undefined) {
      const error = new Error('这台 iPhone 还没有打开投屏会话')
      error.code = 'IOS_NOT_OPEN'
      throw error
    }
    return session
  }

  /** 当前会话的元数据；页面刷新/窗口重开时用它恢复朝向和编码参数。 */
  const codecOf = (session) => ({
    codec: session.codec,
    description: session.description,
    display: session.screen === null
      ? null
      : { width: session.screen.width, height: session.screen.height, rotation: session.rotation },
    screen: session.screen,
    rotation: session.rotation,
    deviceName: session.deviceName,
    productVersion: session.productVersion,
  })

  async function post(serial, path, body, timeoutMs = REMOTE_TIMEOUT_MS) {
    const session = requireSession(serial)
    const response = await fetch(`http://127.0.0.1:${session.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? '' : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      const error = new Error(`iOS sidecar 返回 HTTP ${response.status}`)
      error.code = 'IOS_INPUT_FAILED'
      throw error
    }
    return response
  }

  async function open(serial, options = {}) {
    const existing = sessions.get(serial)
    if (existing !== undefined && existing.status === 'running') return { ok: true, existing: true, ...status(serial) }
    if (existing !== undefined) {
      sessions.delete(serial)
      killTree(existing.child)
    }

    const bridge = resolveBridge({ bridgePath, python })
    if (!bridge.configured) {
      const error = new Error(bridge.hint ? `${bridge.error}：${bridge.hint}` : bridge.error)
      error.code = 'IOS_BRIDGE_MISSING'
      error.hint = bridge.hint
      throw error
    }

    const port = await freePort()
    const args = [...bridge.prefix, 'serve', '--udid', serial, '--port', String(port)]
    if (options.wireless === true) args.push('--wireless')
    if (typeof options.host === 'string' && options.host !== '') {
      args.push('--host', options.host)
      if (options.explicitHost === true) args.push('--explicit-host')
    }

    log(`[phone-mirror] starting iOS sidecar for ${serial} on ${port}`)
    const child = spawn(bridge.command, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PHONE_MIRROR_STDIN_QUIT: '1' },
      detached: process.platform !== 'win32',
    })

    const session = {
      serial, child, port, status: 'starting', deviceName: 'iPhone', productVersion: '',
      codec: '', description: '', screen: null, rotation: 0, stderr: '', startedAt: Date.now(),
    }
    sessions.set(serial, session)

    const ready = await new Promise((resolve, reject) => {
      let stdout = ''
      let settled = false
      const timer = setTimeout(() => {
        fail(Object.assign(new Error('启动 iOS 投屏超时（首次连接需要挂载开发者镜像，保持手机解锁后再试）'), {
          code: 'IOS_START_TIMEOUT',
          details: { hint: '保持 iPhone 解锁并停在桌面，重新插拔 USB；首次连接需要挂载开发者镜像，最长约 75 秒。' },
        }))
      }, READY_TIMEOUT_MS)
      const fail = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        session.status = 'failed'
        session.stderr = String(error?.details?.raw || error?.message || '').slice(-2000)
        reject(error)
      }
      const onLine = (line) => {
        const text = line.trim()
        if (!text.startsWith('{')) return
        let message
        try { message = JSON.parse(text) } catch { return }
        if (message.type === 'ready') {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(message)
        } else if (message.type === 'error') {
          const described = classifyIosFailure(message.message, 'iOS 投屏启动失败')
          fail(Object.assign(new Error(described.message), { code: 'IOS_START_FAILED', details: { hint: described.hint, raw: message.message ?? '' } }))
        }
      }
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        stdout += chunk
        const lines = stdout.split(/\r?\n/)
        stdout = lines.pop() ?? ''
        for (const line of lines) onLine(line)
      })
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        session.stderr = (session.stderr + chunk).slice(-2000)
      })
      child.once('error', (error) => {
        const described = classifyIosFailure(error.message, '无法启动 iOS sidecar')
        fail(Object.assign(error, { code: 'IOS_START_FAILED', message: described.message, details: { hint: described.hint, raw: error.message } }))
      })
      child.once('exit', (code) => {
        if (session.status === 'running') {
          session.status = 'failed'
          log(`[phone-mirror] iOS sidecar for ${serial} exited (${code})`)
          return
        }
        const described = classifyIosFailure(session.stderr.trim() || `iOS sidecar 退出（code ${code}）`)
        fail(Object.assign(new Error(described.message), { code: 'IOS_START_FAILED', details: { hint: described.hint, raw: session.stderr.trim() } }))
      })
    })

    session.codec = String(ready.codec ?? '')
    session.description = String(ready.description ?? '')
    session.deviceName = String(ready.deviceName ?? 'iPhone')
    session.productVersion = String(ready.productVersion ?? '')
    session.screen = ready.screen?.width > 0 && ready.screen?.height > 0
      ? { width: Number(ready.screen.width), height: Number(ready.screen.height) }
      : null
    session.rotation = Number.isFinite(Number(ready.screen?.rotation)) ? Number(ready.screen.rotation) : 0
    session.status = 'running'
    if (session.codec === '' || session.description === '') {
      // 少数 sidecar 版本不在 ready 里带编码参数，补一次 /codec。
      try {
        const response = await fetch(`http://127.0.0.1:${port}/codec`, { signal: AbortSignal.timeout(6000) })
        if (response.ok) {
          const info = await response.json()
          session.codec = String(info.codec ?? session.codec)
          session.description = String(info.description ?? session.description)
          if (info.display?.width > 0) {
            session.screen = { width: Number(info.display.width), height: Number(info.display.height) }
            session.rotation = Number(info.display.rotation ?? session.rotation)
          }
        }
      } catch {}
    }
    return { ok: true, ...status(serial) }
  }

  function status(serial) {
    const session = sessions.get(serial)
    if (session === undefined) return { serial, open: false, status: 'closed', bridge: bridgeInfo() }
    return {
      serial,
      open: session.status === 'running',
      status: session.status,
      deviceName: session.deviceName,
      productVersion: session.productVersion,
      screen: session.screen,
      rotation: session.rotation,
      codec: session.codec,
      bridge: bridgeInfo(),
      error: session.status === 'failed' ? (session.stderr.trim().split(/\r?\n/).pop() ?? '') : '',
    }
  }

  async function stream(serial, signal) {
    const session = requireSession(serial)
    const response = await fetch(`http://127.0.0.1:${session.port}/stream.bin`, {
      signal,
      cache: 'no-store',
    })
    if (!response.ok || response.body === null) {
      const error = new Error(`iOS 视频流不可用（HTTP ${response.status}）`)
      error.code = 'IOS_STREAM_FAILED'
      throw error
    }
    return response
  }

  async function close(serial) {
    const session = sessions.get(serial)
    if (session === undefined) return { ok: true, closed: false }
    sessions.delete(serial)
    try { session.child.stdin?.write('quit\n') } catch {}
    try { session.child.stdin?.end() } catch {}
    setTimeout(() => killTree(session.child), 1500).unref?.()
    return { ok: true, closed: true }
  }

  return {
    bridgeInfo,
    devices: queryUsbmuxDevices,
    open,
    status,
    codec: (serial) => codecOf(requireSession(serial)),
    stream,
    close,
    touch: (serial, body) => post(serial, '/touch', body),
    key: (serial, body) => post(serial, '/key', body),
    button: (serial, body) => post(serial, '/button', body),
    rotate: (serial, body) => post(serial, '/rotate', body),
    pli: (serial) => post(serial, '/pli', undefined),
    closeAll() {
      for (const serial of [...sessions.keys()]) void close(serial)
    },
  }
}
