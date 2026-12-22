/**
 * dsh-mobile-mirror —— 把一台 Android 手机接进 DSH。
 *
 * Host 侧负责两件事：
 *   1. 起一个只监听 127.0.0.1 的取帧/控制服务，供面板显示实时画面（人看）。
 *   2. 注册一组工具，让 agent 能看 UI 树、截图、点击、输入（agent 用）。
 *
 * 工具注册刻意使用原生 JSON Schema（不 import `@deepseek-ai/dsh-tools`），
 * 这样插件在任意 profile 下都能加载，参数校验由本文件自己做。
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  AdbError,
  capturePng,
  findNodes,
  currentWindow,
  dumpUiTree,
  ensureAdb,
  listDevices,
  resolveAdb,
  sendKey,
  swipe,
  tap,
  typeText,
  waitForNode,
  waitForStable,
} from './lib/adb.js'
import { ControlLockedError, createControlStore } from './lib/control.js'
import { startPanelServer } from './lib/server.js'
import { createWindowManager } from './lib/window.js'
import { createIosManager } from './lib/ios.js'

export const name = 'phone-mirror'
export const inject = ['tools']

const DEFAULT_PORT = 7799
const TREE_NODE_LIMIT = 200
/** DSH Web GUI 的 CSP 是 `connect-src 'self'`，浏览器只能走这条同源前缀路由。 */
const BRIDGE_PREFIX = '/phone-mirror'

/**
 * 把 DSH Web GUI 的同源请求转给本机 bridge。
 *
 * `/stream` 是长连接，必须边收边转；GET 的 `request` 事件在读完 header 后就会
 * 触发 close，所以只能用 response 的 close 判断客户端是否真的断开。
 */
function proxyBridge(request, response, state) {
  const port = Number(state.activePort ?? 0)
  if (!Number.isFinite(port) || port <= 0) {
    response.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(JSON.stringify({ ok: false, error: 'BRIDGE_DOWN', message: '镜像桥接还没起来。' }))
    return
  }
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname.slice(BRIDGE_PREFIX.length) || '/'
  const headers = { ...request.headers, host: `127.0.0.1:${port}` }
  for (const name of ['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade']) delete headers[name]

  const upstream = httpRequest(
    { host: '127.0.0.1', port, method: request.method, path: `${path}${url.search}`, headers },
    (incoming) => {
      const outHeaders = { ...incoming.headers }
      // 同源请求不需要 CORS 头，去掉免得和 Web GUI 自己的策略打架。
      for (const name of ['access-control-allow-origin', 'access-control-allow-headers', 'access-control-allow-methods', 'connection', 'keep-alive']) {
        delete outHeaders[name]
      }
      response.writeHead(incoming.statusCode ?? 502, outHeaders)
      incoming.pipe(response)
    },
  )
  upstream.on('error', (error) => {
    if (response.headersSent) {
      try { response.destroy() } catch { /* 已经断了 */ }
      return
    }
    response.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(JSON.stringify({ ok: false, error: 'BRIDGE_ERROR', message: String(error?.message ?? error) }))
  })
  response.on('close', () => { try { upstream.destroy() } catch { /* 已经断了 */ } })
  request.pipe(upstream)
}

const ANY_OBJECT = { type: 'object', additionalProperties: true }

/** 统一的输出渲染：结构化结果转成一段 JSON 文本。 */
const jsonOutput = (schema) => ({
  schema,
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
})

const serialProperty = {
  type: 'string',
  description: '设备序列号。省略时用插件配置里的 defaultSerial。',
}

function serialOf(args, state) {
  const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : state.defaultSerial
  if (serial === '') {
    throw new AdbError('没有指定设备，且插件配置里没有 defaultSerial。先运行 phone_devices 拿到序列号。', 'NO_DEVICE')
  }
  return serial
}

function signalOf(exec) {
  return exec !== null && typeof exec === 'object' && exec.signal instanceof AbortSignal ? exec.signal : undefined
}

