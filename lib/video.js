/**
 * H.264 视频通道。
 *
 * 两条产线，按能力降级：
 *   1. **scrcpy server**（默认）：push 一个 40KB 的 server jar，用 `app_process` 以 shell
 *      身份起一个屏幕捕获进程，MediaCodec 编 H.264，通过 adb 端口转发把码流拉回来。
 *      实测 Android 11 可用，静态界面 3–9fps（编码器按需出帧）、滑动时 18–30fps。
 *   2. **screenrecord**（兜底）：Android 自带的命令行录制。部分 OEM 把它 SELinux 掉了
 *      （部分 OEM 系统上直接 `inaccessible or not found`，SELinux 拦），所以只当备选。
 *
 * 关键在于别自己解 H.264：两种产线都给的是 Annex-B 字节流，切出 NAL 后**把 SPS/PPS
 * 跟着 IDR 打包成 key chunk**，浏览器侧 WebCodecs 就能直接硬解。
 */

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import net from 'node:net'

/** 单帧最长 179s（screenrecord 硬上限 180s），到点自动续一条。 */
const TIME_LIMIT_SECONDS = 179
/** 画质预设：面板通常只有两三百像素宽，默认 720p 足够；大屏/演示可切更高。 */
export const QUALITY_PRESETS = Object.freeze({
  smooth: { label: '流畅', maxSize: 540, maxFps: 30, bitRate: 4_000_000 },
  balanced: { label: '均衡', maxSize: 720, maxFps: 30, bitRate: 8_000_000 },
  sharp: { label: '清晰', maxSize: 1080, maxFps: 30, bitRate: 12_000_000 },
  ultra: { label: '超清', maxSize: 1600, maxFps: 60, bitRate: 20_000_000 },
})
const DEFAULT_QUALITY = 'balanced'
/** 一条视频流没有订阅者时保留多久再停（避免面板刷新时反复拉起）。 */
/** 关键帧超过这个年龄就算「过期」：新订阅者连上来需要重开会话才拿得到 IDR。 */
const KEY_FRESH_MS = 1_500
const IDLE_STOP_MS = 3_000
// 手机画面静止时 scrcpy 不会产生新帧；每秒发一个空心跳，客户端才能区分「静止」和「连接死了」。
const HEARTBEAT_MS = 1_000
/** 进程异常退出后的重启间隔。 */
const RESTART_DELAY_MS = 400
/** 等 scrcpy server 开始监听的最长时间。 */
const SERVER_READY_TIMEOUT_MS = 6_000
/** 设备侧 jar 路径；scrcpy server 启动后会删掉自己，所以每次都要校验。 */
const DEVICE_JAR_PATH = '/data/local/tmp/scrcpy-server.jar'
const SERVER_CLASS = 'com.genymobile.scrcpy.Server'
/** 与 vendor/scrcpy-server-1.25.jar 对应；协议随版本变化，别随手升。 */
const SCRCPY_VERSION = '1.25'

const START_CODE = Buffer.from([0, 0, 0, 1])

/** scrcpy 控制通道：触摸事件（type=2）。位置用视频帧坐标，server 会按屏幕尺寸换算。 */
export function touchControlMessage(action, x, y, width, height) {
  const buffer = Buffer.alloc(28)
  buffer[0] = 2
  buffer[1] = action
  buffer.writeBigUInt64BE(0n, 2)
  buffer.writeUInt32BE(x, 10)
  buffer.writeUInt32BE(y, 14)
  buffer.writeUInt16BE(width, 18)
  buffer.writeUInt16BE(height, 20)
  buffer.writeUInt16BE(0xffff, 22)
  buffer.writeUInt32BE(0, 24)
  return buffer
}

/** scrcpy 控制通道：按键事件（type=0），action 0=down/1=up。 */
export function keyControlMessage(action, keycode) {
  const buffer = Buffer.alloc(14)
  buffer[0] = 0
  buffer[1] = action
  buffer.writeInt32BE(keycode, 2)
  buffer.writeInt32BE(0, 6)
  buffer.writeInt32BE(0, 10)
  return buffer
}

