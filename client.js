window.__ModuleLoader__.load({
  id: 'dsh-phone-mirror',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /** 与 Host 半的端口默认值保持一致（见 cordis.patch.yml 的 config.port）。 */
    const DEFAULT_PORT = 7799
    /** 视频流中断后的重连间隔。 */
    const RECONNECT_MS = 1000
    /** PNG 兜底模式的取帧间隔。 */
    const PNG_INTERVAL_MS = 250
    /** 画中画默认宽度（CSS 像素）。 */
    const DEFAULT_WIDTH = 268
    /** 记录头长度：1 字节类型 + 4 字节长度 + 8 字节 pts。 */
    const RECORD_HEADER_BYTES = 13
    const STREAM_MAGIC = 'DSPM1\n'

    const NS = 'phone-mirror'
    const CLIENT_VERSION = '0.2.3'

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
    }

    const api = (base, path) => `${base}${path}`

    /**
     * 兜底翻译器：`shell.overlay` 的 render 不传 props，拿不到 props.t 时用本地词典。
     */
    const localDict = () => {
      const tag = typeof navigator !== 'undefined' ? String(navigator.language ?? '') : ''
      return tag.toLowerCase().startsWith('zh') ? zh : en
    }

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

    const mirrorStore = createStore({ devices: [], serial: '', mirrorOpen: false, managerOpen: false })

    function useMirrorStore() {
      const [snapshot, setSnapshot] = useState(mirrorStore.get())
      useEffect(() => mirrorStore.subscribe(setSnapshot), [])
      return snapshot
    }


    /**
     * 入口的定位壳：优先贴住会话标题左侧的空位（`[data-conversation-header-leading]`），
     * 拿不到就退回窗口左上角。用 fixed 定位而不是占据那个 slot，是因为 slot 在部分
     * 视图（抽屉/无会话/旧版本）里根本不存在，入口会跟着一起消失。
     */
    function MirrorEntryHost() {
      const [seat, setSeat] = useState(null)

      useEffect(() => {
        const measure = () => {
          const element = typeof document !== 'undefined'
            ? document.querySelector('[data-conversation-header-leading]')
            : null
          if (element === null) {
            setSeat((current) => (current === null ? current : null))
            return
          }
          const rect = element.getBoundingClientRect()
          if (rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.top === 0) {
            setSeat((current) => (current === null ? current : null))
            return
          }
          setSeat((current) => {
            const next = { left: Math.round(rect.left), top: Math.round(rect.top) }
            if (current !== null && current.left === next.left && current.top === next.top) return current
            return next
          })
        }
        measure()
        if (typeof window !== 'undefined') window.addEventListener('resize', measure)
        const timer = setInterval(measure, 1200)
        return () => {
          if (typeof window !== 'undefined') window.removeEventListener('resize', measure)
          clearInterval(timer)
        }
      }, [])

      // 拿不到座位时贴左上角，但要避开 macOS 的红绿灯按钮
      const style = seat === null
        ? { position: 'fixed', left: 88, top: 8, zIndex: 9998 }
        : { position: 'fixed', left: seat.left, top: seat.top + 2, zIndex: 9998 }

      return h('div', { style, 'data-phone-mirror-entry-host': '' }, h(PhoneMirrorEntry, {}))
    }

    /**
     * 左上角入口：会话标题前的「手机镜像」按钮。
     * 点开是设备管理面板——打开/关闭镜像、看每台设备的状态和输入归属。
     */
    function PhoneMirrorEntry(props) {
      const tr = typeof props?.t === 'function' ? props.t : translate
      const t = useCallback((key, vars) => tr(key, vars), [tr])
      const shared = useMirrorStore()
      const [leases, setLeases] = useState({})
      const [refreshing, setRefreshing] = useState(false)
      const rootRef = useRef(null)

      const base = `http://127.0.0.1:${DEFAULT_PORT}`
      const insecure = typeof window !== 'undefined' && window.location?.protocol === 'https:'

      const toggle = useCallback(() => {
        mirrorStore.set((state) => ({ managerOpen: !state.managerOpen }))
      }, [])

      const closeManager = useCallback(() => mirrorStore.set({ managerOpen: false }), [])

      // 点外面关掉浮层
      useEffect(() => {
        if (!shared.managerOpen) return undefined
        const onDown = (event) => {
          if (rootRef.current !== null && !rootRef.current.contains(event.target)) closeManager()
        }
        document.addEventListener('mousedown', onDown)
        return () => document.removeEventListener('mousedown', onDown)
      }, [closeManager, shared.managerOpen])

      const refresh = useCallback(async () => {
        setRefreshing(true)
        try {
          const response = await fetch(api(base, '/health'))
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const body = await response.json()
          mirrorStore.set({ devices: Array.isArray(body.devices) ? body.devices : [] })
        } catch {
          /* 桥没起来：保留原列表 */
        } finally {
          setRefreshing(false)
        }
      }, [base])

      // 浮层打开时拉一遍每台设备的输入归属，让「谁在操作」一眼可见
      useEffect(() => {
        if (!shared.managerOpen || insecure) return undefined
        let alive = true
        const load = async () => {
          const next = {}
          await Promise.all(shared.devices.map(async (device) => {
            try {
              const response = await fetch(api(base, `/control?serial=${encodeURIComponent(device.serial)}`))
              if (!response.ok) return
              const body = await response.json()
              next[device.serial] = { owner: body.owner === 'agent' ? 'agent' : 'human', locked: body.locked === true }
            } catch { /* 忽略 */ }
          }))
          if (alive) setLeases(next)
        }
        void load()
        const timer = setInterval(() => void load(), 2000)
        return () => { alive = false; clearInterval(timer) }
      }, [base, insecure, shared.devices, shared.managerOpen])

      const openMirror = useCallback((deviceSerial) => {
        mirrorStore.set({ serial: deviceSerial, mirrorOpen: true, managerOpen: false })
      }, [])

      const closeMirror = useCallback(() => mirrorStore.set({ mirrorOpen: false }), [])

      const devices = shared.devices
      const readyCount = devices.filter((item) => item.state === 'device').length
      const mirroring = shared.mirrorOpen && shared.serial !== ''

      const rows = devices.map((device) => {
        const lease = leases[device.serial] ?? { owner: 'human', locked: false }
        const usable = device.state === 'device'
        const isCurrent = shared.serial === device.serial
        const chip = lease.locked
          ? { text: t('entry.locked'), color: 'var(--dsw-alias-warning-fg, #e0af68)' }
          : lease.owner === 'agent'
            ? { text: t('entry.agent'), color: 'var(--dsw-alias-warning-fg, #e0af68)' }
            : { text: t('entry.free'), color: 'var(--dsw-alias-fg-muted, rgba(230,230,230,0.55))' }
        return h(
          'div',
          {
            key: device.serial,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '6px 8px',
              borderRadius: 6,
              background: isCurrent ? 'var(--dsw-alias-bg-hover, rgba(255,255,255,0.06))' : 'transparent',
            },
          },
          h('span', { style: { width: 6, height: 6, borderRadius: 3, background: usable ? '#5ac37d' : '#b05555', flex: '0 0 auto' } }),
          h(
            'div',
            { style: { flex: '1 1 auto', minWidth: 0 } },
            h('div', { style: { fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              device.model || device.serial),
            h('div', { style: { fontSize: 10, opacity: 0.6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              `${device.serial} · ${device.state}`),
          ),
          h('span', { style: { fontSize: 10, color: chip.color, flex: '0 0 auto' } }, chip.text),
          h(
            'button',
            {
              type: 'button',
              disabled: !usable,
              onClick: () => (isCurrent && shared.mirrorOpen ? closeMirror() : openMirror(device.serial)),
              style: {
                flex: '0 0 auto',
                fontSize: 10,
                padding: '3px 8px',
                borderRadius: 5,
                cursor: usable ? 'pointer' : 'not-allowed',
                opacity: usable ? 1 : 0.5,
                border: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.16))',
                background: 'transparent',
                color: 'inherit',
              },
            },
            isCurrent && shared.mirrorOpen ? t('entry.close') : t('entry.open'),
          ),
        )
      })

      const popover = shared.managerOpen
        ? h(
            'div',
            {
              style: {
                position: 'absolute',
                top: 'calc(100% + 6px)',
                left: 0,
                zIndex: 10000,
                width: 280,
                padding: 8,
                borderRadius: 10,
                border: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.16))',
                background: 'var(--dsw-alias-bg-elevated, #1b1b1f)',
                color: 'var(--dsw-alias-fg, #e6e6e6)',
                boxShadow: '0 10px 28px rgba(0,0,0,0.4)',
                fontFamily: 'inherit',
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '2px 4px 8px' } },
              h('span', { style: { flex: '1 1 auto', fontSize: 12, fontWeight: 600 } }, t('entry.manage')),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => void refresh(),
                  style: { fontSize: 10, border: 'none', background: 'transparent', color: 'inherit', opacity: refreshing ? 0.5 : 0.8, cursor: 'pointer' },
                },
                t('entry.refresh'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: closeManager,
                  title: t('entry.closeMenu'),
                  style: { fontSize: 12, border: 'none', background: 'transparent', color: 'inherit', opacity: 0.7, cursor: 'pointer' },
                },
                '×',
              ),
            ),
            devices.length === 0
              ? h(
                  'div',
                  { style: { padding: '4px 6px 8px', fontSize: 11, lineHeight: 1.5, opacity: 0.75 } },
                  h('div', null, t('entry.empty')),
                  h('div', { style: { opacity: 0.7, marginTop: 4 } }, t('entry.emptyHint')),
                )
              : h('div', null, rows),
            mirroring
              ? h(
                  'div',
                  { style: { marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.12))' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: closeMirror,
                      style: {
                        width: '100%',
                        fontSize: 11,
                        padding: '5px 8px',
                        borderRadius: 6,
                        cursor: 'pointer',
                        border: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.16))',
                        background: 'transparent',
                        color: 'inherit',
                      },
                    },
                    `${t('entry.close')} · ${shared.serial}`,
                  ),
                )
              : null,
          )
        : null

      return h(
        'div',
        { ref: rootRef, style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h(
          'button',
          {
            type: 'button',
            onClick: toggle,
            title: t('entry.title'),
            'data-phone-mirror-entry': '',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '2px 6px',
              borderRadius: 6,
              border: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.14))',
              background: mirroring ? 'var(--dsw-alias-bg-hover, rgba(255,255,255,0.08))' : 'transparent',
              color: 'inherit',
              fontSize: 11,
              cursor: 'pointer',
              lineHeight: 1.4,
            },
          },
          h('span', { style: { fontSize: 13 } }, '📱'),
          devices.length > 0
            ? h('span', { style: { fontSize: 10, opacity: 0.75 } }, mirroring ? '●' : `${readyCount}`)
            : null,
        ),
        popover,
      )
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
      const [owner, setOwner] = useState('human')
      const [leaseMs, setLeaseMs] = useState(0)
      const [leaseNote, setLeaseNote] = useState(null)
      const [locked, setLocked] = useState(false)
      const [collapsed, setCollapsed] = useState(false)
      const [width] = useState(DEFAULT_WIDTH)
      const [offset, setOffset] = useState({ x: 0, y: 0 })

      const canvasRef = useRef(null)
      const imgRef = useRef(null)
      const dragRef = useRef(null)
      const abortRef = useRef(null)

      const base = `http://127.0.0.1:${DEFAULT_PORT}`
      const insecure = typeof window !== 'undefined' && window.location?.protocol === 'https:'
      const hasVideoDecoder = typeof window !== 'undefined' && typeof window.VideoDecoder === 'function'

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
        const timer = setInterval(() => void loadDevices(), 5000)
        return () => clearInterval(timer)
      }, [loadDevices])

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
                onFps: (value) => setFps(value),
                onError: () => setProblem(t('panel.bridgeDown', { port: DEFAULT_PORT })),
                signal: controller.signal,
              })
            } catch (error) {
              if (controller.signal.aborted) return
              setFps(0)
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
          const x = Math.round(((event.clientX - rect.left) / rect.width) * canvas.width)
          const y = Math.round(((event.clientY - rect.top) / rect.height) * canvas.height)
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
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            baseX: offset.x,
            baseY: offset.y,
          }
          event.currentTarget.setPointerCapture?.(event.pointerId)
        },
        [offset],
      )

      const onHeaderPointerMove = useCallback((event) => {
        const drag = dragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        const maxX = window.innerWidth - 120
        const maxY = window.innerHeight - 80
        setOffset({
          x: Math.min(maxX, Math.max(-maxX, drag.baseX + (event.clientX - drag.startX))),
          y: Math.min(maxY, Math.max(-maxY, drag.baseY + (event.clientY - drag.startY))),
        })
      }, [])

      const onHeaderPointerUp = useCallback((event) => {
        if (dragRef.current === null) return
        dragRef.current = null
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }, [])

      if (!open) return null

      const header = h(
        'div',
        {
          onPointerDown: onHeaderPointerDown,
          onPointerMove: onHeaderPointerMove,
          onPointerUp: onHeaderPointerUp,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 8px',
            cursor: 'move',
            borderBottom: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.12))',
            fontSize: 12,
            color: 'var(--dsw-alias-fg-muted, rgba(230,230,230,0.75))',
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
                  border: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.16))',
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
            onClick: () => {
              setOpen(false)
              mirrorStore.set({ managerOpen: false })
            },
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
      } else if (mode === 'png') {
        screen = h(
          'div',
          { style: { position: 'relative', background: '#000' } },
          h('img', {
            ref: imgRef,
            alt: t('panel.title'),
            onClick: onScreenClick,
            style: { display: 'block', width: '100%', height: 'auto', cursor: 'crosshair', minHeight: 160 },
          }),
        )
      } else {
        screen = h(
          'div',
          { style: { position: 'relative', background: '#000' } },
          h('canvas', {
            ref: canvasRef,
            onClick: onScreenClick,
            width: 270,
            height: 600,
            style: { display: 'block', width: '100%', height: 'auto', cursor: 'crosshair' },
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
            borderTop: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.12))',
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
                border: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.16))',
                background: 'transparent',
                color: 'var(--dsw-alias-fg, #e6e6e6)',
              },
            },
            t(`panel.${key}`),
          ),
        ),
      )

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
            borderTop: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.12))',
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
            background: agentOwned ? 'var(--dsw-alias-warning-bg, rgba(224,175,104,0.12))' : 'transparent',
            color: agentOwned ? 'var(--dsw-alias-warning, #e0af68)' : 'var(--dsw-alias-fg, #e6e6e6)',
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
              color: 'var(--dsw-alias-fg-muted, rgba(230,230,230,0.6))',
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
          style: {
            position: 'fixed',
            right: 16,
            bottom: 16,
            zIndex: 9999,
            width,
            transform: `translate(${offset.x}px, ${offset.y}px)`,
            borderRadius: 10,
            overflow: 'hidden',
            border: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.16))',
            background: 'var(--dsw-alias-bg-elevated, #1b1b1f)',
            boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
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
              color: 'var(--dsw-alias-fg-muted, rgba(230,230,230,0.6))',
            },
            title: status,
          },
          status,
        ),
        collapsed ? null : footer,
        collapsed ? null : lockBar,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'phone-mirror: dictionaries')
        // locale 服务用 bind(ns) 返回 (key, params) => string，缓存进模块作用域供组件使用。
        if (typeof ctx.locale?.bind === 'function') {
          const bound = ctx.locale.bind(NS)
          translate = (key, params) => bound(key, params)
        }
        const report = { version: CLIENT_VERSION, href: '', slots: [], errors: [] }
        if (typeof window !== 'undefined') report.href = String(window.location?.href ?? '')
        const beacon = () => {
          // 打到 Host 的 /client-log：排查「插件到底加载了没有」不用开 devtools
          try {
            void fetch(`http://127.0.0.1:${DEFAULT_PORT}/client-log`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(report),
            }).catch(() => {})
          } catch { /* 打点失败无所谓 */ }
        }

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

        mount('shell.overlay', 'phone-mirror', 40, PhoneMirrorPanel)
        setTimeout(beacon, 1500)
        // 左上角常驻入口：贴住会话标题左侧的座位，拿不到座位就贴窗口左上角
        mount('shell.overlay', 'phone-mirror-entry', 41, MirrorEntryHost)
      },
    }
  },
})