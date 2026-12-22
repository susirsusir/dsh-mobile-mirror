/**
 * 面板与宿主之间的私有通道：一个只监听 127.0.0.1 的小 HTTP 服务。
 *
 * 为什么不用别的：面板是浏览器里的 React 组件，取一帧画面最省事的路径就是
 * `<img src="http://127.0.0.1:PORT/frame.png">`——不需要把视频帧塞进 RPC，
 * 也不需要 WebCodecs。骨架阶段先按「按需截图 + 短 TTL 缓存」工作，接上
 * scrcpy 后同一个 /frame.png 换成 H.264 关键帧即可。
 */

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import {
  capturePng,
  currentWindow,
  dumpUiTree,
  listDevices,
  sendKey,
  swipe,
  tap,
  typeText,
  runAdb,
  AdbError,
  connectAdb,
  deviceWifiAddress,
  disconnectAdb,
  enableTcpip,
  pairAdb,
} from './adb.js'
import { createVideoHub, VIDEO_STREAM_MAGIC } from './video.js'
import { createStreamGate } from './stream-gate.js'

/** 同一设备的并发取帧合并成一次 adb 调用。 */
function createFrameCache(adb, frameIntervalMs) {
  const cache = new Map()

  return function frame(serial) {
    const now = Date.now()
    const hit = cache.get(serial)
    if (hit !== undefined && now - hit.at < frameIntervalMs) return Promise.resolve(hit)
    if (hit?.pending !== undefined) return hit.pending
    const pending = capturePng(adb, serial).then(
      (captured) => {
        const entry = { ...captured, at: Date.now(), pending: undefined }
        cache.set(serial, entry)
        return entry
      },
      (error) => {
        cache.delete(serial)
        throw error
      },
    )
    cache.set(serial, { ...(hit ?? {}), pending })
    return pending
  }
}

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 64 * 1024) throw new AdbError('请求体过大', 'PAYLOAD_TOO_LARGE')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new AdbError('请求体不是合法 JSON', 'BAD_REQUEST')
  }
}

/**
 * @param {{
 *   adb: string,
 *   port: number,
 *   frameIntervalMs: number,
 *   defaultSerial: string,
 *   openWindow?: (serial: string, url: string) => Promise<object>,
 *   windowManager?: {
 *     setPinned: (serial: string, pinned: boolean) => object,
 *     snapRight: (serial: string) => object,
 *   },
 *   ios?: object,
 * }} options
 */