/** 把 host 侧「客户端插件清单」压成一小段可读 JSON：排查「侧栏入口不见了」用。 */
function summarizeClientGraph(service) {
  const out = { available: true, table: [], plugins: [] }
  let ourEntry = null
  try {
    out.table = [...(service?.table?.keys?.() ?? [])]
  } catch { /* 结构变了就算了 */ }
  try {
    const composed = service?.composed
    out.keys = Object.keys(composed ?? {})
    out.rev = composed?.rev ?? null
    const entries = composed?.entries
    const list = Array.isArray(entries) ? entries : Array.isArray(composed?.plugins) ? composed.plugins : []
    out.entrySample = list.slice(0, 1)
    out.entryKeys = list.length > 0 ? Object.keys(list[0] ?? {}) : []
    out.batches = Array.isArray(composed?.batches) ? composed.batches.length : null
    ourEntry = list.find((item) => String(item?.id ?? '') === 'dsh-mobile-mirror') ?? null
    out.plugins = ourEntry === null ? [] : [{ ...ourEntry }]
  } catch (error) {
    out.error = String(error?.message ?? error)
  }
  return out
}

/** 直接向 host 的 bundle 路由要一次我们自己的 chunk，确认它确实能取到（200 + 内容）。 */
async function probeBundle(service, entry) {
  if (entry === null || typeof service?.bundleResource !== 'function') return { skipped: true }
  try {
    const path = `/${String(entry.url).replace(/^\/+/, '')}`
    const result = await service.bundleResource('GET', path, undefined)
    const report = { path, status: result?.status ?? null, contentType: result?.headers?.['content-type'] ?? null }
    if (result?.body !== undefined && typeof result.body.getReader === 'function') {
      const reader = result.body.getReader()
      const { value } = await reader.read()
      const text = value === undefined ? '' : new TextDecoder().decode(value)
      report.bytes = text.length
      report.head = text.slice(0, 60)
      await reader.cancel?.()
    }
    return report
  } catch (error) {
    return { failed: String(error?.message ?? error) }
  }
}

