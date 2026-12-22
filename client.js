window.__ModuleLoader__.load({
  id: 'dsh-mobile-mirror',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /** 与 Host 半的端口默认值保持一致（见 cordis.patch.yml 的 config.port）。 */
    const DEFAULT_PORT = 7799
    /** DSH Web GUI 上的同源代理前缀（Host 半用 webServer.register 挂的）。 */
    const BRIDGE_PREFIX = '/phone-mirror'

    /**
     * 面板该把请求打到哪：
     * - 独立窗口 / 浏览器直接打开 /mirror：页面本身就在 bridge 上，用自身 origin；
     * - DSH Web GUI：页面 CSP 是 `connect-src 'self'`，跨端口会被浏览器直接拒绝，
     *   只能用同源代理 /phone-mirror；
     * - dsh-app:// 桌面壳：页面不是 http(s)，只能直连 127.0.0.1。
     */
    function resolveBridgeBase() {
      if (typeof window === 'undefined') return `http://127.0.0.1:${DEFAULT_PORT}`
      const location = window.location
      const protocol = String(location?.protocol ?? '')
      if (protocol !== 'http:' && protocol !== 'https:') return `http://127.0.0.1:${DEFAULT_PORT}`
      const port = String(location?.port ?? '')
      if ((location?.hostname === '127.0.0.1' || location?.hostname === 'localhost') && port === String(DEFAULT_PORT)) {
        return location.origin
      }
      return `${location.origin}${BRIDGE_PREFIX}`
    }
    /** 视频流中断后的重连间隔。 */
    const RECONNECT_MS = 1000
    /** PNG 兜底模式的取帧间隔。 */
    const PNG_INTERVAL_MS = 250
    /** 画中画默认宽度（CSS 像素）。 */
    const DEFAULT_WIDTH = 268
    /** 记录头长度：1 字节类型 + 4 字节长度 + 8 字节 pts。 */
    const RECORD_HEADER_BYTES = 13
    const STREAM_MAGIC = 'DSPM1\n'

    /**
     * 让宿主 spawn 一个原生窗口（不是浏览器标签页）。
     * 宿主没更新时接口不存在，这里抛错，由调用方显示提示。
     */
    async function requestNativeWindow(base, serial, platform = 'android') {
      const response = await fetch(`${base}/window/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ serial, platform }),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        /* 非 JSON 响应，用状态码兜底 */
      }
      if (!response.ok || payload?.ok === false) {
        throw new Error(payload?.message ?? payload?.error ?? `HTTP ${response.status}`)
      }
      return payload
    }

    const NS = 'phone-mirror'
    const CLIENT_VERSION = '0.10.0'
    /** 侧栏面板 id：`main` 槽用 key、`sidebar.panellist` 槽用 id，两者同值才能联动。 */
    const PANEL_ID = 'phone-mirror'

    const en = {
      'panel.title': 'Phone mirror',
      'panel.collapse': 'Collapse',
      'panel.expand': 'Open phone mirror',
      'panel.back': 'Back',
      'panel.home': 'Home',
      'panel.recents': 'Recents',
      'panel.device': 'Device',
      'panel.noDevice': 'No device connected',
      'panel.connecting': 'Connecting…',
      'panel.clickToTap': 'Click the screen to tap',
      'panel.insecure': 'This page is https, so the browser blocks local http frames. See docs/DETAIL.md.',
      'panel.bridgeDown': 'Local bridge unavailable on port {port}',
      'panel.streamFailed': 'Cannot open the video stream: {reason}',
      'panel.video': 'H.264',
      'panel.png': 'PNG fallback',
      'panel.decoder': 'This browser has no WebCodecs, using PNG fallback',
      'panel.human': 'You control the phone',
      'panel.agentBusy': 'Agent is driving · {secs}s left',
      'panel.takeover': 'Take over',
      'panel.locked': 'Agent blocked by you',
      'panel.lock': 'Block agent',
      'panel.unlock': 'Unblock',
      'panel.lockHint': 'Block the agent from borrowing control of this phone',
      'panel.unlockHint': 'Let the agent borrow control again',
      'panel.close': 'Close',
      'panel.expandBar': 'Expand',
      'panel.reset': 'Double-click the title bar to reset the position',
      'panel.standalone': 'Open in a separate window',
      'panel.windowFailed': 'Could not open the native window. Restart DSH so the host loads the new version.',
      'panel.webview2Missing': 'WebView2 Runtime is missing. Opened with an Edge window; install WebView2 to restore pin/snap.',
      'entry.title': 'Phone mirror',
      'entry.manage': 'Devices',
      'entry.refresh': 'Refresh',
      'entry.closeMenu': 'Close menu',
      'entry.open': 'Mirror',
      'entry.close': 'Close mirror',
      'entry.empty': 'No device found',
      'entry.emptyHint': 'Connect over USB with debugging enabled, or run adb connect <ip>.',
      'entry.locked': 'Blocked',
      'entry.agent': 'Agent',
      'entry.free': 'Idle',
      'page.title': 'Phone mirror',
      'page.devices': 'Devices',
      'page.refresh': 'Refresh',
      'page.empty': 'No device',
      'page.emptyHint': 'Plug the phone in over USB with debugging on, or adb connect <ip>.',
      'page.pick': 'Pick a device on the left',
      'page.stateDevice': 'online',
      'page.stateUnauthorized': 'unauthorized',
      'page.stateOffline': 'offline',
      'page.bridgeDown': 'Local bridge unavailable on port {port}',
      'page.summary': '{count} online',
      'page.standalone': 'Separate window',
      'page.windowFailed': 'Could not open the native window. Restart DSH so the host loads the new version.',
      'page.webview2Missing': 'WebView2 Runtime is missing. Opened with an Edge window; install WebView2 to restore pin/snap.',
      'page.open': 'Open mirror',
      'page.close': 'Close mirror',
      'page.showing': 'on screen',
      'page.takeover': 'Take over',
      'page.lock': 'Block agent',
      'page.unlock': 'Unblock',
      'page.lockedChip': 'agent blocked',
      'page.agentChip': 'agent driving',
      'page.hint': 'The mirror can float inside DSH, or open as a native window you can drag anywhere.',
      'page.hintOpen': 'Mirror is floating — drag its title bar to move it, × to close.',
      'page.ios': 'iPhone',
      'page.iosEmpty': 'No iPhone found. Connect over USB, unlock and trust this computer.',
      'page.iosHint': 'iPhone mirroring uses an external sidecar (pymobiledevice3 + PyAV). iOS 27+ is required.',
      'page.iosMissing': 'iOS sidecar is not installed',
      'page.iosOpen': 'iPhone window',
      'page.unavailable': 'The sidebar panel could not mount in this DSH build.',
    }

    const zh = {
      'panel.title': '手机镜像',
      'panel.collapse': '收起',
      'panel.expand': '打开手机镜像',
      'panel.back': '返回',
      'panel.home': '主页',
      'panel.recents': '任务',
      'panel.device': '设备',
      'panel.noDevice': '没有已连接的设备',
      'panel.connecting': '连接中…',
      'panel.clickToTap': '点击画面即点按手机',
      'panel.insecure': '当前页面是 https，浏览器会拦截本地 http 帧流，详见 docs/DETAIL.md。',
      'panel.bridgeDown': '本地桥接未就绪（端口 {port}）',
      'panel.streamFailed': '画面拉流失败：{reason}',
      'panel.video': 'H.264',
      'panel.png': 'PNG 兜底',
      'panel.decoder': '此浏览器没有 WebCodecs，已退回 PNG 兜底',
      'panel.human': '你在操作手机',
      'panel.agentBusy': 'agent 正在操作 · 剩余 {secs}s',
      'panel.takeover': '接管',
      'panel.locked': '你已禁止 agent 操作',
      'panel.lock': '禁止 agent',
      'panel.unlock': '解除',
      'panel.lockHint': '锁住手机，agent 连借操作权都借不到',
      'panel.unlockHint': '允许 agent 重新借用操作权',
      'panel.reset': '双击标题栏回到右下角',
      'panel.standalone': '在独立窗口打开',
      'panel.windowFailed': '独立窗口打开失败，请重启 DSH 让宿主加载新版本。',
      'panel.webview2Missing': '未检测到 WebView2 Runtime，已用 Edge 窗口打开；安装 WebView2 后可恢复置顶/贴右。',
      'page.title': '手机镜像',
      'page.devices': '设备',
      'page.refresh': '刷新',
      'page.empty': '没有设备',
      'page.emptyHint': '用 USB 连上手机并打开调试，或 adb connect <ip>。',
      'page.pick': '在左侧选一台设备',
      'page.stateDevice': '在线',
      'page.stateUnauthorized': '未授权',
      'page.stateOffline': '离线',
      'page.bridgeDown': '本地桥接未就绪（端口 {port}）',
      'page.summary': '{count} 台在线',
      'page.standalone': '独立窗口',
      'page.windowFailed': '独立窗口打开失败，请重启 DSH 让宿主加载新版本。',
      'page.webview2Missing': '未检测到 WebView2 Runtime，已用 Edge 窗口打开；安装 WebView2 后可恢复置顶/贴右。',
      'page.open': '打开镜像',
      'page.close': '关闭镜像',
      'page.showing': '正在显示',
      'page.takeover': '接管',
      'page.lock': '禁止 agent',
      'page.unlock': '解除',
      'page.lockedChip': '已禁止 agent',
      'page.agentChip': 'agent 操作中',
      'page.hint': '镜像可以浮在 DSH 里，也可以开成独立窗口拖到任意位置。',
      'page.hintOpen': '镜像正在浮窗里——拖标题栏可以挪位置，× 关闭。',
      'page.ios': 'iPhone',
      'page.iosEmpty': '没有找到 iPhone。用 USB 连接、解锁并信任本机后重试。',
      'page.iosHint': 'iPhone 投屏依赖外部 sidecar（pymobiledevice3 + PyAV），需要 iOS 27 及以上。',
      'page.iosMissing': '未安装 iOS 投屏 sidecar',
      'page.iosOpen': 'iPhone 窗口',
      'page.unavailable': '这个 DSH 版本的侧栏面板挂载失败。',
    }

    const api = (base, path) => `${base}${path}`

    /**
     * 兜底翻译器：`shell.overlay` 的 render 不传 props，拿不到 props.t 时用本地词典。
     */
    const localDict = () => {
      const tag = typeof navigator !== 'undefined' ? String(navigator.language ?? '') : ''
      return tag.toLowerCase().startsWith('zh') ? zh : en
    }

    /**
     * 布局服务：组件里需要 `selectPanel(null)` 把主区域切回会话（否则浮窗会被面板页盖住）。
     * 由 `apply(ctx)` 注入，拿不到就退化成"留在管理页"。
     */
    let layoutApi = null

    let translate = (key, params) => {
      const dict = localDict()
      const template = typeof dict[key] === 'string' ? dict[key] : (en[key] ?? key)
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole))
    }

    /**
     * 从第一个 key chunk 里读 SPS，拼出 `avc1.PPCCLL`。
     *
     * 设备型号不同，profile/level 就不同（Baseline 3.1 vs Main 4.2），写死会导致
     * configure() 直接抛 NotSupportedError，所以必须按实际码流生成 codec 串。
     */
    function codecStringFromKeyChunk(bytes) {
      for (let i = 0; i + 8 < bytes.length; i += 1) {
        const isStart = bytes[i] === 0 && bytes[i + 1] === 0 && (bytes[i + 2] === 1 || (bytes[i + 2] === 0 && bytes[i + 3] === 1))
        if (!isStart) continue
        const skip = bytes[i + 2] === 1 ? 3 : 4
        const nalType = bytes[i + skip] & 0x1f
        if (nalType !== 7) continue
        const profile = bytes[i + skip + 1]
        const constraints = bytes[i + skip + 2]
        const level = bytes[i + skip + 3]
        const hex = (value) => (value ?? 0).toString(16).padStart(2, '0')
        return `avc1.${hex(profile)}${hex(constraints)}${hex(level)}`
      }
      return null
    }

    /**
     * 把 `DSPM1` 流解成 VideoFrame 画到 canvas 上。
     *
     * 记录格式（与 lib/video.js 的 record() 对应）：
     *   1 字节 'k'/'d' | 4 字节大端长度 | 8 字节 pts | N 字节 Annex-B 数据
     */
    async function pumpVideo({ url, canvas, onFps, onError, signal }) {
      const response = await fetch(url, { signal })
      if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
      const reader = response.body.getReader()

      let decoder = null
      let timestamp = 0
      let pending = new Uint8Array(0)
      let magicSeen = false
      let frames = 0
      const flushWindow = () => {
        const now = performance.now()
        if (now - windowStart < 1000) return
        onFps(Math.round((frames * 1000) / (now - windowStart)))
        frames = 0
        windowStart = now
      }
      let windowStart = performance.now()

      const draw = (frame) => {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth
          canvas.height = frame.displayHeight
        }
        const context = canvas.getContext('2d')
        if (context !== null) context.drawImage(frame, 0, 0, canvas.width, canvas.height)
        frame.close()
        frames += 1
        flushWindow()
      }

      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (value === undefined || value.length === 0) continue
          pending = pending.length === 0 ? value : concatBytes(pending, value)

          if (!magicSeen) {
            if (pending.length < STREAM_MAGIC.length) continue
            const head = String.fromCharCode(...pending.subarray(0, STREAM_MAGIC.length))
            if (head !== STREAM_MAGIC) throw new Error(`unexpected stream magic ${head}`)
            pending = pending.subarray(STREAM_MAGIC.length)
            magicSeen = true
          }

          let offset = 0
          while (pending.length - offset >= RECORD_HEADER_BYTES) {
            const type = pending[offset]
            const length = readU32(pending, offset + 1)
            if (pending.length - offset - RECORD_HEADER_BYTES < length) break
            const payload = pending.subarray(offset + RECORD_HEADER_BYTES, offset + RECORD_HEADER_BYTES + length)
            offset += RECORD_HEADER_BYTES + length

            if (type === 0x6b /* key */) {
              if (decoder === null) {
                const codec = codecStringFromKeyChunk(payload)
                if (codec === null) continue
                decoder = new VideoDecoder({ output: draw, error: onError })
                decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })
              }
              timestamp += 1
              decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp, data: payload }))
            } else if (type === 0x64 /* delta */ && decoder !== null && decoder.state === 'configured') {
              timestamp += 1
              decoder.decode(new EncodedVideoChunk({ type: 'delta', timestamp, data: payload }))
            }
            // 解码队列堆积说明渲染跟不上：丢帧比越积越久好
            if (decoder !== null && decoder.decodeQueueSize > 8) {
              while (decoder.decodeQueueSize > 4) await new Promise((resolve) => setTimeout(resolve, 8))
            }
          }
          pending = pending.subarray(offset)
        }
      } finally {
        if (decoder !== null && decoder.state !== 'closed') decoder.close()
      }
    }

    const concatBytes = (a, b) => {
      const out = new Uint8Array(a.length + b.length)
      out.set(a, 0)
      out.set(b, a.length)
      return out
    }

    const readU32 = (bytes, offset) =>
      ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0

    /**
     * 面板（shell.overlay）和左上角入口（conversation.header.leading）是两个独立的
     * slot occupant，但共享同一份状态：当前设备、镜像是否打开、设备列表。
     */
    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        get: () => state,
        set: (patch) => {
          state = typeof patch === 'function' ? { ...state, ...patch(state) } : { ...state, ...patch }
          for (const listener of listeners) listener(state)
        },
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    const mirrorStore = createStore({ devices: [], serial: '', mirrorOpen: false })

    function useMirrorStore() {
      const [snapshot, setSnapshot] = useState(mirrorStore.get())
      useEffect(() => mirrorStore.subscribe(setSnapshot), [])
      return snapshot
    }


    function PhoneMirrorPanel(props) {
      const tr = typeof props?.t === 'function' ? props.t : translate
      const t = useCallback((key, vars) => tr(key, vars), [tr])
      const shared = useMirrorStore()
      const open = shared.mirrorOpen
      const devices = shared.devices
      const serial = shared.serial
      const setOpen = useCallback((next) => mirrorStore.set({ mirrorOpen: next }), [])
      const setSerial = useCallback((next) => mirrorStore.set({ serial: next }), [])
      const [mode, setMode] = useState('idle')
      const [fps, setFps] = useState(0)
      const [problem, setProblem] = useState(null)
      /** 拉流失败单独存一份：loadDevices 每 5 秒会清 problem，流错误得留下来。 */
      const [streamError, setStreamError] = useState(null)
      const [owner, setOwner] = useState('human')
      const [leaseMs, setLeaseMs] = useState(0)
      const [leaseNote, setLeaseNote] = useState(null)
      const [locked, setLocked] = useState(false)
      const [collapsed, setCollapsed] = useState(false)
      const [width] = useState(DEFAULT_WIDTH)
      const [offset, setOffset] = useState({ x: 0, y: 0 })

      const canvasRef = useRef(null)
      const imgRef = useRef(null)
      const panelRef = useRef(null)
      const dragRef = useRef(null)
      const abortRef = useRef(null)

      const base = resolveBridgeBase()
      // Web GUI 里走的是同源代理（https 也安全）；只有 https 页面直连本地 http 才真被拦。
      const insecure = typeof window !== 'undefined' && window.location?.protocol === 'https:' && base.startsWith('http://')
      const hasVideoDecoder = typeof window !== 'undefined' && typeof window.VideoDecoder === 'function'

      const loadIosDevices = useCallback(async () => {
        if (insecure) return
        try {
          const response = await fetch(api(base, '/ios/devices'))
          const body = await response.json().catch(() => null)
          if (!response.ok || body?.ok === false) {
            setIosDevices([])
            setIosBridge(body?.bridge ?? { configured: false, error: body?.message ?? `HTTP ${response.status}` })
            return
          }
          setIosDevices(Array.isArray(body.devices) ? body.devices : [])
          setIosBridge(body.bridge ?? null)
        } catch {
          setIosDevices([])
        }
      }, [base, insecure])

      const loadDevices = useCallback(async () => {
        if (insecure) return
        try {
          const response = await fetch(api(base, '/health'))
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const body = await response.json()
          const list = Array.isArray(body.devices) ? body.devices : []
          mirrorStore.set({ devices: list })
          setProblem(null)
          const current = mirrorStore.get().serial
          const stillThere = list.some((item) => item.serial === current && item.state === 'device')
          if (!stillThere) {
            const ready = list.filter((item) => item.state === 'device')
            mirrorStore.set({ serial: ready.length > 0 ? ready[0].serial : (body.defaultSerial ?? '') })
          }
        } catch {
          setProblem(t('panel.bridgeDown', { port: DEFAULT_PORT }))
        }
      }, [base, insecure, t])

      useEffect(() => {
        void loadDevices()
        void loadIosDevices()
        const timer = setInterval(() => void loadDevices(), 5000)
        const iosTimer = setInterval(() => void loadIosDevices(), 10_000)
        return () => {
          clearInterval(timer)
          clearInterval(iosTimer)
        }
      }, [loadDevices, loadIosDevices])

      /** 输入归属：Host 侧是权威（agent 拿租约会写到那），面板只反映 + 抢回。 */
      const loadControl = useCallback(async () => {
        if (insecure || serial === '') return
        try {
          const response = await fetch(api(base, `/control?serial=${encodeURIComponent(serial)}`))
          if (!response.ok) return
          const body = await response.json()
          setOwner(body.owner === 'agent' ? 'agent' : 'human')
          setLocked(body.locked === true)
          setLeaseMs(Number(body.ttlRemainingMs ?? 0))
          setLeaseNote(typeof body.note === 'string' ? body.note : null)
        } catch {
          /* 桥没起来时保持上一次状态 */
        }
      }, [base, insecure, serial])

      useEffect(() => {
        void loadControl()
        const timer = setInterval(() => void loadControl(), 1500)
        return () => clearInterval(timer)
      }, [loadControl])

      /** 真人在面板上点一下就抢回控制权：人在设备边上，永远有最高优先级。 */
      const takeover = useCallback(async () => {
        setOwner('human')
        setLeaseMs(0)
        try {
          await fetch(api(base, '/control'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serial, action: 'takeover', actor: 'human' }),
          })
        } catch {
          /* 抢不回来也无所谓，下一次轮询会纠正 */
        }
      }, [base, serial])

      /** 视频主循环：断了就重连，组件卸载或切设备时中止。 */
      useEffect(() => {
        if (insecure || serial === '' || !open) return undefined
        if (!hasVideoDecoder) {
          setMode('png')
          return undefined
        }
        const controller = new AbortController()
        abortRef.current = controller
        let alive = true
        setMode('video')

        const run = async () => {
          while (alive) {
            try {
              await pumpVideo({
                url: api(base, `/stream?serial=${encodeURIComponent(serial)}`),
                canvas: canvasRef.current,
                onFps: (value) => {
                  setFps(value)
                  if (value > 0) setStreamError(null)
                },
                onError: () => setProblem(t('panel.bridgeDown', { port: DEFAULT_PORT })),
                signal: controller.signal,
              })
            } catch (error) {
              if (controller.signal.aborted) return
              setFps(0)
              // 以前这里只重置 fps，403/断流全被吞掉，浮窗就是一块没有提示的黑屏。
              setStreamError(t('panel.streamFailed', { reason: String(error?.message ?? error) }))
            }
            if (!alive) return
            await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS))
          }
        }
        void run()
        return () => {
          alive = false
          controller.abort()
          abortRef.current = null
          setFps(0)
          setStreamError(null)
        }
      }, [base, hasVideoDecoder, insecure, open, serial, t])

      /** 没有 WebCodecs 时退回 PNG 轮询（顺便兜住老版本 Chrome）。 */
      useEffect(() => {
        if (insecure || serial === '' || !open || mode !== 'png') return undefined
        let timer = null
        let seq = 0
        const tick = () => {
          const image = imgRef.current
          if (image !== null && !document.hidden) {
            seq += 1
            image.src = api(base, `/frame.png?serial=${encodeURIComponent(serial)}&n=${seq}`)
          }
          timer = setTimeout(tick, PNG_INTERVAL_MS)
        }
        tick()
        return () => {
          if (timer !== null) clearTimeout(timer)
        }
      }, [base, insecure, mode, open, serial])

      /** 点击坐标从 CSS 像素换算回设备像素后再下发。 */
      const onScreenClick = useCallback(
        async (event) => {
          const canvas = canvasRef.current
          if (canvas === null || canvas.width === 0) return
          const rect = canvas.getBoundingClientRect()
          if (rect.width === 0 || rect.height === 0) return
          // 小窗口里 canvas 用 object-fit: contain 做了上下/左右留白，
          // 命中点要按"实际画出来的内容区"反算，不能直接用 canvas 盒子。
          const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height)
          const contentWidth = canvas.width * scale
          const contentHeight = canvas.height * scale
          const left = rect.left + (rect.width - contentWidth) / 2
          const top = rect.top + (rect.height - contentHeight) / 2
          if (event.clientX < left || event.clientX > left + contentWidth || event.clientY < top || event.clientY > top + contentHeight) return
          const x = Math.round(((event.clientX - left) / contentWidth) * canvas.width)
          const y = Math.round(((event.clientY - top) / contentHeight) * canvas.height)
          if (owner === 'agent') {
            // agent 正在操作，人的点击先不抢：要么点「接管」，要么等租约到期
            setProblem(t('panel.agentBusy', { secs: Math.ceil(leaseMs / 1000) }))
            return
          }
          try {
            const response = await fetch(api(base, '/tap'), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ serial, x, y, actor: 'human' }),
            })
            if (response.status === 409) setOwner('agent')
          } catch {
            setProblem(t('panel.bridgeDown', { port: DEFAULT_PORT }))
          }
        },
        [base, leaseMs, owner, serial, t],
      )

      const press = useCallback(
        async (key) => {
          try {
            await fetch(api(base, '/key'), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ serial, key, actor: 'human' }),
            })
          } catch {
            setProblem(t('panel.bridgeDown', { port: DEFAULT_PORT }))
          }
        },
        [base, serial, t],
      )

      /** 键盘按钮也算真人输入；agent 持租约时不发。 */
      const pressHumanKey = useCallback(async (key) => {
        if (owner === 'agent') {
          setProblem(t('panel.agentBusy', { secs: Math.ceil(leaseMs / 1000) }))
          return
        }
        await press(key)
      }, [leaseMs, owner, press, t])

      const onHeaderPointerDown = useCallback(
        (event) => {
          // 头部的按钮/下拉是可点的，别被拖拽抢走 pointer capture
          if (event.target?.closest?.('button, select, input')) return
          const rect = panelRef.current?.getBoundingClientRect()
          if (rect === undefined || rect.width === 0) return
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
            // offset 为 0 时浮窗的落点（右下角锚定），拖拽时用它反推 translate。
            originLeft: rect.left - offset.x,
            originTop: rect.top - offset.y,
          }
          event.currentTarget.setPointerCapture?.(event.pointerId)
        },
        [offset],
      )

      const onHeaderPointerMove = useCallback((event) => {
        const drag = dragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        // 夹紧的是浮窗的四条边，不是鼠标位移：保证整窗始终留在视口内。
        // 旧实现按 innerWidth-120 算，允许把大半个窗拖出屏幕，右侧就被裁掉了。
        const maxLeft = Math.max(8, window.innerWidth - drag.width - 8)
        const maxTop = Math.max(8, window.innerHeight - drag.height - 8)
        const left = Math.min(maxLeft, Math.max(8, drag.left + (event.clientX - drag.startX)))
        const top = Math.min(maxTop, Math.max(8, drag.top + (event.clientY - drag.startY)))
        setOffset({ x: left - drag.originLeft, y: top - drag.originTop })
      }, [])

      const onHeaderPointerUp = useCallback((event) => {
        if (dragRef.current === null) return
        dragRef.current = null
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }, [])

      /** 视口变小时把浮窗拉回可视区，避免上一次拖到的位置留在屏幕外。 */
      useEffect(() => {
        if (!open) return undefined
        const fitIntoView = () => {
          const node = panelRef.current
          if (node === null) return
          const rect = node.getBoundingClientRect()
          if (rect.width === 0) return
          const maxLeft = Math.max(8, window.innerWidth - rect.width - 8)
          const maxTop = Math.max(8, window.innerHeight - rect.height - 8)
          const left = Math.min(maxLeft, Math.max(8, rect.left))
          const top = Math.min(maxTop, Math.max(8, rect.top))
          if (left !== rect.left || top !== rect.top) {
            setOffset((current) => ({ x: current.x + (left - rect.left), y: current.y + (top - rect.top) }))
          }
        }
        fitIntoView()
        window.addEventListener('resize', fitIntoView)
        return () => window.removeEventListener('resize', fitIntoView)
      }, [open, collapsed])

      /** 真人硬开关：锁上之后 agent 连借操作权都借不到。 */
      const toggleLock = useCallback(async () => {
        const next = !locked
        setLocked(next)
        try {
          await fetch(api(base, '/control'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serial, action: next ? 'lock' : 'unlock', actor: 'human' }),
          })
        } catch {
          setLocked(!next)
        }
      }, [base, locked, serial])

      // 所有 hook 必须在这行之前：浮窗先以 open=false 挂载，点「打开镜像」后再渲染，
      // 这里若还有 hook（曾经把 toggleLock 放在 return 之后），React 会报
      // "Rendered more hooks than during the previous render"，整个浮窗直接不出现。
      if (!open) return null

      const openStandalone = async () => {
        if (serial === '') return
        try {
          const result = await requestNativeWindow(base, serial)
          setProblem(result?.fallback === 'edge' ? t('panel.webview2Missing') : null)
        } catch {
          setProblem(t('panel.windowFailed'))
        }
      }

      const header = h(
        'div',
        {
          onPointerDown: onHeaderPointerDown,
          onPointerMove: onHeaderPointerMove,
          onPointerUp: onHeaderPointerUp,
          onDoubleClick: () => setOffset({ x: 0, y: 0 }),
          title: t('panel.reset'),
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 8px',
            cursor: 'move',
            borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
            fontSize: 12,
            color: 'var(--dsw-alias-label-tertiary, CanvasText)',
          },
        },
        h('span', { style: { flex: '1 1 auto', fontWeight: 600 } }, t('panel.title')),
        devices.length > 1
          ? h(
              'select',
              {
                value: serial,
                title: t('panel.device'),
                onChange: (event) => setSerial(event.target.value),
                style: {
                  maxWidth: 96,
                  fontSize: 11,
                  background: 'transparent',
                  color: 'inherit',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.28))',
                  borderRadius: 4,
                },
              },
              devices.map((item) => h('option', { key: item.serial, value: item.serial }, item.model || item.serial)),
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            title: t('panel.standalone'),
            onClick: openStandalone,
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 13, lineHeight: 1 },
          },
          '⤢',
        ),
        h(
          'button',
          {
            type: 'button',
            title: collapsed ? t('panel.expandBar') : t('panel.collapse'),
            onClick: () => setCollapsed((value) => !value),
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 14 },
          },
          collapsed ? '+' : '–',
        ),
        h(
          'button',
          {
            type: 'button',
            title: t('panel.close'),
            onClick: () => setOpen(false),
            style: {
              border: 'none',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: 14,
              lineHeight: 1,
            },
          },
          '×',
        ),
      )

      let screen
      if (insecure) {
        screen = h('div', { style: { padding: 12, fontSize: 12, lineHeight: 1.5 } }, t('panel.insecure'))
      }
      if (!insecure && mode === 'png') {
        screen = h(
          'div',
          { style: { position: 'relative', display: 'flex', justifyContent: 'center', background: '#000' } },
          h('img', {
            ref: imgRef,
            alt: t('panel.title'),
            onClick: onScreenClick,
            style: { display: 'block', width: '100%', height: 'auto', maxHeight: 'calc(100vh - 190px)', objectFit: 'contain', cursor: 'crosshair', minHeight: 160 },
          }),
        )
      } else if (!insecure) {
        screen = h(
          'div',
          { style: { position: 'relative', display: 'flex', justifyContent: 'center', background: '#000' } },
          h('canvas', {
            ref: canvasRef,
            onClick: onScreenClick,
            width: 270,
            height: 600,
            style: { display: 'block', width: '100%', height: 'auto', maxHeight: 'calc(100vh - 190px)', objectFit: 'contain', cursor: 'crosshair' },
          }),
        )
      }

      const footer = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '6px 8px',
            borderTop: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
          },
        },
        ['back', 'home', 'recents'].map((key) =>
          h(
            'button',
            {
              key,
              type: 'button',
              onClick: () => void pressHumanKey(key),
              disabled: serial === '' || insecure,
              style: {
                flex: '1 1 0',
                padding: '4px 0',
                fontSize: 11,
                cursor: 'pointer',
                borderRadius: 4,
                border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
                background: 'transparent',
                color: 'var(--dsw-alias-label-primary, CanvasText)',
              },
            },
            t(`panel.${key}`),
          ),
        ),
      )

      const agentOwned = owner === 'agent'
      const ownerLabel = locked
        ? t('panel.locked')
        : agentOwned
          ? t('panel.agentBusy', { secs: Math.ceil(leaseMs / 1000) })
          : t('panel.human')
      const lockBar = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            borderTop: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
          },
        },
        h(
        'button',
        {
          type: 'button',
          onClick: () => void takeover(),
          title: agentOwned ? (leaseNote ?? t('panel.takeover')) : t('panel.human'),
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            width: '100%',
            flex: 1,
            minWidth: 0,
            padding: '4px 8px',
            border: 'none',
            background: agentOwned ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12)))' : 'transparent',
            color: agentOwned ? 'var(--dsw-alias-state-warn-label, #b8860b)' : 'var(--dsw-alias-label-primary, CanvasText)',
            fontSize: 10,
            cursor: agentOwned ? 'pointer' : 'default',
            textAlign: 'left',
          },
        },
        h('span', { style: { fontSize: 11 } }, locked ? '🔒' : agentOwned ? '🤖' : '🔓'),
        h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, ownerLabel),
        agentOwned && !locked ? h('span', { style: { opacity: 0.9 } }, t('panel.takeover')) : null,
        ),
        h(
          'button',
          {
            type: 'button',
            onClick: () => void toggleLock(),
            title: locked ? t('panel.unlockHint') : t('panel.lockHint'),
            style: {
              border: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-tertiary, CanvasText)',
              fontSize: 10,
              padding: '4px 8px',
              cursor: 'pointer',
            },
          },
          locked ? t('panel.unlock') : t('panel.lock'),
        ),
      )

      const status =
        problem !== null
          ? problem
          : streamError !== null
            ? streamError
            : serial === ''
              ? t('panel.noDevice')
              : mode === 'video' && fps > 0
                ? `${serial} · ${t('panel.video')} ${fps}fps · ${t('panel.clickToTap')}`
                : mode === 'png'
                  ? `${serial} · ${t('panel.png')} · ${t('panel.decoder')}`
                  : `${serial} · ${t('panel.connecting')}`

      return h(
        'div',
        {
          'data-phone-mirror-panel': '',
          ref: panelRef,
          style: {
            position: 'fixed',
            right: 16,
            bottom: 16,
            zIndex: 9999,
            width,
            transform: `translate(${offset.x}px, ${offset.y}px)`,
            borderRadius: 10,
            overflow: 'hidden',
            border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
            background: 'var(--dsw-alias-bg-elevated, Canvas)',
            boxShadow: '0 10px 30px rgba(0,0,0,0.18)',
            fontFamily: 'inherit',
          },
        },
        header,
        collapsed ? null : screen,
        collapsed
          ? null
          : h(
          'div',
          {
            style: {
              padding: '4px 8px',
              fontSize: 10,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              color: 'var(--dsw-alias-label-tertiary, CanvasText)',
            },
            title: status,
          },
          status,
        ),
        collapsed ? null : footer,
        collapsed ? null : lockBar,
      )
    }


    /**
     * 侧栏面板（`main` 槽）：**设备管理页**，不是画面本身。
     *
     * 画面留在浮窗里（`shell.overlay`），这样才能一边看手机一边对话；
     * 这里只负责「有哪些手机 / 哪台在线 / 谁在操作 / 打开或关闭镜像」。
     */
    function PhoneMirrorPage(props) {
      const tr = typeof props?.t === 'function' ? props.t : translate
      const t = useCallback((key, vars) => tr(key, vars), [tr])
      const shared = useMirrorStore()
      const [leases, setLeases] = useState({})
      const [problem, setProblem] = useState(null)
      const [refreshing, setRefreshing] = useState(false)
      const [hovered, setHovered] = useState('')
      const [iosDevices, setIosDevices] = useState([])
      const [iosBridge, setIosBridge] = useState(null)
      const [iosError, setIosError] = useState('')

      const base = resolveBridgeBase()
      const insecure = typeof window !== 'undefined' && window.location?.protocol === 'https:' && base.startsWith('http://')
      const devices = shared.devices
      const serial = shared.serial
      const mirrorOpen = shared.mirrorOpen

      const loadIosDevices = useCallback(async () => {
        if (insecure) return
        try {
          const response = await fetch(api(base, '/ios/devices'))
          const body = await response.json().catch(() => null)
          if (!response.ok || body?.ok === false) {
            setIosDevices([])
            setIosBridge(body?.bridge ?? { configured: false, error: body?.message ?? `HTTP ${response.status}` })
            setIosError(body?.hint || body?.message || `读取 iPhone 失败（HTTP ${response.status}）`)
            return
          }
          setIosDevices(Array.isArray(body.devices) ? body.devices : [])
          setIosBridge(body.bridge ?? null)
          setIosError(body.error ? (body.hint || body.error) : '')
        } catch {
          setIosDevices([])
          setIosError('读取 iPhone 失败：无法连接本机桥接。')
        }
      }, [base, insecure])

      const loadDevices = useCallback(async () => {
        if (insecure) return
        setRefreshing(true)
        try {
          const response = await fetch(api(base, '/health'))
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const body = await response.json()
          const list = Array.isArray(body.devices) ? body.devices : []
          mirrorStore.set({ devices: list })
          setProblem(null)
          const current = mirrorStore.get().serial
          const stillThere = list.some((item) => item.serial === current && item.state === 'device')
          if (!stillThere) {
            const ready = list.filter((item) => item.state === 'device')
            mirrorStore.set({ serial: ready.length > 0 ? ready[0].serial : (body.defaultSerial ?? '') })
          }
        } catch {
          setProblem(t('page.bridgeDown', { port: DEFAULT_PORT }))
        } finally {
          setRefreshing(false)
        }
      }, [base, insecure, t])

      useEffect(() => {
        void loadDevices()
        void loadIosDevices()
        const timer = setInterval(() => void loadDevices(), 5000)
        const iosTimer = setInterval(() => void loadIosDevices(), 10_000)
        return () => {
          clearInterval(timer)
          clearInterval(iosTimer)
        }
      }, [loadDevices, loadIosDevices])

      /** 每台的输入归属：谁在操作、有没有被真人上锁。 */
      const loadLeases = useCallback(async () => {
        if (insecure) return
        const online = mirrorStore.get().devices.filter((item) => item.state === 'device')
        if (online.length === 0) return
        const next = {}
        await Promise.all(
          online.map(async (item) => {
            try {
              const response = await fetch(api(base, `/control?serial=${encodeURIComponent(item.serial)}`))
              if (!response.ok) return
              const body = await response.json()
              next[item.serial] = {
                owner: body.owner === 'agent' ? 'agent' : 'human',
                locked: body.locked === true,
                ttlMs: Number(body.ttlRemainingMs ?? 0),
              }
            } catch {
              /* 桥没起来就保持上一次状态 */
            }
          }),
        )
        setLeases(next)
      }, [base, insecure])

      useEffect(() => {
        void loadLeases()
        const timer = setInterval(() => void loadLeases(), 2000)
        return () => clearInterval(timer)
      }, [loadLeases])

      /**
       * 打开镜像 = 打开浮窗 + 回到对话页。
       *
       * 画面挂在 `shell.overlay`，本来就在面板页之上；收起面板是为了回到会话、
       * 边看手机边聊，这才是打开镜像的本来用途。
       */
      /** 让宿主开一个原生窗口：能拖到 DSH 之外，也不经过浏览器。 */
      const openStandalone = useCallback(async (target, platform = 'android') => {
        if (typeof target !== 'string' || target === '') return
        try {
          const result = await requestNativeWindow(base, target, platform)
          setProblem(result?.fallback === 'edge' ? t('page.webview2Missing') : null)
        } catch {
          setProblem(t('page.windowFailed'))
        }
      }, [base, t])

      const openMirror = useCallback((target) => {
        mirrorStore.set({ serial: target, mirrorOpen: true })
        try {
          layoutApi?.selectPanel?.(null)
        } catch {
          /* 老版本没有这个 API 就留在管理页 */
        }
      }, [])

      const closeMirror = useCallback(() => mirrorStore.set({ mirrorOpen: false }), [])

      const takeover = useCallback(
        async (target) => {
          setLeases((current) => ({ ...current, [target]: { owner: 'human', locked: false, ttlMs: 0 } }))
          try {
            await fetch(api(base, '/control'), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ serial: target, action: 'takeover', actor: 'human' }),
            })
          } catch {
            /* 下一次轮询会纠正 */
          }
        },
        [base],
      )

      const toggleLock = useCallback(
        async (target, locked) => {
          const next = !locked
          setLeases((current) => ({ ...current, [target]: { ...(current[target] ?? { owner: 'human' }), locked: next } }))
          try {
            await fetch(api(base, '/control'), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ serial: target, action: next ? 'lock' : 'unlock', actor: 'human' }),
            })
          } catch {
            /* 同上 */
          }
        },
        [base],
      )

      const stateLabel = (state) =>
        state === 'device' ? t('page.stateDevice') : state === 'unauthorized' ? t('page.stateUnauthorized') : t('page.stateOffline')

      const chip = (text, tone) =>
        h(
          'span',
          {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11,
              lineHeight: '18px',
              padding: '0 8px',
              borderRadius: 999,
              whiteSpace: 'nowrap',
              border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.28))',
              color:
                tone === 'agent'
                  ? 'var(--dsw-alias-state-warn-label, #b8860b)'
                  : tone === 'locked'
                    ? 'var(--dsw-alias-state-warn-label, #b8860b)'
                    : tone === 'accent'
                      ? 'var(--dsw-alias-brand-primary, #4c8dff)'
                      : 'var(--dsw-alias-label-tertiary, currentColor)',
            },
          },
          tone === 'agent' || tone === 'locked' ? h('span', { style: { fontSize: 9 } }, '●') : null,
          text,
        )

      const button = (label, onClick, options = {}) =>
        h(
          'button',
          {
            type: 'button',
            onClick,
            disabled: options.disabled === true,
            onMouseEnter: (event) => {
              if (options.ghost === true && options.disabled !== true) event.currentTarget.style.background = 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.1))'
            },
            onMouseLeave: (event) => {
              if (options.ghost === true) event.currentTarget.style.background = 'transparent'
            },
            style: {
              padding: '5px 12px',
              fontSize: 12,
              lineHeight: '18px',
              cursor: options.disabled === true ? 'default' : 'pointer',
              opacity: options.disabled === true ? 0.45 : 1,
              borderRadius: 8,
              whiteSpace: 'nowrap',
              border: `1px solid ${options.primary === true ? 'transparent' : 'var(--dsw-alias-border-l2, rgba(127,127,127,0.28))'}`,
              background: options.primary === true ? 'var(--dsw-alias-brand-primary, #4c8dff)' : 'transparent',
              color: options.primary === true ? 'var(--dsw-alias-label-on-color, #fff)' : 'var(--dsw-alias-label-primary, currentColor)',
              transition: 'background 120ms ease',
            },
          },
          label,
        )

      const card = (item) => {
        const online = item.state === 'device'
        const lease = leases[item.serial] ?? null
        const showing = mirrorOpen && serial === item.serial
        const owner = lease?.owner === 'agent' ? 'agent' : 'human'
        const locked = lease?.locked === true
        const hover = hovered === item.serial
        return h(
          'div',
          {
            key: item.serial,
            onMouseEnter: () => setHovered(item.serial),
            onMouseLeave: () => setHovered((current) => (current === item.serial ? '' : current)),
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '12px 14px',
              borderRadius: 12,
              border: `1px solid ${
                showing
                  ? 'var(--dsw-alias-brand-primary, #4c8dff)'
                  : hover
                    ? 'var(--dsw-alias-border-l3, rgba(127,127,127,0.4))'
                    : 'var(--dsw-alias-border-l2, rgba(127,127,127,0.24))'
              }`,
              background: 'var(--dsw-alias-bg-layer-1, transparent)',
              transition: 'border-color 120ms ease',
            },
          },
          h(
            'span',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 32,
                height: 32,
                flex: '0 0 auto',
                borderRadius: 9,
                background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.1))',
                color: online
                  ? 'var(--dsw-alias-label-secondary, currentColor)'
                  : 'var(--dsw-alias-label-tertiary, currentColor)',
              },
            },
            h(PhoneMirrorIcon, { size: 18 }),
          ),
          h(
            'div',
            { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 5 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
              h(
                'span',
                {
                  style: {
                    fontSize: 13,
                    fontWeight: 600,
                    color: 'var(--dsw-alias-label-primary, currentColor)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                },
                item.model || item.serial,
              ),
              showing ? chip(t('page.showing'), 'accent') : null,
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h(
                'span',
                {
                  style: {
                    fontFamily: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, monospace)',
                    fontSize: 11,
                    color: 'var(--dsw-alias-label-tertiary, currentColor)',
                  },
                },
                item.serial,
              ),
              chip(stateLabel(item.state), online ? undefined : 'muted'),
              online && locked ? chip(t('page.lockedChip'), 'locked') : null,
              online && !locked && owner === 'agent' ? chip(t('page.agentChip'), 'agent') : null,
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' } },
            online && owner === 'agent' && !locked
              ? button(t('page.takeover'), () => void takeover(item.serial), { ghost: true })
              : null,
            online ? button(locked ? t('page.unlock') : t('page.lock'), () => void toggleLock(item.serial, locked), { ghost: true }) : null,
            online ? button(t('page.standalone'), () => openStandalone(item.serial), { ghost: true }) : null,
            showing
              ? button(t('page.close'), closeMirror, { ghost: true })
              : button(t('page.open'), () => openMirror(item.serial), { primary: true, disabled: !online }),
          ),
        )
      }

      const iosCard = (item) =>
        h(
          'div',
          {
            key: 'ios-' + item.serial,
            style: {
              display: 'flex', alignItems: 'center', gap: 12,
              padding: '12px 14px', borderRadius: 12,
              border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.24))',
              background: 'var(--dsw-alias-bg-layer-1, transparent)',
            },
          },
          h(
            'span',
            {
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                width: 32, height: 32, flex: '0 0 auto', borderRadius: 9,
                background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.1))',
              },
            },
            h(PhoneMirrorIcon, { size: 18 }),
          ),
          h(
            'div',
            { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 5 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
              h(
                'span',
                { style: { fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                item.model || 'iPhone',
              ),
              chip('iOS', 'accent'),
              item.productVersion ? chip('iOS ' + item.productVersion) : null,
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h(
                'span',
                {
                  style: {
                    fontFamily: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, monospace)',
                    fontSize: 11, color: 'var(--dsw-alias-label-tertiary, currentColor)',
                  },
                },
                item.serial,
              ),
              chip(item.connection === 'wifi' ? 'Wi-Fi' : 'USB'),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' } },
            button(t('page.iosOpen'), () => void openStandalone(item.serial, 'ios'), { primary: true }),
          ),
        )

      const iosSection = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 2px' } },
          h('span', { style: { fontSize: 12, fontWeight: 600 } }, t('page.ios')),
          iosBridge?.configured === false
            ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-state-warn-label, #b8860b)' } }, t('page.iosMissing'))
            : null,
        ),
        iosBridge?.configured === false
          ? h(
              'div',
              { style: { fontSize: 11, lineHeight: 1.6, color: 'var(--dsw-alias-label-tertiary, currentColor)' } },
              iosBridge.hint || t('page.iosHint'),
            )
          : null,
        iosError
          ? h(
              'div',
              { style: { fontSize: 11, lineHeight: 1.6, color: 'var(--dsw-alias-state-warn-label, #b8860b)' } },
              iosError,
            )
          : null,
        iosDevices.length === 0
          ? h(
              'div',
              {
                style: {
                  padding: '14px 16px', borderRadius: 12,
                  border: '1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,0.28))',
                  fontSize: 12, lineHeight: 1.6,
                  color: 'var(--dsw-alias-label-secondary, currentColor)',
                },
              },
              t('page.iosEmpty'),
            )
          : iosDevices.map(iosCard),
      )

      const onlineCount = devices.filter((item) => item.state === 'device').length + iosDevices.length

      return h(
        'div',
        {
          'data-phone-mirror-page': '',
          style: {
            display: 'flex',
            flexDirection: 'column',
            height: '100%',
            minHeight: 0,
            padding: '22px 24px',
            gap: 14,
            boxSizing: 'border-box',
            fontFamily: 'inherit',
            maxWidth: 760,
            color: 'var(--dsw-alias-label-primary, currentColor)',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('span', { style: { fontSize: 16, fontWeight: 600 } }, t('page.title')),
          h(
            'span',
            { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, currentColor)' } },
            t('page.summary', { count: onlineCount }),
          ),
          h('span', { style: { flex: 1 } }),
          problem === null
            ? null
            : h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-state-warn-label, #b8860b)' } }, problem),
          button(refreshing ? '…' : t('page.refresh'), () => void loadDevices(), { ghost: true, disabled: refreshing || insecure }),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 10, overflow: 'auto', minHeight: 0 } },
          iosSection,
          h('div', { style: { fontSize: 12, fontWeight: 600, padding: '2px 2px 0' } }, 'Android'),
          devices.length === 0
            ? h(
                'div',
                {
                  style: {
                    padding: 22,
                    borderRadius: 12,
                    border: '1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,0.28))',
                    fontSize: 12,
                    lineHeight: 1.7,
                    color: 'var(--dsw-alias-label-secondary, currentColor)',
                  },
                },
                h('div', { style: { fontWeight: 600, marginBottom: 4 } }, t('page.empty')),
                t('page.emptyHint'),
              )
            : devices.map(card),
        ),
        h(
          'div',
          {
            style: {
              fontSize: 12,
              lineHeight: 1.7,
              color: 'var(--dsw-alias-label-tertiary, currentColor)',
            },
          },
          mirrorOpen ? t('page.hintOpen') : t('page.hint'),
        ),
      )
    }

    /** 侧栏那一行的图标：一个手机轮廓（跟着侧栏的 size 缩放）。 */
    function PhoneMirrorIcon({ size }) {
      const side = typeof size === 'number' && size > 0 ? size : 16
      return h(
        'svg',
        {
          width: side,
          height: side,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('rect', { x: 6, y: 2.5, width: 12, height: 19, rx: 2.4 }),
        h('line', { x1: 10.5, y1: 18.5, x2: 13.5, y2: 18.5 }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // 先把打点发出去：即使下面任何一步炸了，Host 也能看到"这个 client 到过场"
        const report = { version: CLIENT_VERSION, href: '', slots: [], errors: [], stage: 'start' }
        if (typeof window !== 'undefined') report.href = String(window.location?.href ?? '')
        const beacon = () => {
          try {
            void fetch(`${resolveBridgeBase()}/client-log`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(report),
            }).catch(() => {})
          } catch { /* 打点失败无所谓 */ }
        }
        beacon()

        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'phone-mirror: dictionaries')
        report.stage = 'locale'
        // locale 服务用 bind(ns) 返回 (key, params) => string，缓存进模块作用域供组件使用。
        if (typeof ctx.locale?.bind === 'function') {
          const bound = ctx.locale.bind(NS)
          translate = (key, params) => bound(key, params)
        }
        // 注意：cordis 里访问未注入的服务可能直接抛错（0.3.1 就是死在这一行，整个 apply 没跑完，
        // 侧栏入口因此消失）。这里用 get 兜底，拿不到就当没有布局服务。
        try {
          const layout = typeof ctx.get === 'function' ? ctx.get('layout') : undefined
          if (layout !== undefined && typeof layout?.selectPanel === 'function') layoutApi = layout
        } catch { /* 没有就算了 */ }
        // 槽位在不同 DSH 版本里可能增减：注册失败只降级，不要把整个插件拖死
        const mount = (slot, id, order, Component) => {
          const entry = { slot, id, mounted: false, registered: false, error: null }
          report.slots.push(entry)
          try {
            ctx.slots.inject(slot, () => {
              entry.mounted = true
              try {
                const dispose = ctx.slots.register({ name: slot, id, order, locale: NS }, Component)
                entry.registered = true
                beacon()
                return dispose
              } catch (error) {
                entry.error = String(error?.message ?? error)
                console.warn(`[phone-mirror] slot ${slot} register failed:`, error)
                beacon()
                return undefined
              }
            })
          } catch (error) {
            entry.error = String(error?.message ?? error)
            console.warn(`[phone-mirror] slot ${slot} inject failed:`, error)
            beacon()
          }
        }

        // 每个挂载点单独记录结果：哪个槽在这个 DSH 版本里不存在，一眼能看出来
        const mountInto = (slot, options, Component) => {
          const entry = { slot, id: options.id ?? options.key ?? '', mounted: false, registered: false, error: null }
          report.slots.push(entry)
          try {
            ctx.slots.inject(slot, () => {
              entry.mounted = true
              try {
                const dispose = ctx.slots.register({ ...options, name: slot, locale: NS }, Component)
                entry.registered = true
                beacon()
                return dispose
              } catch (error) {
                entry.error = String(error?.message ?? error)
                console.warn(`[phone-mirror] slot ${slot} register failed:`, error)
                beacon()
                return undefined
              }
            })
          } catch (error) {
            entry.error = String(error?.message ?? error)
            console.warn(`[phone-mirror] slot ${slot} inject failed:`, error)
            beacon()
          }
        }

        // 侧栏那一行先注册：它挂了比主视图挂了更显眼
        let label = 'Phone mirror'
        try {
          const text = translate('page.title')
          if (typeof text === 'string' && text !== '' && text !== 'page.title') label = text
        } catch { /* 拿不到译文就用英文兜底 */ }
        mountInto('sidebar.panellist', { id: PANEL_ID, order: 40, label }, PhoneMirrorIcon)

        // 主视图：点侧栏那一行进来就是这个页面
        mountInto('main', { key: PANEL_ID }, PhoneMirrorPage)

        // 浮窗镜像（会话里边聊边看）
        mount('shell.overlay', 'phone-mirror', 40, PhoneMirrorPanel)

        report.stage = 'mounted'
        setTimeout(beacon, 1500)
      },
    }
  },
})
