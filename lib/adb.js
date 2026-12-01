/**
 * adb 的最小封装：只做设备枚举、抓帧、UI 树和输入注入。
 *
 * 这里刻意不引第三方 ADB 库：骨架阶段用系统里的 adb 二进制就够跑通闭环，
 * 后续换成 scrcpy（H.264）时只替换 capture 这一层。
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

const EXEC_TIMEOUT_MS = 20_000
const EXEC_MAX_BUFFER = 64 * 1024 * 1024

/** 插件自己下载的 platform-tools 放在用户目录，避免依赖用户手工装 SDK。 */
export function platformToolsDir() {
  return join(homedir(), '.dsh', 'phone-mirror', 'platform-tools')
}

export function managedAdbPath() {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb'
  return join(platformToolsDir(), 'platform-tools', exe)
}

/** 依次尝试显式配置、ANDROID_HOME、Android Studio 默认路径、PATH。 */
export function resolveAdb(configured) {
  const candidates = []
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb'
  if (typeof configured === 'string' && configured.trim() !== '') candidates.push(configured.trim())
  const home = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
  if (typeof home === 'string' && home !== '') candidates.push(join(home, 'platform-tools', exe))
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA
    if (typeof local === 'string' && local !== '') {
      candidates.push(join(local, 'Android', 'Sdk', 'platform-tools', exe))
    }
    candidates.push(join(homedir(), 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools', exe))
  } else {
    candidates.push(join(homedir(), 'Library/Android/sdk/platform-tools/adb'))
    candidates.push(join(homedir(), 'Android/Sdk/platform-tools/adb'))
  }
  for (const candidate of candidates) {
    if (candidate !== 'adb' && candidate !== 'adb.exe' && existsSync(candidate)) return candidate
  }
  return 'adb'
}

function commandPath(name) {
  return process.platform === 'win32' ? `${name}.exe` : name
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 120_000, windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error !== null) reject(new AdbError(String(stderr || error.message).trim() || `命令失败：${command}`, 'COMMAND_FAILED'))
      else resolve({ stdout, stderr })
    })
  })
}

/** 没装 adb 时下载官方 platform-tools；只从 dl.google.com 取，失败就退回系统 adb。 */
export async function ensureAdb(configured, { log } = {}) {
  const resolved = resolveAdb(configured)
  if (resolved !== 'adb' && resolved !== 'adb.exe') return resolved
  try {
    await runAdb(resolved, ['version'], { timeoutMs: 8_000 })
    return resolved
  } catch {
    // 系统 PATH 里没有可用的 adb，走受管下载
  }
  const managed = managedAdbPath()
  if (existsSync(managed)) return managed
  if (process.env.DSPM_NO_ADB_DOWNLOAD === '1') return resolved
  try {
    log?.('[phone-mirror] adb not found; downloading platform-tools…')
    return await downloadPlatformTools({ log })
  } catch (error) {
    log?.(`[phone-mirror] platform-tools download failed: ${error?.message ?? error}`)
    return resolved
  }
}

/** 下载并解压官方 platform-tools；返回 adb 绝对路径。 */
export async function downloadPlatformTools({ log } = {}) {
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'darwin'
  const root = platformToolsDir()
  const archive = join(root, 'platform-tools.zip')
  const unpack = join(root, 'unpack')
  await mkdir(root, { recursive: true })
  await rm(unpack, { recursive: true, force: true })
  await mkdir(unpack, { recursive: true })
  const url = `https://dl.google.com/android/repository/platform-tools-latest-${platform}.zip`
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok || response.body === null) throw new AdbError(`下载 platform-tools 失败：HTTP ${response.status}`, 'TOOLS_DOWNLOAD_FAILED')
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archive))
  const info = await stat(archive)
  if (info.size < 5 * 1024 * 1024) throw new AdbError('platform-tools 压缩包异常（太小）', 'TOOLS_DOWNLOAD_INVALID')
  try {
    if (process.platform === 'win32') {
      await runCommand('tar', ['-xf', archive, '-C', unpack])
    } else {
      try {
        await runCommand('unzip', ['-q', archive, '-d', unpack])
      } catch {
        await runCommand('tar', ['-xf', archive, '-C', unpack])
      }
    }
  } finally {
    await rm(archive, { force: true })
  }
  let adbPath = join(unpack, 'platform-tools', commandPath('adb'))
  if (!existsSync(adbPath)) {
    // 少数解压工具会多套一层目录，兜底找一下。
    const entries = await readdir(unpack, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = join(unpack, entry.name, 'platform-tools', commandPath('adb'))
      if (existsSync(candidate)) { adbPath = candidate; break }
      const direct = join(unpack, entry.name, commandPath('adb'))
      if (existsSync(direct)) { adbPath = direct; break }
    }
  }
  if (!existsSync(adbPath)) throw new AdbError('platform-tools 解压后没有找到 adb', 'TOOLS_EXTRACT_FAILED')
  // 固定成 <root>/platform-tools/adb，和 managedAdbPath() 保持一致，下次启动不再重复下载。
  const installed = join(root, 'platform-tools')
  await rm(installed, { recursive: true, force: true })
  await rename(dirname(adbPath), installed)
  await rm(unpack, { recursive: true, force: true })
  const finalAdb = join(installed, commandPath('adb'))
  if (!existsSync(finalAdb)) throw new AdbError('platform-tools 安装后没有找到 adb', 'TOOLS_EXTRACT_FAILED')
  if (process.platform !== 'win32') await chmod(finalAdb, 0o755)
  await runAdb(finalAdb, ['version'], { timeoutMs: 8_000 })
  log?.(`[phone-mirror] platform-tools ready at ${finalAdb}`)
  return finalAdb
}