/** scrcpy 1.25 控制通道：滚轮事件（type=3，21 字节）。 */
export function scrollControlMessage(x, y, width, height, hscroll, vscroll) {
  const buffer = Buffer.alloc(21)
  buffer[0] = 3
  buffer.writeUInt32BE(x, 1)
  buffer.writeUInt32BE(y, 5)
  buffer.writeUInt16BE(width, 9)
  buffer.writeUInt16BE(height, 11)
  buffer.writeInt16BE(hscroll, 13)
  buffer.writeInt16BE(vscroll, 15)
  buffer.writeUInt32BE(0, 17)
  return buffer
}

/** scrcpy 1.25 控制通道：文本（type=1，5 + UTF-8）。 */
export function textControlMessage(text) {
  const payload = Buffer.from(String(text), 'utf8').subarray(0, 300)
  const buffer = Buffer.alloc(5 + payload.length)
  buffer[0] = 1
  buffer.writeUInt32BE(payload.length, 1)
  payload.copy(buffer, 5)
  return buffer
}

/** scrcpy 1.25 控制通道：剪贴板（type=9，sequence + paste + len + UTF-8）。 */
export function clipboardControlMessage(sequence, text, paste = true) {
  const payload = Buffer.from(String(text), 'utf8').subarray(0, 256 * 1024)
  const buffer = Buffer.alloc(14 + payload.length)
  buffer[0] = 9
  buffer.writeBigUInt64BE(BigInt(sequence), 1)
  buffer[9] = paste ? 1 : 0
  buffer.writeUInt32BE(payload.length, 10)
  payload.copy(buffer, 14)
  return buffer
}

/** 单字节控制消息：展开通知/收起面板/旋转屏幕等。 */
export function emptyControlMessage(type) {
  return Buffer.from([type])
}

/** 屏幕电源模式：0=off，2=normal。 */
export function screenPowerControlMessage(mode) {
  return Buffer.from([10, mode & 0xff])
}

const CONTROL_KEY_CODES = {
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
  escape: 111,
  recents: 187,
  recent: 187,
  wakeup: 224,
  sleep: 223,
}

const ASCII_TEXT_LIMIT = 300
const CLIPBOARD_LIMIT = 256 * 1024
const scrollFixed = (value) => {
  const clamped = Math.max(-16, Math.min(16, Number(value) || 0))
  return Math.max(-32768, Math.min(32767, Math.round(clamped * 2048)))
}

/** 从 Annex-B 字节流里切出 NAL 单元；不完整的尾包留到下一次 push。 */
class AnnexBSplitter {
  constructor() {
    this.pending = Buffer.alloc(0)
  }

  /** @returns {Buffer[]} 完整的 NAL 单元（不含起始码） */
  push(chunk) {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk])
    const starts = []
    for (let i = 0; i + 3 < this.pending.length; i += 1) {
      if (this.pending[i] === 0 && this.pending[i + 1] === 0 && this.pending[i + 2] === 1) {
        starts.push(i)
        i += 2
        continue
      }
      if (
        this.pending[i] === 0 && this.pending[i + 1] === 0 && this.pending[i + 2] === 0
        && this.pending[i + 3] === 1
      ) {
        starts.push(i)
        i += 3
      }
    }
    if (starts.length === 0) return []
    const units = []
    for (let i = 0; i < starts.length - 1; i += 1) {
      const from = starts[i]
      const to = starts[i + 1]
      const skip = this.pending[from + 2] === 1 ? 3 : 4
      units.push(this.pending.subarray(from + skip, to))
    }
    this.pending = this.pending.subarray(starts[starts.length - 1])
    return units
  }
}

/** 把 NAL 组装成浏览器能吃的 chunk：SPS/PPS 必须跟着 IDR 一起进 key chunk。 */
class NalChunkAssembler {
  constructor() {
    this.spsPps = null
  }