export function startPanelServer(options) {
  const { adb, frameIntervalMs, defaultSerial, control } = options
  const probeClientServices = typeof options.probeClientServices === 'function' ? options.probeClientServices : () => null
  const clientGraph = typeof options.clientGraph === 'function' ? options.clientGraph : async () => ({ available: false })
  const openWindow = typeof options.openWindow === 'function' ? options.openWindow : null
  const windowManager = options.windowManager ?? null
  const ios = options.ios ?? null
  /** listen 之后才知道真实端口（port 传 0 时由系统分配），/window/open 要用它拼 URL。 */
  let actualPort = options.port

  /** 宿主额外放行的来源（DSH Web GUI 的 origin），端口可能是动态的。 */
  const externalOrigins = typeof options.externalOrigins === 'function' ? options.externalOrigins : () => []

  /**
   * 只放行本机页面和 DSH 的 dsh-app:// 页面。
   *
   * 之前这里发 `access-control-allow-origin: *`，任何网页都能向
   * 127.0.0.1:7799 POST /tap 控制手机；同源白名单把这条路关掉。
   * 浏览器发来的 Origin 必须命中；curl / 原生请求没有 Origin，放行。
   */
  const allowedOrigins = () => {
    const origins = new Set(['dsh-app://app', 'dsh-app://app/'])
    if (actualPort > 0) {
      origins.add(`http://127.0.0.1:${actualPort}`)
      origins.add(`http://localhost:${actualPort}`)
    }
    // DSH Web GUI 的 origin 由宿主通过 externalOrigins 提供（端口每次可能不同）。
    let external = []
    try {
      external = externalOrigins() ?? []
    } catch {
      external = []
    }
    for (const origin of external) {
      if (typeof origin === 'string' && origin !== '') origins.add(origin)
    }
    return origins
  }

  const originAllowed = (origin) => origin === undefined || allowedOrigins().has(origin)

  /**
   * 外部网页把 /frame.png 当 <img> 或 /stream 当 fetch 时，浏览器会带 cross-site。
   *
   * DSH 桌面 App 的页面来源是 dsh-app://app，向 127.0.0.1 发请求时 scheme 不同，
   * 浏览器同样会标成 cross-site。这类 fetch（mode=cors）的 Origin 已经过上面的
   * originAllowed 校验，不能按外部网页拦掉，否则 App 内浮窗永远拉不到画面。
   * 真正要拦的是 <img>/<script> 这类不带 Origin、只靠 no-cors 的跨站加载。
   */
  const isCrossSite = (request) => {
    if (request.headers['sec-fetch-site'] !== 'cross-site') return false
    if (request.headers['sec-fetch-mode'] === 'cors') {
      const origin = request.headers.origin
      return origin !== undefined && !originAllowed(origin)
    }
    return true
  }
  const frame = createFrameCache(adb, frameIntervalMs)
  const video = createVideoHub({
    adb,
    runAdb: (args) => runAdb(adb, args),
    log: options.log,
    jarPath: options.scrcpyJar,
  })
  /** 单条订阅最多允许多少字节堆在 socket 里；超过就丢 delta，避免慢客户端拖爆内存。 */
  const MAX_BACKLOG_BYTES = 4 * 1024 * 1024

  const serialOf = (value) => {
    const serial = typeof value === 'string' && value !== '' ? value : defaultSerial
    if (serial === '') throw new AdbError('未指定设备，且没有默认设备', 'NO_DEVICE')
    return serial
  }

  /** 画面里的归一化坐标回退到 adb 时要换成设备像素；wm size 的结果缓存 5 分钟。 */
  const screenSizes = new Map()
  const SCREEN_SIZE_TTL_MS = 5 * 60 * 1000
  const deviceSize = async (serial) => {
    const hit = screenSizes.get(serial)
    if (hit !== undefined && Date.now() - hit.at < SCREEN_SIZE_TTL_MS) return hit.size
    const output = (await runAdb(adb, ['-s', serial, 'shell', 'wm', 'size'])).toString('utf8')
    const matches = [...output.matchAll(/(\d+)x(\d+)/g)]
    if (matches.length === 0) throw new AdbError(`无法读取屏幕尺寸：${output.trim()}`, 'SCREEN_SIZE_UNKNOWN')
    // wm size 可能同时给 Physical 和 Override，后者才是当前实际尺寸。
    const last = matches[matches.length - 1]
    const size = { width: Number(last[1]), height: Number(last[2]) }
    screenSizes.set(serial, { at: Date.now(), size })
    return size
  }

  /** 画面坐标（0..1）优先走 scrcpy 控制通道，延迟从 adb 的 ~600ms 降到个位数毫秒。 */
  const normalizedOf = (body, axis) => {
    const value = Number(body['n' + axis] ?? body[axis])
    if (!Number.isFinite(value)) throw new AdbError(`坐标 ${axis} 不合法`, 'BAD_COORDINATE')
    return Math.max(0, Math.min(1, value))
  }

  /** 设备不让 shell 注入时，返回 412 + 明确原因，让页面提示去开「USB 调试（安全设置）」。 */
  const inputBlocked = async (serial) => {
    const state = await video.inputState(serial)
    return state.blocked === true ? state : null
  }

  /** 客户端半启动时打点：排查「插件加载了吗 / slot 注册上了吗」用。 */
  const clientLog = []

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined
    if (!originAllowed(origin)) {
      json(response, 403, { ok: false, error: 'ORIGIN_FORBIDDEN', message: '该页面不允许访问本机桥接。' })
      return
    }
    if (origin !== undefined) {
      response.setHeader('access-control-allow-origin', origin)
      response.setHeader('vary', 'Origin')
    }
    response.setHeader('access-control-allow-headers', 'content-type')
    response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')

    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return
    }

    // 屏幕内容和视频流不能被外部网页用 <img>/fetch 直接引用；
    // 同源页面和原生 WebView 不受影响。
    if ((url.pathname === '/stream' || url.pathname === '/frame.png' || url.pathname === '/ios/stream') && isCrossSite(request)) {
      json(response, 403, { ok: false, error: 'ORIGIN_FORBIDDEN', message: '不允许跨站读取手机画面。' })
      return
    }
    void (async () => {
      try {
        if (request.method === 'GET' && url.pathname === '/health') {
          const devices = await listDevices(adb)
          json(response, 200, { ok: true, adb, defaultSerial, devices })
          return
        }
        if (request.method === 'GET' && url.pathname === '/client-log') {
          json(response, 200, { entries: clientLog.slice(-20) })
          return
        }
        if (request.method === 'POST' && url.pathname === '/client-log') {
          const body = await readJson(request)
          clientLog.push({ at: new Date().toISOString(), ...body })
          if (clientLog.length > 200) clientLog.splice(0, clientLog.length - 200)
          json(response, 200, { ok: true })
          return
        }
        if (request.method === 'GET' && url.pathname === '/client-graph') {
          const graph = typeof clientGraph === 'function' ? await clientGraph() : { available: false }
          json(response, 200, { ...graph, probe: probeClientServices?.() ?? null })
          return
        }
        // 独立窗口页：原生窗口和浏览器都加载这一页，不依赖 DSH 的 React 壳。与 client 端共用 /stream。
        if (request.method === 'GET' && (url.pathname === '/mirror' || url.pathname === '/mirror/')) {
          const html = await readFile(new URL('./mirror.html', import.meta.url))
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': html.length,
            'x-frame-options': 'DENY',
          })
          response.end(html)
          return
        }
        if (request.method === 'GET' && url.pathname === '/mirror-worker.js') {
          const script = await readFile(new URL('./mirror-worker.js', import.meta.url))
          response.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': script.length,
            'x-content-type-options': 'nosniff',
          })
          response.end(script)
          return
        }
        if (request.method === 'GET' && (url.pathname === '/ios' || url.pathname === '/ios/')) {
          const html = await readFile(new URL('./ios.html', import.meta.url))
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': html.length,
            'x-frame-options': 'DENY',
          })
          response.end(html)
          return
        }
        if (request.method === 'GET' && url.pathname === '/ios/devices') {
          if (ios === null) {
            json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
            return
          }
          const found = await ios.devices()
          json(response, 200, {
            ok: true,
            bridge: ios.bridgeInfo(),
            devices: found.devices.map((item) => ({ ...item, platform: 'ios', model: item.model || 'iPhone', state: 'device' })),
            error: found.ok ? '' : found.error,
            hint: found.ok ? '' : (found.hint ?? ''),
          })
          return
        }
        if (request.method === 'GET' && url.pathname === '/ios/status') {
          if (ios === null) {
            json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
            return
          }
          json(response, 200, { ok: true, ...ios.status(String(url.searchParams.get('serial') ?? '')) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/ios/codec') {
          if (ios === null) {
            json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
            return
          }
          json(response, 200, { ok: true, ...ios.codec(String(url.searchParams.get('serial') ?? '')) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/ios/stream') {
          if (ios === null) {
            json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
            return
          }
          const serial = String(url.searchParams.get('serial') ?? '')
          const controller = new AbortController()
          const upstream = await ios.stream(serial, controller.signal)
          response.writeHead(200, {
            'content-type': 'application/octet-stream',
            'cache-control': 'no-store',
            'x-device-serial': serial,
            'x-accel-buffering': 'no',
            connection: 'keep-alive',
          })
          response.on('close', () => controller.abort())
          Readable.fromWeb(upstream.body).on('error', () => { try { response.destroy() } catch {} }).pipe(response)
          return
        }
        if (request.method === 'GET' && url.pathname === '/devices') {
          json(response, 200, { devices: await listDevices(adb) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/stream') {
          const serial = serialOf(url.searchParams.get('serial') ?? '')
          response.writeHead(200, {
            'content-type': 'application/octet-stream',
            'cache-control': 'no-store',
            'x-device-serial': serial,
            connection: 'keep-alive',
          })
          response.write(VIDEO_STREAM_MAGIC)
          // 每个订阅单独做关键帧门控：慢客户端只丢 delta，不丢 IDR/SPS/PPS。
          // 丢掉 delta 后解码器会失去参考帧，等下一个关键帧再恢复；如果一直等不到，
          // 就重启一次会话逼出 IDR（scrcpy 1.25 的协议没有 RESET_VIDEO）。
          const accept = createStreamGate({
            maxBacklogBytes: MAX_BACKLOG_BYTES,
            backlog: () => response.writableLength,
            write: (record) => response.write(record),
            requestKeyFrame: () => video.reset(serial),
          })
          const unsubscribe = video.subscribe(serial, (record) => {
            if (response.writableEnded || response.destroyed) return
            accept(record)
          })
          const done = () => {
            unsubscribe()
          }
          // 不要监听 request 的 close：GET 请求读完 header 就会触发，会把还在推流的
          // 响应误判成“客户端已断开”，订阅被取消、源被停掉，客户端却一直等 body。
          response.on('close', done)
          return
        }
        if (request.method === 'GET' && url.pathname === '/video/stats') {
          json(response, 200, { sources: video.stats() })
          return
        }
        if (request.method === 'GET' && url.pathname === '/quality') {
          const serial = serialOf(url.searchParams.get('serial') ?? '')
          json(response, 200, { serial, ...video.quality(serial) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/wireless/status') {
          const serial = serialOf(url.searchParams.get('serial') ?? '')
          const address = await deviceWifiAddress(adb, serial)
          const devices = await listDevices(adb)
          json(response, 200, {
            serial,
            wifiAddress: address,
            suggestedAddress: address === '' ? '' : `${address}:5555`,
            devices,
          })
          return
        }
        if (request.method === 'GET' && url.pathname === '/frame.png') {
          const serial = serialOf(url.searchParams.get('serial') ?? '')
          const captured = await frame(serial)
          response.writeHead(200, {
            'content-type': 'image/png',
            'cache-control': 'no-store',
            'x-frame-width': String(captured.width),
            'x-frame-height': String(captured.height),
            'x-device-serial': serial,
            'content-length': captured.buffer.length,
          })
          response.end(captured.buffer)
          return
        }
        if (request.method === 'GET' && url.pathname === '/uitree') {
          const serial = serialOf(url.searchParams.get('serial') ?? '')
          const interactiveOnly = url.searchParams.get('interactive') === '1'
          json(response, 200, await dumpUiTree(adb, serial, { interactiveOnly }))
          return
        }
        if (request.method === 'GET' && url.pathname === '/current-window') {
          const serial = serialOf(url.searchParams.get('serial') ?? '')
          json(response, 200, { focus: await currentWindow(adb, serial) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/control') {
          const serial = serialOf(url.searchParams.get('serial') ?? '')
          json(response, 200, { serial, ...(control?.status(serial) ?? { owner: 'human' }) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/input/status') {
          const serial = serialOf(url.searchParams.get('serial') ?? '')
          json(response, 200, { serial, ...(await video.inputState(serial)) })
          return
        }
        if (request.method === 'POST') {
          const body = await readJson(request)
          const serial = serialOf(body.serial ?? '')
          if (url.pathname === '/quality') {
            json(response, 200, { serial, ...video.setQuality(serial, String(body.quality ?? '')) })
            return
          }
          if (url.pathname === '/video/reset') {
            video.reset(serial)
            json(response, 200, { ok: true, serial })
            return
          }
          if (url.pathname === '/wireless/enable') {
            const ip = await deviceWifiAddress(adb, serial)
            if (ip === '') {
              json(response, 409, { ok: false, error: 'NO_WIFI', message: '手机没有连接到 Wi-Fi，先连同一个局域网再试。' })
              return
            }
            const port = Number(body.port ?? 5555)
            const output = await enableTcpip(adb, serial, port)
            await new Promise((resolve) => setTimeout(resolve, 900))
            const address = `${ip}:${port}`
            const connected = await connectAdb(adb, address)
            json(response, 200, { ok: true, serial, address, tcpip: output, connect: connected, devices: await listDevices(adb) })
            return
          }
          if (url.pathname === '/wireless/pair') {
            const address = String(body.address ?? '').trim()
            const code = String(body.code ?? '').trim()
            if (address === '' || code === '') {
              json(response, 400, { ok: false, error: 'BAD_PAIR_INPUT', message: '配对需要手机显示的 IP:端口 和 6 位配对码。' })
              return
            }
            const output = await pairAdb(adb, address, code)
            json(response, 200, { ok: true, address, pair: output })
            return
          }
          if (url.pathname === '/wireless/connect') {
            const address = String(body.address ?? '').trim()
            if (address === '') {
              json(response, 400, { ok: false, error: 'BAD_ADDRESS', message: '缺少无线调试地址（IP:端口）。' })
              return
            }
            json(response, 200, { ok: true, address, connect: await connectAdb(adb, address), devices: await listDevices(adb) })
            return
          }
          if (url.pathname === '/wireless/disconnect') {
            const address = String(body.address ?? serial).trim()
            json(response, 200, { ok: true, address, output: await disconnectAdb(adb, address) })
            return
          }
          if (url.pathname === '/ios/open') {
            if (ios === null) {
              json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
              return
            }
            json(response, 200, await ios.open(serial, { wireless: body.wireless === true, host: body.host, explicitHost: body.explicitHost === true }))
            return
          }
          if (url.pathname === '/ios/close') {
            if (ios === null) {
              json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
              return
            }
            json(response, 200, await ios.close(serial))
            return
          }
          if (url.pathname === '/ios/touch') {
            if (ios === null) {
              json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
              return
            }
            await ios.touch(serial, body)
            json(response, 200, { ok: true, serial })
            return
          }
          if (url.pathname === '/ios/key') {
            if (ios === null) {
              json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
              return
            }
            await ios.key(serial, body)
            json(response, 200, { ok: true, serial })
            return
          }
          if (url.pathname === '/ios/button') {
            if (ios === null) {
              json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
              return
            }
            await ios.button(serial, body)
            json(response, 200, { ok: true, serial })
            return
          }
          if (url.pathname === '/ios/rotate') {
            if (ios === null) {
              json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
              return
            }
            await ios.rotate(serial, body)
            json(response, 200, { ok: true, serial })
            return
          }
          if (url.pathname === '/ios/pli') {
            if (ios === null) {
              json(response, 503, { ok: false, error: 'IOS_UNAVAILABLE', message: '该宿主没有配置 iOS 投屏。' })
              return
            }
            await ios.pli(serial)
            json(response, 200, { ok: true, serial })
            return
          }
          if (url.pathname === '/window/open') {
            if (openWindow === null) {
              json(response, 501, { ok: false, error: 'WINDOW_UNSUPPORTED', message: '该宿主没有配置独立窗口。' })
              return
            }
            const platform = body.platform === 'ios' ? 'ios' : 'android'
            const target = platform === 'ios'
              ? `http://127.0.0.1:${actualPort}/ios?serial=${encodeURIComponent(serial)}&embed=1`
              : `http://127.0.0.1:${actualPort}/mirror?serial=${encodeURIComponent(serial)}&embed=1`
            json(response, 200, await openWindow(serial, target))
            return
          }
          if (url.pathname === '/window/pin') {
            if (windowManager === null) {
              json(response, 501, { ok: false, error: 'WINDOW_UNSUPPORTED', message: '该宿主没有配置独立窗口。' })
              return
            }
            const pinned = body.pinned === true || body.pinned === 1 || body.pinned === '1'
            json(response, 200, windowManager.setPinned(serial, pinned))
            return
          }
          if (url.pathname === '/window/snap-right') {
            if (windowManager === null) {
              json(response, 501, { ok: false, error: 'WINDOW_UNSUPPORTED', message: '该宿主没有配置独立窗口。' })
              return
            }
            json(response, 200, windowManager.snapRight(serial))
            return
          }
          if (url.pathname === '/control') {
            if (control === undefined) {
              json(response, 503, { error: 'CONTROL_UNAVAILABLE', message: '该实例没有启用输入归属锁。' })
              return
            }
            const action = String(body.action ?? '')
            if (action === 'arm') {
              json(response, 200, {
                serial,
                ...control.arm(serial, {
                  ttlMs: Number(body.ttlMs ?? 120_000),
                  note: typeof body.note === 'string' ? body.note : null,
                  armedBy: body.actor === 'human' ? 'human' : 'agent',
                }),
              })
              return
            }
            if (action === 'lock' || action === 'unlock') {
              json(response, 200, { serial, ...control.setLocked(serial, action === 'lock') })
              return
            }
            if (action === 'disarm' || action === 'takeover') {
              json(response, 200, { serial, ...control.disarm(serial, { reason: body.actor === 'human' ? 'human_takeover' : 'panel' }) })
              return
            }
            json(response, 400, { error: 'BAD_ACTION', message: 'action 只能是 arm / disarm / takeover。' })
            return
          }
          // 面板上的点击一律算真人输入：agent 持有租约时拒绝，避免两方抢同一块屏
          const guard = () => {
            if (control === undefined) return
            control.assertHuman(serial)
          }
          if (url.pathname === '/touch') {
            guard()
            const action = String(body.action ?? '')
            if (!['down', 'up', 'move', 'cancel'].includes(action)) {
              json(response, 400, { ok: false, error: 'BAD_ACTION', message: 'action 只能是 down / up / move / cancel。' })
              return
            }
            const nx = normalizedOf(body, 'x')
            const ny = normalizedOf(body, 'y')
            const blocked = await inputBlocked(serial)
            if (blocked !== null) {
              json(response, 412, { ok: false, error: 'INPUT_FORBIDDEN', message: blocked.message })
              return
            }
            const input = video.input(serial)
            if (input === null) {
              json(response, 501, { ok: false, error: 'INPUT_UNSUPPORTED', message: '当前是截图兜底流，手势需要 scrcpy 控制通道。' })
              return
            }
            if (!input.touch(action, nx, ny)) {
              json(response, 400, { ok: false, error: 'BAD_ACTION', message: '触摸事件不合法。' })
              return
            }
            json(response, 200, { ok: true, via: 'scrcpy' })
            return
          }
          if (url.pathname === '/scroll') {
            guard()
            const nx = normalizedOf(body, 'x')
            const ny = normalizedOf(body, 'y')
            const blocked = await inputBlocked(serial)
            if (blocked !== null) {
              json(response, 412, { ok: false, error: 'INPUT_FORBIDDEN', message: blocked.message })
              return
            }
            const input = video.input(serial)
            if (input === null) {
              json(response, 501, { ok: false, error: 'INPUT_UNSUPPORTED', message: '当前是截图兜底流，滚轮需要 scrcpy 控制通道。' })
              return
            }
            input.scroll(nx, ny, Number(body.dx ?? 0), Number(body.dy ?? 0))
            json(response, 200, { ok: true, via: 'scrcpy' })
            return
          }
          if (url.pathname === '/text') {
            guard()
            const blocked = await inputBlocked(serial)
            if (blocked !== null) {
              json(response, 412, { ok: false, error: 'INPUT_FORBIDDEN', message: blocked.message })
              return
            }
            const input = video.input(serial)
            if (input !== null) {
              if (!input.text(String(body.text ?? ''))) {
                json(response, 400, { ok: false, error: 'TEXT_TOO_LARGE', message: '文本过长。' })
                return
              }
              json(response, 200, { ok: true, via: 'scrcpy' })
              return
            }
            await typeText(adb, serial, String(body.text ?? ''))
            json(response, 200, { ok: true, via: 'adb' })
            return
          }
          if (url.pathname === '/action') {
            guard()
            const action = String(body.action ?? '')
            const blocked = await inputBlocked(serial)
            if (blocked !== null) {
              json(response, 412, { ok: false, error: 'INPUT_FORBIDDEN', message: blocked.message })
              return
            }
            const input = video.input(serial)
            if (input === null || !input.action(action)) {
              json(response, 501, { ok: false, error: 'INPUT_UNSUPPORTED', message: `当前输入通道不支持 ${action || '该'} 操作。` })
              return
            }
            json(response, 200, { ok: true, via: 'scrcpy' })
            return
          }
          if (url.pathname === '/tap') {
            guard()
            if (body.space === 'video') {
              const nx = normalizedOf(body, 'x')
              const ny = normalizedOf(body, 'y')
              const blocked = await inputBlocked(serial)
              if (blocked !== null) {
                json(response, 412, { ok: false, error: 'INPUT_FORBIDDEN', message: blocked.message })
                return
              }
              const input = video.input(serial)
              if (input !== null) {
                input.tap(nx, ny)
                json(response, 200, { ok: true, via: 'scrcpy' })
                return
              }
              const size = await deviceSize(serial)
              await tap(adb, serial, Math.round(nx * size.width), Math.round(ny * size.height))
              json(response, 200, { ok: true, via: 'adb' })
              return
            }
            await tap(adb, serial, Number(body.x), Number(body.y))
            json(response, 200, { ok: true })
            return
          }
          if (url.pathname === '/swipe') {
            guard()
            const rawDuration = Number(body.durationMs ?? 300)
            const durationMs = Number.isFinite(rawDuration) ? rawDuration : 300
            if (body.space === 'video') {
              const start = { nx: normalizedOf(body, 'x1'), ny: normalizedOf(body, 'y1') }
              const end = { nx: normalizedOf(body, 'x2'), ny: normalizedOf(body, 'y2') }
              const blocked = await inputBlocked(serial)
              if (blocked !== null) {
                json(response, 412, { ok: false, error: 'INPUT_FORBIDDEN', message: blocked.message })
                return
              }
              const input = video.input(serial)
              if (input !== null) {
                input.swipe(start.nx, start.ny, end.nx, end.ny, durationMs)
                json(response, 200, { ok: true, via: 'scrcpy' })
                return
              }
              const size = await deviceSize(serial)
              await swipe(
                adb,
                serial,
                { x: Math.round(start.nx * size.width), y: Math.round(start.ny * size.height) },
                { x: Math.round(end.nx * size.width), y: Math.round(end.ny * size.height) },
                durationMs,
              )
              json(response, 200, { ok: true, via: 'adb' })
              return
            }
            await swipe(
              adb,
              serial,
              { x: Number(body.x1), y: Number(body.y1) },
              { x: Number(body.x2), y: Number(body.y2) },
              durationMs,
            )
            json(response, 200, { ok: true })
            return
          }
          if (url.pathname === '/key') {
            guard()
            const key = String(body.key ?? '')
            if (body.space === 'video') {
              const blocked = await inputBlocked(serial)
              if (blocked !== null) {
                json(response, 412, { ok: false, error: 'INPUT_FORBIDDEN', message: blocked.message })
                return
              }
              const input = video.input(serial)
              if (input !== null && input.key(key)) {
                json(response, 200, { ok: true, via: 'scrcpy' })
                return
              }
            }
            await sendKey(adb, serial, key)
            json(response, 200, { ok: true })
            return
          }
          if (url.pathname === '/type') {
            guard()
            await typeText(adb, serial, String(body.text ?? ''))
            json(response, 200, { ok: true })
            return
          }
        }
        json(response, 404, { error: 'not_found', message: `未知路径 ${request.method} ${url.pathname}` })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const code = typeof error?.code === 'string' ? error.code : 'INTERNAL'
        const status = code === 'CONTROL_AGENT_OWNED' || code === 'WINDOW_FALLBACK_LIMITED' || code.startsWith('WIRELESS_')
          ? 409
          : code === 'NO_DEVICE' || code === 'UNKNOWN_QUALITY' || code === 'BAD_ACTION' || code === 'TEXT_TOO_LARGE'
            ? 400
            : code === 'WINDOW_UNSUPPORTED' || code === 'WINDOW_EDGE_MISSING' || code === 'INPUT_UNSUPPORTED' || code === 'IOS_BRIDGE_MISSING'
              ? 501
              : code === 'ADB_FAILED' || code === 'ADB_NOT_FOUND' || code === 'SCREEN_SIZE_UNKNOWN' || code === 'IOS_UNAVAILABLE'
                ? 503
                : code === 'WINDOW_TIMEOUT' || code === 'IOS_START_TIMEOUT'
                  ? 504
                  : code === 'WINDOW_NOT_OPEN' || code === 'IOS_NOT_OPEN'
                    ? 404
                    : code === 'IOS_START_FAILED' || code === 'IOS_INPUT_FAILED' || code === 'IOS_STREAM_FAILED'
                      ? 502
                      : 500
        json(response, status, { error: code, message, details: error?.details })
      }
    })()
  })

  return new Promise((resolve, reject) => {
    // /stream 是长连接，server.close() 等它自己断开会一直挂着；关服时主动踢掉。
    const sockets = new Set()
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : options.port
      actualPort = port
      resolve({
        server,
        port,
        video,
        close: () => new Promise((done) => {
          video.close()
          for (const socket of sockets) socket.destroy()
          server.close(() => done())
        }),
      })
    })
  })
}