export function apply(ctx, config) {
  const control = createControlStore()
  const state = {
    control,
    adb: resolveAdb(config?.adbPath ?? ''),
    // scrcpy server jar 随插件一起分发，避免运行时联网下载
    scrcpyJar: join(dirname(fileURLToPath(import.meta.url)), 'vendor', 'scrcpy-server-1.25.jar'),
    defaultSerial: config?.defaultSerial ?? '',
    port: Number(config?.port ?? DEFAULT_PORT),
    frameIntervalMs: Number(config?.frameIntervalMs ?? 200),
    /** 桥接真正 listen 的端口（port 被占用时会变），Web GUI 代理要用。 */
    activePort: 0,
    clientGraph: async () => ({ available: false }),
    probeClientServices: () => ({ ...(state.clientGraphProbe ?? {}), bridgeProxy: state.bridgeProxy ?? 'n/a' }),
    /**
     * 浏览器直接打开 DSH Web GUI 时，页面来源是 Web 运行时自己的 origin
     * （`http://127.0.0.1:<port>`），不在桥接的默认白名单里，所有请求会被 403。
     * 这里向 webServer 询问当前 origin；服务还没挂上或没有 web 运行时，
     * 返回空数组，行为与以前完全一致。
     */
    externalOrigins: () => {
      try {
        const origin = ctx.get('webServer')?.getOrigin?.()
        if (typeof origin !== 'string' || origin === '') return []
        const origins = [origin]
        // 同一个服务可能被 127.0.0.1 或 localhost 打开，两种 Origin 都认。
        if (origin.includes('://127.0.0.1')) origins.push(origin.replace('://127.0.0.1', '://localhost'))
        else if (origin.includes('://localhost')) origins.push(origin.replace('://localhost', '://127.0.0.1'))
        return origins
      } catch {
        return []
      }
    },
  }

  // 独立窗口：窗口进程由宿主 spawn，插件本身仍然只装一个。
  const packageRoot = dirname(fileURLToPath(import.meta.url))
  const windows = createWindowManager({
    scriptPath: join(packageRoot, 'lib', 'window.jxa'),
    helperPath: join(packageRoot, 'lib', 'window-helper', 'DshMobileMirror.Window.exe'),
    stateDir: join(homedir(), '.dsh', 'phone-mirror', 'windows'),
    log: (message) => ctx.logger?.info?.(message),
  })
  state.openWindow = (serial, url) => windows.open(serial, url)
  state.windowManager = windows

  // iOS 走外部 sidecar（pymobiledevice3 + PyAV，GPL，单独分发）；插件只代理。
  const ios = createIosManager({
    bridgePath: config?.iosBridge ?? '',
    python: config?.iosPython ?? '',
    log: (message) => ctx.logger?.info?.(message),
  })
  state.ios = ios

  // 客户端插件清单（只读诊断）：侧栏入口消失时先看这里，确认 host 到底有没有把本插件编进 graph。
  try {
    const names = ['clientModules', 'webServer', 'webApp', 'loader', 'server']
    const seen = {}
    for (const serviceName of names) {
      let value
      try {
        value = typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
      } catch { value = undefined }
      seen[serviceName] = value === undefined ? 'absent' : typeof value
      if (serviceName === 'clientModules' && value !== undefined) {
        const service = value
        state.clientGraph = async () => {
          const graph = summarizeClientGraph(service)
          graph.bundle = await probeBundle(service, graph.plugins[0] ?? null)
          return graph
        }
      }
    }
    state.clientGraphProbe = seen
  } catch (error) {
    state.clientGraphProbe = { error: String(error?.message ?? error) }
  }
  ctx.inject(['clientModules'], (scoped) => {
    const clientModules = scoped.clientModules
    state.clientGraph = async () => {
      const graph = summarizeClientGraph(clientModules)
      graph.bundle = await probeBundle(clientModules, graph.plugins[0] ?? null)
      return graph
    }
  })

  // 浏览器直接打开 DSH Web GUI 时，页面的 CSP 是 `connect-src 'self'`，
  // 根本不允许跨端口请求 127.0.0.1:7799。这里在 Host 的 web 载体上挂一条
  // 同源前缀路由，把 /phone-mirror/* 原样转给本机 bridge；面板在 Web GUI 里
  // 会自动改用这个相对路径。没有 web 载体（纯 CLI）时什么都不做。
  ctx.inject(['webServer'], (scoped) => {
    state.bridgeProxy = 'registering'
    let dispose
    try {
      // Cordis 的 inject 回调拿到的是带了该服务的子 Context，不是服务本身。
      dispose = scoped.webServer.register({
        kind: 'prefix',
        path: BRIDGE_PREFIX,
        auth: 'required',
        handler: (request, response) => proxyBridge(request, response, state),
      })
      state.bridgeProxy = 'registered'
    } catch (error) {
      state.bridgeProxy = `error: ${error?.message ?? error}`
      ctx.logger?.warn?.(`[phone-mirror] web route unavailable (${error?.message ?? error})`)
      return
    }
    ctx.logger?.info?.(`[phone-mirror] web route ${BRIDGE_PREFIX} -> 127.0.0.1:${state.port}`)
    return () => {
      state.bridgeProxy = 'disposed'
      dispose()
    }
  })

  // 面板通道：起不来（端口占用等）只降级为「没有实时画面」，工具照常可用。
  ctx.effect(() => {
    let disposed = false
    let handle
    void (async () => {
      try {
        // 系统里没有 adb 时自动下载官方 platform-tools；失败就退回 PATH 里的 adb。
        const adb = await ensureAdb(config?.adbPath ?? '', { log: (message) => ctx.logger?.info?.(message) })
        if (disposed) return
        state.adb = adb
        const started = await startPanelServer(state)
        handle = started
        state.activePort = started.port
        if (disposed) {
          void started.close()
          return
        }
        ctx.logger?.info?.(`[phone-mirror] panel bridge listening on http://127.0.0.1:${started.port} (adb: ${adb})`)
      } catch (error) {
        ctx.logger?.warn?.(`[phone-mirror] panel bridge unavailable (${error?.message ?? error}); tools still work`)
      }
    })()
    return () => {
      disposed = true
      windows.closeAll()
      ios.closeAll()
      void handle?.close()
    }
  })


  /**
   * agent 的写操作统一走这里：没有租约就抛 CONTROL_NOT_ARMED，
   * 提示里直接给出下一步该调什么，省得模型自己猜。
   */
  const withLease = (serial, action) => {
    control.assertAgent(serial)
    return action()
  }

  const register = (definition) => {
    ctx.effect(() => ctx.tools.register(definition))
  }

  register({
    name: 'phone_devices',
    description: '列出通过 adb 连接的 Android 设备（序列号、状态、型号、USB/无线）。agent 动手前的第一步。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    timeoutMs: 30_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (_args, exec) => {
      const devices = await listDevices(state.adb)
      return { adb: state.adb, defaultSerial: state.defaultSerial, devices }
    },
  })

  register({
    name: 'phone_ui_tree',
    description:
      '读取当前界面的控件树（uiautomator），返回文本、content-desc、resource-id、是否可点、bounds。'
      + '优先用它定位元素再算坐标点击，比截图省 token。interactiveOnly=true 只保留可点和有文案的节点。',
    parameters: {
      type: 'object',
      properties: {
        serial: serialProperty,
        interactiveOnly: { type: 'boolean', description: '只返回可点击或有文案的节点，默认 false。' },
      },
      additionalProperties: false,
    },
    timeoutMs: 45_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args, exec) => {
      const serial = serialOf(args, state)
      const tree = await dumpUiTree(state.adb, serial, { interactiveOnly: args.interactiveOnly === true })
      const nodes = tree.nodes.slice(0, TREE_NODE_LIMIT)
      return {
        serial,
        package: tree.package,
        nodeCount: tree.nodes.length,
        truncated: tree.nodes.length > nodes.length,
        nodes,
      }
    },
  })

  register({
    name: 'phone_screenshot',
    description:
      '截一张当前屏幕的 PNG 存到本地临时目录，返回路径和像素尺寸。'
      + '注意：单张 1080×2400 截图对模型很贵，只在需要看渲染效果（图表、游戏、Canvas）时用，定位控件优先 phone_ui_tree。',
    parameters: {
      type: 'object',
      properties: {
        serial: serialProperty,
        savePath: { type: 'string', description: '可选，指定保存路径；默认写到系统临时目录。' },
      },
      additionalProperties: false,
    },
    timeoutMs: 45_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args, exec) => {
      const serial = serialOf(args, state)
      const captured = await capturePng(state.adb, serial)
      const target =
        typeof args.savePath === 'string' && args.savePath !== ''
          ? args.savePath
          : join(await ensureShotDir(), `${serial.replace(/[^\w.-]/g, '_')}-${Date.now()}.png`)
      await writeFile(target, captured.buffer)
      return {
        serial,
        path: target,
        width: captured.width,
        height: captured.height,
        bytes: captured.buffer.length,
      }
    },
  })

  register({
    name: 'phone_current_window',
    description: '当前前台窗口（包名/Activity），用于确认 App 是否已经打开到预期页面。',
    parameters: {
      type: 'object',
      properties: { serial: serialProperty },
      additionalProperties: false,
    },
    timeoutMs: 30_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      return { serial, focus: await currentWindow(state.adb, serial) }
    },
  })

  register({
    name: 'phone_tap',
    description: '在屏幕坐标处点击。x/y 取自 phone_ui_tree 的 bounds 中心点（bounds.x + width/2）。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: '横坐标（像素）' },
        y: { type: 'number', description: '纵坐标（像素）' },
        serial: serialProperty,
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    timeoutMs: 30_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      const x = Math.round(args.x)
      const y = Math.round(args.y)
      return withLease(serial, async () => {
        await tap(state.adb, serial, x, y)
        return { ok: true, serial, x, y, owner: 'agent' }
      })
    },
  })

  register({
    name: 'phone_swipe',
    description: '从 (x1,y1) 划到 (x2,y2)，用于滚动列表、翻页、解锁。durationMs 越大越慢（默认 300）。',
    parameters: {
      type: 'object',
      properties: {
        x1: { type: 'number' },
        y1: { type: 'number' },
        x2: { type: 'number' },
        y2: { type: 'number' },
        durationMs: { type: 'number', description: '滑动时长，默认 300ms。' },
        serial: serialProperty,
      },
      required: ['x1', 'y1', 'x2', 'y2'],
      additionalProperties: false,
    },
    timeoutMs: 30_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      return withLease(serial, async () => {
        await swipe(
          state.adb,
          serial,
          { x: Math.round(args.x1), y: Math.round(args.y1) },
          { x: Math.round(args.x2), y: Math.round(args.y2) },
          Math.round(args.durationMs ?? 300),
        )
        return { ok: true, serial, owner: 'agent' }
      })
    },
  })

  register({
    name: 'phone_type',
    description:
      '向当前焦点输入框输入文本。只支持 ASCII：中文等非 ASCII 字符需要设备安装 ADBKeyboard 或改用剪贴板方案，'
      + '此时工具会显式报错而不是静默丢字。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要输入的文本（ASCII）' },
        serial: serialProperty,
      },
      required: ['text'],
      additionalProperties: false,
    },
    timeoutMs: 30_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      if (/[^\x20-\x7e\n\t]/.test(args.text)) {
        throw new AdbError(
          'phone_type 只支持 ASCII；中文/emoji 需要设备侧输入法（如 ADBKeyboard）或剪贴板注入，当前骨架未实现。',
          'NON_ASCII_TEXT',
        )
      }
      return withLease(serial, async () => {
        await typeText(state.adb, serial, args.text)
        return { ok: true, serial, typed: args.text.length, owner: 'agent' }
      })
    },
  })

  register({
    name: 'phone_key',
    description: '发送系统按键：home、back、enter、recent、power、wakeup、volumeup、volumedown、tab、del、search 等，也接受数字 keycode。',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '按键名或数字 keycode' },
        serial: serialProperty,
      },
      required: ['key'],
      additionalProperties: false,
    },
    timeoutMs: 30_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      return withLease(serial, async () => {
        await sendKey(state.adb, serial, args.key)
        return { ok: true, serial, key: args.key, owner: 'agent' }
      })
    },
  })

  // ---- B：断言式工具（让 agent 少绕路，不用截图猜） -------------------------

  const queryProperty = {
    type: 'string',
    description: '要匹配的文本：同时匹配 text、content-desc 和 resource-id，默认不区分大小写、子串匹配。',
  }

  register({
    name: 'phone_find',
    description:
      '在当前界面的控件树里按文本/描述/id 找控件，直接返回点击坐标（center）。'
      + '比 phone_ui_tree 更省 token：只返回命中的节点。找不到就是空数组，别猜坐标。',
    parameters: {
      type: 'object',
      properties: {
        query: queryProperty,
        exact: { type: 'boolean', description: 'true 时要求完全相等，默认子串匹配。' },
        clickableOnly: { type: 'boolean', description: '只看可点击控件，默认 false。' },
        limit: { type: 'number', description: '最多返回几个，默认 10。' },
        serial: serialProperty,
      },
      required: ['query'],
      additionalProperties: false,
    },
    timeoutMs: 45_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      const tree = await dumpUiTree(state.adb, serial, { interactiveOnly: true })
      const matches = findNodes(tree.nodes, {
        query: args.query,
        exact: args.exact === true,
        clickableOnly: args.clickableOnly === true,
        limit: Math.min(Math.max(Math.round(args.limit ?? 10), 1), 30),
      })
      return { serial, package: tree.package, nodeCount: tree.nodes.length, matches }
    },
  })

  register({
    name: 'phone_tap_text',
    description:
      '按文本找控件并点它的中心（等价于 phone_find + phone_tap，但一步到位、不用自己算坐标）。'
      + '命中多个时用 index 选第几个（默认 0，即最靠上的）。需要先 phone_arm。',
    parameters: {
      type: 'object',
      properties: {
        text: queryProperty,
        exact: { type: 'boolean', description: '默认子串匹配。' },
        index: { type: 'number', description: '命中多个时选第几个，默认 0。' },
        serial: serialProperty,
      },
      required: ['text'],
      additionalProperties: false,
    },
    timeoutMs: 45_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      return withLease(serial, async () => {
        const tree = await dumpUiTree(state.adb, serial, { interactiveOnly: true })
        const matches = findNodes(tree.nodes, { query: args.text, exact: args.exact === true, limit: 30 })
        const index = Math.max(0, Math.round(args.index ?? 0))
        const node = matches[index]
        if (node === undefined) {
          throw new AdbError(
            `界面上没有找到文本 "${args.text}"（共 ${tree.nodes.length} 个可交互节点，命中 ${matches.length} 个）。用 phone_ui_tree 看一眼当前在哪。`,
            'NODE_NOT_FOUND',
          )
        }
        await tap(state.adb, serial, node.center.x, node.center.y)
        return { ok: true, serial, tapped: { label: node.label, id: node.id, center: node.center }, matches: matches.length }
      })
    },
  })

  register({
    name: 'phone_wait_for',
    description:
      '等某个控件出现（或消失）再返回：轮询控件树，命中立刻返回，超时返回 found:false。'
      + '这是 agent 的主要断言手段 —— 点完按钮用等它跳转，而不是睡固定时间或截图对比。',
    parameters: {
      type: 'object',
      properties: {
        query: queryProperty,
        absent: { type: 'boolean', description: 'true 时等它消失（比如等 loading 结束）。' },
        exact: { type: 'boolean', description: '默认子串匹配。' },
        clickableOnly: { type: 'boolean', description: '只看可点击控件。' },
        timeoutMs: { type: 'number', description: '最长等多久，默认 10000。' },
        intervalMs: { type: 'number', description: '轮询间隔，默认 400（最小 150）。' },
        serial: serialProperty,
      },
      required: ['query'],
      additionalProperties: false,
    },
    timeoutMs: 120_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      const result = await waitForNode(state.adb, serial, {
        query: args.query,
        absent: args.absent === true,
        exact: args.exact === true,
        clickableOnly: args.clickableOnly === true,
        timeoutMs: Math.min(Math.max(Math.round(args.timeoutMs ?? 10_000), 200), 110_000),
        intervalMs: Math.round(args.intervalMs ?? 400),
        interactiveOnly: true,
      })
      return { serial, ...result }
    },
  })

  register({
    name: 'phone_assert_visible',
    description:
      '断言某个控件此刻是否在界面上（一次采样，不等待）。返回 visible 和命中的节点列表；'
      + '用于「我点了以后到底成没成」的确定性判断。要等它出现请用 phone_wait_for。',
    parameters: {
      type: 'object',
      properties: {
        query: queryProperty,
        exact: { type: 'boolean', description: '默认子串匹配。' },
        clickableOnly: { type: 'boolean', description: '只看可点击控件。' },
        serial: serialProperty,
      },
      required: ['query'],
      additionalProperties: false,
    },
    timeoutMs: 45_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      const tree = await dumpUiTree(state.adb, serial, { interactiveOnly: true })
      const matches = findNodes(tree.nodes, {
        query: args.query,
        exact: args.exact === true,
        clickableOnly: args.clickableOnly === true,
        limit: 10,
      })
      return {
        serial,
        visible: matches.length > 0,
        package: tree.package,
        nodeCount: tree.nodes.length,
        matches,
      }
    },
  })

  register({
    name: 'phone_wait_stable',
    description:
      '等界面稳定（连续 stableMs 内控件树不再变化）。比固定 sleep 靠谱：转场动画、列表加载都能覆盖。',
    parameters: {
      type: 'object',
      properties: {
        stableMs: { type: 'number', description: '需要稳定多久，默认 600。' },
        timeoutMs: { type: 'number', description: '最长等多久，默认 8000。' },
        serial: serialProperty,
      },
      additionalProperties: false,
    },
    timeoutMs: 60_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      const result = await waitForStable(state.adb, serial, {
        stableMs: Math.round(args.stableMs ?? 600),
        timeoutMs: Math.min(Math.max(Math.round(args.timeoutMs ?? 8_000), 500), 55_000),
      })
      return { serial, ...result }
    },
  })

  // ---- C：输入归属租约 ------------------------------------------------------

  register({
    name: 'phone_arm',
    description:
      '向真人借手机的操作权（默认 120 秒，最长 30 分钟）。拿到租约后 phone_tap/swipe/type/key/tap_text 才可用；'
      + '到期自动还给真人，所以长任务要记得续期。真人随时可以在面板上点「接管」抢回去。',
    parameters: {
      type: 'object',
      properties: {
        ttlMs: { type: 'number', description: '租约时长，默认 120000。' },
        note: { type: 'string', description: '可选：说明你要做什么，会显示在面板上给真人看。' },
        serial: serialProperty,
      },
      additionalProperties: false,
    },
    timeoutMs: 15_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      const entry = control.arm(serial, {
        ttlMs: Math.round(args.ttlMs ?? 120_000),
        note: typeof args.note === 'string' ? args.note : null,
        armedBy: 'agent',
      })
      return { ok: true, serial, ...entry }
    },
  })

  register({
    name: 'phone_disarm',
    description: '把操作权还给真人（agent 做完事后应该主动调它，别占着手机）。',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '可选：交还的原因。' },
        serial: serialProperty,
      },
      additionalProperties: false,
    },
    timeoutMs: 15_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      return { ok: true, serial, ...control.disarm(serial, { reason: args.reason ?? 'agent_released' }) }
    },
  })

  register({
    name: 'phone_lock',
    description:
      '真人的硬开关：locked=true 时 agent 连 phone_arm 都借不到操作权（面板上也能点）。'
      + '适合「手机在开会/给别人用，别让 agent 碰」的场景。',
    parameters: {
      type: 'object',
      properties: {
        locked: { type: 'boolean', description: 'true 上锁，false 解锁。' },
        serial: serialProperty,
      },
      required: ['locked'],
      additionalProperties: false,
    },
    timeoutMs: 15_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      return { ok: true, serial, ...control.setLocked(serial, args.locked === true) }
    },
  })

  register({
    name: 'phone_control',
    description: '查询当前输入归属（human 还是 agent）、租约剩余时间、以及是谁在占用。',
    parameters: {
      type: 'object',
      properties: { serial: serialProperty },
      additionalProperties: false,
    },
    timeoutMs: 15_000,
    output: jsonOutput(ANY_OBJECT),
    execute: async (args) => {
      const serial = serialOf(args, state)
      return { serial, ...control.status(serial) }
    },
  })
}


async function ensureShotDir() {
  const dir = join(tmpdir(), 'dsh-mobile-mirror')
  await mkdir(dir, { recursive: true })
  return dir
}