  /** @returns {{type:'key'|'delta', data:Buffer}|null} */
  accept(nal) {
    if (nal.length === 0) return null
    const nalType = nal[0] & 0x1f
    if (nalType === 7 || nalType === 8) {
      this.spsPps = this.spsPps === null ? [nal] : [...this.spsPps, nal]
      return null
    }
    if (nalType === 5) {
      const parts = [...(this.spsPps ?? []), nal].map((unit) => Buffer.concat([START_CODE, unit]))
      return { type: 'key', data: Buffer.concat(parts) }
    }
    if (nalType === 1) return { type: 'delta', data: Buffer.concat([START_CODE, nal]) }
    return null
  }
}

/** 按设备分辨率等比缩到 maxWidth 以内；宽高都取偶数（编码器要求）。 */
async function pickEncodeSize(runAdb, serial, maxWidth) {
  try {
    const text = (await runAdb(['-s', serial, 'shell', 'wm', 'size'])).toString('utf8')
    const match = /(?:Override|Physical) size:\s*(\d+)x(\d+)/.exec(text)
    if (match === null) return null
    const native = { width: Number(match[1]), height: Number(match[2]) }
    if (!Number.isFinite(native.width) || !Number.isFinite(native.height) || native.width <= 0) return null
    const scale = Math.min(1, maxWidth / native.width)
    const width = Math.max(2, Math.floor((native.width * scale) / 2) * 2)
    const height = Math.max(2, Math.floor((native.height * scale) / 2) * 2)
    return `${width}x${height}`
  } catch {
    return null
  }
}

/**
 * 每个设备一条广播源：0 个订阅者时停，第一个订阅者来时拉起。
 */