/** 执行一次 adb，返回 Buffer（截图是二进制，统一不转码）。 */
export function runAdb(adb, args, { timeoutMs = EXEC_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      adb,
      args,
      { timeout: timeoutMs, maxBuffer: EXEC_MAX_BUFFER, encoding: 'buffer', signal, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = Buffer.concat([stdout, stderr]).toString('utf8').trim()
          reject(new AdbError(detail === '' ? String(error.message) : detail, error.code))
          return
        }
        resolve(stdout)
      },
    )
  })
}

export class AdbError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'AdbError'
    this.code = typeof code === 'string' ? code : 'ADB_FAILED'
  }
}

/**
 * `adb devices -l` 的解析结果。
 * 只认 state 为 device 的条目；unauthorized / offline 会带进 error 供面板提示。
 */
export async function listDevices(adb) {
  const text = (await runAdb(adb, ['devices', '-l'])).toString('utf8')
  const devices = []
  for (const line of text.split('\n').slice(1)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const [serial, state, ...rest] = trimmed.split(/\s+/)
    const props = {}
    for (const token of rest) {
      const index = token.indexOf(':')
      if (index > 0) props[token.slice(0, index)] = token.slice(index + 1)
    }
    devices.push({
      serial,
      state,
      model: props.model ?? '',
      product: props.product ?? '',
      transport: props.transport_id === undefined ? 'unknown' : props.usb !== undefined ? 'usb' : 'tcp',
    })
  }
  return devices
}

/** PNG 尺寸直接从 IHDR 读，避免为了量宽度去解一轮图。 */
export function pngSize(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

export async function capturePng(adb, serial) {
  const buffer = await runAdb(adb, ['-s', serial, 'exec-out', 'screencap', '-p'])
  const size = pngSize(buffer)
  if (size === undefined) throw new AdbError('screencap 返回的不是 PNG（可能是 FLAG_SECURE 黑屏或设备忙）', 'SCREENSHOT_INVALID')
  return { buffer, ...size }
}

const boundsPattern = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/

function parseBounds(value) {
  const match = boundsPattern.exec(value ?? '')
  if (match === null) return undefined
  const [x1, y1, x2, y2] = match.slice(1).map(Number)
  return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) }
}

function attribute(attributes, name) {
  const match = new RegExp(`${name}="([^"]*)"`).exec(attributes)
  return match === null ? '' : match[1]
}

/**
 * uiautomator dump → 精简 JSON。
 *
 * 保留 text / content-desc / resource-id / bounds，丢掉 long-clickable、checked
 * 之类对定位没帮助的字段——它最终会进模型上下文，越短越省。
 */
export async function dumpUiTree(adb, serial, { interactiveOnly = false } = {}) {
  const remote = '/sdcard/dsh-phone-window.xml'
  await runAdb(adb, ['-s', serial, 'shell', 'uiautomator', 'dump', remote])
  const xml = (await runAdb(adb, ['-s', serial, 'exec-out', 'cat', remote])).toString('utf8')
  const nodes = []
  for (const match of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attributes = match[1]
    const clickable = attribute(attributes, 'clickable') === 'true'
    const text = attribute(attributes, 'text')
    const desc = attribute(attributes, 'content-desc')
    if (interactiveOnly && !clickable && text === '' && desc === '') continue
    nodes.push({
      text,
      desc,
      id: attribute(attributes, 'resource-id'),
      cls: attribute(attributes, 'class'),
      clickable,
      scrollable: attribute(attributes, 'scrollable') === 'true',
      bounds: parseBounds(attribute(attributes, 'bounds')),
    })
  }
  const packageName = /package="([^"]*)"/.exec(xml)?.[1] ?? ''
  return { package: packageName, nodes }
}

/** 当前前台窗口，用于判断 agent 有没有把 App 打开到预期位置。 */
export async function currentWindow(adb, serial) {
  // 用 `dumpsys window`（不带 windows 子命令）：部分 ROM 的逐窗口列表里没有 mCurrentFocus。
  const text = (await runAdb(adb, ['-s', serial, 'shell', 'dumpsys', 'window'])).toString('utf8')
  const focus = /mCurrentFocus=Window\{[^}]*?\s([\w.]+)\/([\w.$]+)\}/.exec(text)
  if (focus === null) return ''
  return `${focus[1]}/${focus[2]}`
}

/** bounds 中心点：点击坐标一律从控件树算，不让模型自己数像素。 */
export function nodeCenter(node) {
  const { x, y, width, height } = node.bounds
  return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) }
}

export function nodeLabel(node) {
  return node.text !== '' ? node.text : node.desc !== '' ? node.desc : node.id
}

function matchesQuery(node, { query, exact, clickableOnly }) {
  if (clickableOnly && !node.clickable) return false
  if (query === undefined || query === '') return true
  const fields = [node.text, node.desc, node.id, node.cls]
  if (exact) return fields.some((field) => field === query)
  const needle = query.toLowerCase()
  return fields.some((field) => field.toLowerCase().includes(needle))
}

/** 在已抓到的控件树里筛节点，返回带中心坐标的副本。 */
export function findNodes(nodes, options = {}) {
  const limit = Number.isFinite(options.limit) ? options.limit : 20
  const matched = []
  for (const node of nodes) {
    if (node.bounds.width <= 0 || node.bounds.height <= 0) continue
    if (!matchesQuery(node, options)) continue
    matched.push({ ...node, label: nodeLabel(node), center: nodeCenter(node) })
    if (matched.length >= limit) break
  }
  return matched
}

/**
 * 等一个节点出现（或消失）：每 intervalMs 抓一次树，命中就返回，超时返回 found:false。
 * 断言优先用它，agent 就不用「截图 → 猜 → 再截图」。
 */