export function createVideoHub(options) {
  const { adb, runAdb, log, jarPath } = options
  const jarDigest = (() => {
    try {
      return jarPath === undefined ? null : createHash('md5').update(readFileSync(jarPath)).digest('hex')
    } catch {
      return null
    }
  })()

  /** @type {Map<string, {address:string, subscribers: Set<(record: Buffer) => void>, session: null | {stop:() => void}, idleTimer: NodeJS.Timeout | null, size: string | null}>} */
  const sources = new Map()

  // 部分国产 ROM（MIUI/HyperOS 等）默认不给 shell 注入权限，adb/scrcpy 都会静默失败。
  // 用 KEYCODE_UNKNOWN 做无副作用的探针：只有被拒绝时才需要提示用户去开「USB 调试（安全设置）」。
  const permissionCache = new Map()
  const probeInputPermission = (serial) => new Promise((resolve) => {
    execFile(
      adb,
      ['-s', serial, 'shell', 'input', 'keyevent', '0'],
      { timeout: 4_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const text = `${stdout ?? ''}${stderr ?? ''}`
        if (/INJECT_EVENTS|Injecting to another application requires/i.test(text)) {
          resolve({
            blocked: true,
            message: '手机拒绝模拟点击：请到「开发者选项」打开「USB 调试（安全设置）」，再重试。',
          })
        } else {
          resolve({ blocked: false, message: '' })
        }
      },
    )
  })

  const readPermission = async (serial, force = false) => {
    const cached = permissionCache.get(serial)
    // 已放行就长期缓存；被拒绝时只缓存 2 秒，用户改完设置后下一次点击就能恢复。
    const ttl = cached?.blocked === true ? 2_000 : 300_000
    if (!force && cached !== undefined && Date.now() - cached.at < ttl) return cached
    const result = await probeInputPermission(serial)
    const next = { ...result, at: Date.now() }
    permissionCache.set(serial, next)
    return next
  }

  const inputState = async (serial) => {
    try {
      const permission = await readPermission(serial)
      const source = sources.get(serial)
      return {
        available: source?.session?.input != null,
        blocked: permission.blocked,
        message: permission.message,
      }
    } catch {
      return { available: false, blocked: false, message: '' }
    }
  }

  const makeRecord = (type, data) => {
    const header = Buffer.alloc(13)
    header[0] = type === 'key' ? 0x6b : type === 'heartbeat' ? 0x68 : 0x64
    header.writeUInt32BE(data.length, 1)
    header.writeBigUInt64BE(BigInt(Math.round(performance.now() * 1000)), 5)
    return Buffer.concat([header, data])
  }

  const ensureSource = (serial) => {
    let source = sources.get(serial)
    if (source === undefined) {
      source = {
        address: `127.0.0.1:${adb}`,
        subscribers: new Set(),
        session: null,
        idleTimer: null,
        launching: false,
        size: null,
        qualityKey: DEFAULT_QUALITY,
        quality: QUALITY_PRESETS[DEFAULT_QUALITY],
        onEnd: null,
        // 关键帧新鲜度：新订阅者进来时如果没有近期的 IDR，就得重开会话，
        // 否则它只能收到 delta，解码器永远起不来（画面一直黑）。
        lastKeyAt: 0,
        lastKeyRecord: null,
        heartbeatTimer: null,
      }
      sources.set(serial, source)
    }
    return source
  }

  const stop = (serial) => {
    const source = sources.get(serial)
    if (source === undefined) return
    if (source.idleTimer !== null) {
      clearTimeout(source.idleTimer)
      source.idleTimer = null
    }
    if (source.heartbeatTimer !== null) {
      clearInterval(source.heartbeatTimer)
      source.heartbeatTimer = null
    }
    source.session?.stop()
    sources.delete(serial)
  }

  /** 设备上的 jar 会被 server 自己删掉，所以每次启动前对 md5。 */
  const ensureDeviceJar = async (serial) => {
    if (jarPath === undefined) return false
    try {
      const out = (await runAdb(['-s', serial, 'shell', `md5sum ${DEVICE_JAR_PATH} 2>/dev/null || true`])).toString('utf8')
      if (jarDigest !== null && out.includes(jarDigest)) return true
    } catch {
      /* 设备上没这个文件，走 push */
    }
    await runAdb(['-s', serial, 'push', jarPath, DEVICE_JAR_PATH])
    return true
  }

  /** scrcpy server 产线：起 server → 端口转发 → 读 12 字节包头的码流。 */
  const startScrcpy = async (serial, source) => {
    await ensureDeviceJar(serial)
    const child = spawn(
      adb,
      [
        '-s', serial, 'shell',
        `CLASSPATH=${DEVICE_JAR_PATH} app_process / ${SERVER_CLASS} ${SCRCPY_VERSION} `
          + `tunnel_forward=true control=true max_size=${source.quality.maxSize} max_fps=${source.quality.maxFps} bit_rate=${source.quality.bitRate}`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    let exited = false
    child.on('exit', (code, signal) => {
      exited = true
      if (process.env.DSPM_DEBUG !== undefined) log?.(`[video:${serial}] server exited code=${code} signal=${signal}`)
    })
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (text !== '') log?.(`[video:${serial}] ${text.slice(0, 200)}`)
    })

    // 端口转发：adb 分配到哪个端口由它决定，读 stdout 拿回端口号
    const forward = await runAdb(['-s', serial, 'forward', 'tcp:0', 'localabstract:scrcpy'])
    const port = Number(forward.toString('utf8').trim())
    if (!Number.isFinite(port) || port <= 0) throw new Error(`adb forward returned "${forward.toString().trim()}"`)

    // adb forward 会在设备端还没开始监听时先接受连接再立刻关掉，所以"连上"不等于"通道好了"：
    // 必须等到 server 主动吐出探活字节，否则就在 deadline 内反复重连。
    let session = null
    let socket = null
    let firstChunk = null
    const deadline = Date.now() + SERVER_READY_TIMEOUT_MS
    while (socket === null) {
      if (exited) throw new Error('scrcpy server exited before accepting a connection')
      if (Date.now() > deadline) throw new Error('timed out waiting for scrcpy server')
      firstChunk = await new Promise((resolve) => {
        const candidate = net.connect(port, '127.0.0.1')
        const settle = (value) => {
          candidate.off('error', onError)
          candidate.off('close', onClose)
          candidate.off('data', onData)
          resolve(value)
        }
        const onError = () => { candidate.destroy(); settle(null) }
        const onClose = () => settle(null)
        const onData = (chunk) => settle({ candidate, chunk })
        candidate.once('error', onError)
        candidate.once('close', onClose)
        candidate.once('data', onData)
      })
      if (firstChunk !== null) socket = firstChunk.candidate
      else await new Promise((resolve) => setTimeout(resolve, 150))
    }

    // control=true 时 server 会等第二条连接才继续送 header；视频连上后立刻开控制通道。
    let controlSocket
    try {
      controlSocket = await new Promise((resolve, reject) => {
        const candidate = net.connect(port, '127.0.0.1')
        const timer = setTimeout(() => {
          candidate.destroy()
          reject(new Error('timed out opening scrcpy control socket'))
        }, SERVER_READY_TIMEOUT_MS)
        candidate.once('connect', () => {
          clearTimeout(timer)
          candidate.setNoDelay(true)
          resolve(candidate)
        })
        candidate.once('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
      })
    } catch (error) {
      socket.destroy()
      child.kill('SIGKILL')
      void runAdb(['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => {})
      throw error
    }

    // 1 字节探活 + 64 字节设备名 + 4 字节尺寸（两个 u16），之后是 12 字节包头的码流
    let buffered = firstChunk.chunk
    let headerDone = false
    let closed = false
    let config = null
    let videoSize = { width: 0, height: 0 }
    let debugBytes = buffered.length
    const emit = (type, payload) => {
      const record = makeRecord(type, payload)
      if (type === 'key') {
        source.lastKeyAt = Date.now()
        source.lastKeyRecord = record
      }
      for (const send of source.subscribers) send(record)
    }

    const parse = () => {
      if (!headerDone) {
        if (buffered.length < 69) return
        headerDone = true
        videoSize = { width: buffered.readUInt16BE(65), height: buffered.readUInt16BE(67) }
        if (process.env.DSPM_DEBUG !== undefined) {
          const name = buffered.subarray(1, 65).toString('utf8').replace(/\0+$/, '')
          log?.(`[video:${serial}] header ok name=${JSON.stringify(name)} size=${videoSize.width}x${videoSize.height}`)
        }
        buffered = buffered.subarray(69)
      }
      for (;;) {
        if (buffered.length < 12) break
        const flags = buffered.readBigUInt64BE(0)
        const size = buffered.readUInt32BE(8)
        if (size === 0 || buffered.length < 12 + size) break
        const payload = buffered.subarray(12, 12 + size)
        buffered = buffered.subarray(12 + size)
        if (((flags >> 63n) & 1n) === 1n) {
          // config 包：SPS/PPS（可能带 SEI），留给下一个 key 帧
          config = payload
          continue
        }
        const isKey = ((flags >> 62n) & 1n) === 1n
        if (isKey) emit('key', config === null ? payload : Buffer.concat([config, payload]))
        else emit('delta', payload)
      }
    }

    socket.on('data', (chunk) => {
      debugBytes += chunk.length
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
      parse()
    })
    socket.on('error', (error) => log?.(`[video:${serial}] socket ${error.message}`))
    socket.on('close', () => {
      closed = true
      if (process.env.DSPM_DEBUG !== undefined) log?.(`[video:${serial}] socket closed after ${debugBytes}B header=${headerDone}`)
      // 订阅者还在就重拉一条；设备休眠、切网、server 自删 jar 都会走到这里
      if (session !== null && source.session === session) source.onEnd?.()
    })
    controlSocket.on('error', (error) => log?.(`[video:${serial}] control ${error.message}`))
    controlSocket.on('close', () => {
      // 控制通道断了，输入就失效了；交给上层重拉一条完整的会话。
      if (session !== null && source.session === session) source.onEnd?.()
    })
    parse()

    // 头没凑齐就说明 server 没真正开播，交给 launch 重试
    const ready = await new Promise((resolve) => {
      const limit = Date.now() + SERVER_READY_TIMEOUT_MS
      const poll = () => {
        if (headerDone || closed || Date.now() > limit) resolve(headerDone)
        else setTimeout(poll, 40)
      }
      poll()
    })
    if (!ready) {
      controlSocket.destroy()
      socket.destroy()
      child.kill('SIGKILL')
      void runAdb(['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => {})
      throw new Error('scrcpy server produced no video header')
    }
    if (controlSocket.destroyed) {
      socket.destroy()
      child.kill('SIGKILL')
      void runAdb(['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => {})
      throw new Error('scrcpy control socket closed during startup')
    }

    const inputTimers = new Set()
    const later = (fn, delay) => {
      const timer = setTimeout(() => {
        inputTimers.delete(timer)
        fn()
      }, delay)
      inputTimers.add(timer)
    }
    const sendControl = (buffer) => {
      if (!controlSocket.destroyed) controlSocket.write(buffer)
    }
    const point = (nx, ny) => ({
      x: Math.max(0, Math.min(videoSize.width - 1, Math.round(nx * videoSize.width))),
      y: Math.max(0, Math.min(videoSize.height - 1, Math.round(ny * videoSize.height))),
    })
    const touch = (action, nx, ny) => {
      const { x, y } = point(nx, ny)
      sendControl(touchControlMessage(action, x, y, videoSize.width, videoSize.height))
    }
    let clipboardSequence = 1
    let lastScroll = 0
    session = {
      restartNeeded: false,
      input: {
        touch(action, nx, ny) {
          const value = typeof action === 'number' ? action : { down: 0, up: 1, move: 2, cancel: 3 }[action]
          if (value === undefined) return false
          touch(value, nx, ny)
          return true
        },
        tap(nx, ny) {
          touch(0, nx, ny)
          later(() => touch(1, nx, ny), 12)
        },
        longPress(nx, ny, durationMs = 650) {
          touch(0, nx, ny)
          later(() => touch(1, nx, ny), Math.max(350, Math.min(2_000, durationMs)))
        },
        swipe(nx1, ny1, nx2, ny2, durationMs) {
          const duration = Math.max(80, Math.min(1_200, durationMs))
          const steps = Math.max(2, Math.round(duration / 16))
          touch(0, nx1, ny1)
          for (let step = 1; step <= steps; step += 1) {
            const progress = step / steps
            const nx = nx1 + (nx2 - nx1) * progress
            const ny = ny1 + (ny2 - ny1) * progress
            later(() => touch(step === steps ? 1 : 2, nx, ny), Math.round(duration * progress))
          }
        },
        scroll(nx, ny, dx = 0, dy = 0) {
          const now = Date.now()
          if (now - lastScroll < 8) return false
          lastScroll = now
          const { x, y } = point(nx, ny)
          sendControl(scrollControlMessage(x, y, videoSize.width, videoSize.height, scrollFixed(dx), scrollFixed(dy)))
          return true
        },
        text(value) {
          const string = String(value ?? '')
          if (string === '') return false
          const bytes = Buffer.byteLength(string)
          if (/^[\x00-\x7f]*$/.test(string)) {
            for (let offset = 0; offset < string.length; offset += ASCII_TEXT_LIMIT) {
              sendControl(textControlMessage(string.slice(offset, offset + ASCII_TEXT_LIMIT)))
            }
            return true
          }
          if (bytes > CLIPBOARD_LIMIT) return false
          sendControl(clipboardControlMessage(clipboardSequence, string, true))
          clipboardSequence += 1
          return true
        },
        key(nameOrCode) {
          const keycode = typeof nameOrCode === 'number'
            ? nameOrCode
            : CONTROL_KEY_CODES[String(nameOrCode).toLowerCase()]
          if (!Number.isInteger(keycode)) return false
          sendControl(keyControlMessage(0, keycode))
          later(() => sendControl(keyControlMessage(1, keycode)), 12)
          return true
        },
        action(name) {
          switch (name) {
            case 'power':
              sendControl(keyControlMessage(0, CONTROL_KEY_CODES.power))
              later(() => sendControl(keyControlMessage(1, CONTROL_KEY_CODES.power)), 12)
              return true
            case 'rotate':
              sendControl(emptyControlMessage(11))
              return true
            case 'notifications':
              sendControl(emptyControlMessage(5))
              return true
            case 'settings':
              sendControl(emptyControlMessage(6))
              return true
            case 'collapse':
              sendControl(emptyControlMessage(7))
              return true
            case 'screenoff':
              sendControl(screenPowerControlMessage(0))
              return true
            case 'screenon':
              sendControl(screenPowerControlMessage(2))
              return true
            default:
              return false
          }
        },
      },
      stop() {
        for (const timer of inputTimers) clearTimeout(timer)
        inputTimers.clear()
        controlSocket.destroy()
        socket?.destroy()
        child.kill('SIGKILL')
        void runAdb(['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => {})
        void runAdb(['-s', serial, 'shell', `pkill -f ${SERVER_CLASS}`]).catch(() => {})
      },
    }
    void readPermission(serial, true)
    return session
  }

  /** screenrecord 兜底产线：直接吃 Annex-B，自己切 NAL。 */
  const startScreenrecord = async (serial, source) => {
    if (source.size === null) source.size = await pickEncodeSize(runAdb, serial, source.quality.maxSize)
    const args = [
      '-s', serial, 'exec-out', 'screenrecord',
      '--output-format=h264',
      `--bit-rate=${source.quality.bitRate}`,
      `--time-limit=${TIME_LIMIT_SECONDS}`,
    ]
    if (source.size !== null) args.push(`--size=${source.size}`)
    args.push('-')
    const child = spawn(adb, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const splitter = new AnnexBSplitter()
    const assembler = new NalChunkAssembler()
    child.stdout.on('data', (chunk) => {
      for (const nal of splitter.push(chunk)) {
        const assembled = assembler.accept(nal)
        if (assembled === null) continue
        const record = makeRecord(assembled.type, assembled.data)
        if (assembled.type === 'key') {
          source.lastKeyAt = Date.now()
          source.lastKeyRecord = record
        }
        for (const send of source.subscribers) send(record)
      }
    })
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (text !== '' && !/^(Main display|Content|Info)/i.test(text)) log?.(`[video:${serial}] ${text.slice(0, 200)}`)
    })
    const session = {
      exited: false,
      stop: () => child.kill('SIGKILL'),
    }
    // screenrecord 被别的采集进程顶掉时也会退出；没有这条，source.session 永远非空，
    // 订阅者会一直挂在一条死流上，画面就停在最后一帧。
    child.on('exit', () => {
      session.exited = true
      if (source.session === session) source.onEnd?.()
    })
    return session
  }

  const launch = (serial) => {
    const source = sources.get(serial)
    if (source === undefined || source.session !== null || source.launching) return
    source.launching = true
    void (async () => {
      let session = null
      for (let attempt = 0; attempt < 2 && session === null; attempt += 1) {
        try {
          session = await startScrcpy(serial, source)
        } catch (error) {
          log?.(`[video:${serial}] scrcpy attempt ${attempt + 1} failed: ${error.message}`)
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
      }
      if (session === null) {
        log?.(`[video:${serial}] scrcpy unavailable; falling back to screenrecord`)
        try {
          session = await startScreenrecord(serial, source)
        } catch (fallbackError) {
          log?.(`[video:${serial}] screenrecord failed too: ${fallbackError.message}`)
        }
      }
      source.launching = false
      if (session === null) return
      if (sources.get(serial) !== source || source.subscribers.size === 0) {
        session.stop()
        return
      }
      // socket 断了（设备休眠、切网、server 自删 jar）就重拉，别把死流留给面板
      session.onEnd = () => {
        source.session = null
        if (source.subscribers.size === 0) return
        setTimeout(() => launch(serial), 700)
      }
      source.session = session
      if (session.exited) source.onEnd?.()
    })()
  }

  /** 订阅一条视频流；返回取消订阅函数。 */
  const subscribe = (serial, send) => {
    const source = ensureSource(serial)
    if (source.idleTimer !== null) {
      clearTimeout(source.idleTimer)
      source.idleTimer = null
    }
    source.subscribers.add(send)
    if (source.heartbeatTimer === null) {
      source.heartbeatTimer = setInterval(() => {
        if (source.subscribers.size === 0) return
        const record = makeRecord('heartbeat', Buffer.alloc(0))
        for (const subscriber of source.subscribers) subscriber(record)
      }, HEARTBEAT_MS)
      source.heartbeatTimer.unref?.()
    }
    const keyAgeMs = source.lastKeyAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - source.lastKeyAt
    if (source.session !== null && keyAgeMs > KEY_FRESH_MS) {
      // 老会话跑到一半才有人连进来：IDR 早过去了，只有 delta，直接重开一条干净流
      const stale = source.session
      source.session = null
      log?.(`[video:${serial}] restart for fresh key frame (key age ${Math.round(keyAgeMs)}ms)`)
      stale.stop?.()
      launch(serial)
    } else if (source.session !== null && source.lastKeyRecord !== null) {
      // 刚出过关键帧：先补给它，画面立刻就有，不用等下一次 IDR
      send(source.lastKeyRecord)
    } else {
      launch(serial)
    }
    return () => {
      source.subscribers.delete(send)
      if (source.subscribers.size > 0) return
      if (source.heartbeatTimer !== null) {
        clearInterval(source.heartbeatTimer)
        source.heartbeatTimer = null
      }
      source.idleTimer = setTimeout(() => stop(serial), IDLE_STOP_MS)
    }
  }

  const close = () => {
    for (const serial of [...sources.keys()]) stop(serial)
  }

  const quality = (serial) => {
    const source = ensureSource(serial)
    return { key: source.qualityKey, ...source.quality }
  }

  const setQuality = (serial, key) => {
    const preset = QUALITY_PRESETS[key]
    if (preset === undefined) {
      const error = new Error(`未知画质 "${key}"，可选：${Object.keys(QUALITY_PRESETS).join(', ')}`)
      error.code = 'UNKNOWN_QUALITY'
      throw error
    }
    const source = ensureSource(serial)
    source.qualityKey = key
    source.quality = preset
    source.size = null
    if (source.session !== null) {
      // 编码尺寸/码率在 scrcpy server 启动时固定，改画质只能换一条流。
      const previous = source.session
      source.session = null
      previous.stop?.()
      if (source.subscribers.size > 0) setTimeout(() => launch(serial), 120)
    }
    return { key, ...preset }
  }

  const reset = (serial) => {
    const source = ensureSource(serial)
    if (source.session !== null) {
      const previous = source.session
      source.session = null
      previous.stop?.()
    }
    if (source.subscribers.size > 0) setTimeout(() => launch(serial), 120)
    return true
  }

  const stats = () => [...sources.entries()].map(([serial, source]) => ({
    serial,
    subscribers: source.subscribers.size,
    running: source.session !== null,
    quality: source.qualityKey,
  }))

  const input = (serial) => {
    const source = sources.get(serial)
    return source?.session?.input ?? null
  }

  return { subscribe, close, stats, input, inputState, quality, setQuality, reset }
}

export const VIDEO_STREAM_MAGIC = 'DSPM1\n'