export async function waitForNode(adb, serial, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 10_000
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(150, options.intervalMs) : 400
  const startedAt = Date.now()
  let attempts = 0
  let lastPackage = ''
  let lastCount = 0
  for (;;) {
    attempts += 1
    const tree = await dumpUiTree(adb, serial, { interactiveOnly: options.interactiveOnly !== false })
    lastPackage = tree.package
    lastCount = tree.nodes.length
    const matched = findNodes(tree.nodes, { ...options, limit: options.limit ?? 5 })
    const found = options.absent === true ? matched.length === 0 : matched.length > 0
    const waitedMs = Date.now() - startedAt
    if (found) {
      return { found: true, waitedMs, attempts, package: tree.package, nodeCount: tree.nodes.length, matches: matched }
    }
    if (waitedMs + intervalMs > timeoutMs) {
      return {
        found: false,
        waitedMs,
        attempts,
        package: lastPackage,
        nodeCount: lastCount,
        timeout: options.absent === true ? 'still_present' : 'not_found',
        matches: matched,
      }
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/**
 * 等界面稳定（连续 stableMs 内控件树不变），用于「点完等一下再断言」。
 */
export async function waitForStable(adb, serial, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 8_000
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(150, options.intervalMs) : 300
  const stableMs = Number.isFinite(options.stableMs) ? Math.max(150, options.stableMs) : 600
  const startedAt = Date.now()
  let previousHash = ''
  let stableSince = 0
  let packageName = ''
  let nodeCount = 0
  let samples = 0
  for (;;) {
    const tree = await dumpUiTree(adb, serial, { interactiveOnly: true })
    packageName = tree.package
    nodeCount = tree.nodes.length
    samples += 1
    const hash = createHash('sha1')
      .update(tree.package)
      .update(
        tree.nodes
          .map((node) => `${node.id}|${node.text}|${node.desc}|${node.bounds.x},${node.bounds.y},${node.bounds.width},${node.bounds.height}`)
          .join('\n'),
      )
      .digest('hex')
    const nowMs = Date.now()
    if (hash !== previousHash) {
      previousHash = hash
      stableSince = nowMs
    } else if (nowMs - stableSince >= stableMs) {
      return { stable: true, waitedMs: nowMs - startedAt, samples, package: packageName, nodeCount, treeHash: hash }
    }
    if (nowMs - startedAt + intervalMs > timeoutMs) {
      return { stable: false, waitedMs: nowMs - startedAt, samples, package: packageName, nodeCount, treeHash: previousHash, timeout: 'never_stable' }
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

export async function tap(adb, serial, x, y) {
  await runAdb(adb, ['-s', serial, 'shell', 'input', 'tap', String(x), String(y)])
}

export async function swipe(adb, serial, from, to, durationMs = 300) {
  await runAdb(adb, [
    '-s', serial, 'shell', 'input', 'swipe',
    String(from.x), String(from.y), String(to.x), String(to.y), String(durationMs),
  ])
}

/** `input text` 只认 ASCII：空格转 %s，其余非 ASCII 交给调用方决定（见 phone_type 说明）。 */
export async function typeText(adb, serial, text) {
  const encoded = text.replace(/\s/g, '%s')
  await runAdb(adb, ['-s', serial, 'shell', 'input', 'text', encoded])
}

/** 从 `ip route` / `ip addr` / `ifconfig` 里挑一个可用的 Wi-Fi IPv4。 */
export async function deviceWifiAddress(adb, serial) {
  const commands = [
    ['shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0'],
    ['shell', 'ip', 'route'],
    ['shell', 'ifconfig', 'wlan0'],
  ]
  for (const args of commands) {
    try {
      const text = (await runAdb(adb, ['-s', serial, ...args])).toString('utf8')
      const matches = [...text.matchAll(/\b(?:src\s+|inet\s+(?:addr:)?)(\d{1,3}(?:\.\d{1,3}){3})/g)]
      for (const match of matches) {
        const address = match[1]
        if (address !== '127.0.0.1' && address !== '0.0.0.0') return address
      }
    } catch {
      // 换下一条命令
    }
  }
  return ''
}

export async function enableTcpip(adb, serial, port = 5555) {
  const text = (await runAdb(adb, ['-s', serial, 'tcpip', String(port)])).toString('utf8').trim()
  return text
}

export async function connectAdb(adb, address) {
  const text = (await runAdb(adb, ['connect', address])).toString('utf8').trim()
  if (!/connected|already connected/i.test(text)) throw new AdbError(text || `连接 ${address} 失败`, 'WIRELESS_CONNECT_FAILED')
  return text
}

export async function pairAdb(adb, address, code) {
  const text = (await runAdb(adb, ['pair', address, String(code)])).toString('utf8').trim()
  if (!/successfully paired/i.test(text)) throw new AdbError(text || '配对失败', 'WIRELESS_PAIR_FAILED')
  return text
}

export async function disconnectAdb(adb, address) {
  const text = (await runAdb(adb, ['disconnect', address])).toString('utf8').trim()
  return text
}

export async function sendKey(adb, serial, key) {
  const code = /^\d+$/.test(key) ? key : KEY_CODES[key.toLowerCase()]
  if (code === undefined) throw new AdbError(`未知按键 "${key}"，可用：${Object.keys(KEY_CODES).join(', ')}`, 'UNKNOWN_KEY')
  await runAdb(adb, ['-s', serial, 'shell', 'input', 'keyevent', String(code)])
}

const KEY_CODES = {
  home: 3,
  back: 4,
  call: 5,
  endcall: 6,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  center: 23,
  volumeup: 24,
  volumedown: 25,
  power: 26,
  camera: 27,
  clear: 28,
  tab: 61,
  enter: 66,
  del: 67,
  menu: 82,
  notification: 83,
  search: 84,
  playpause: 85,
  next: 87,
  previous: 88,
  mute: 91,
  pageup: 92,
  pagedown: 93,
  recent: 187,
  wakeup: 224,
  sleep: 223,
}