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

    function PhoneMirrorPanel(props) {
      const tr = typeof props?.t === 'function' ? props.t : translate
      const t = useCallback((key, vars) => tr(key, vars), [tr])

      const [open, setOpen] = useState(true)
      const [devices, setDevices] = useState([])
      const [serial, setSerial] = useState('')
      const [mode, setMode] = useState('idle')
      const [fps, setFps] = useState(0)
      const [problem, setProblem] = useState(null)
      const [owner, setOwner] = useState('human')
      const [leaseMs, setLeaseMs] = useState(0)
      const [leaseNote, setLeaseNote] = useState(null)
      const [locked, setLocked] = useState(false)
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
          setDevices(list)
          setProblem(null)
          setSerial((current) => {
            if (current !== '') return current
            const ready = list.filter((item) => item.state === 'device')
            return ready.length > 0 ? ready[0].serial : (body.defaultSerial ?? '')
          })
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

      if (!open) {
        return h(
          'button',
          {
            type: 'button',
            title: t('panel.expand'),
            onClick: () => setOpen(true),
            style: {
              position: 'fixed',
              right: 16,
              bottom: 16,
              zIndex: 9999,
              width: 44,
              height: 44,
              borderRadius: 22,
              border: '1px solid var(--dsw-alias-border, rgba(255,255,255,0.16))',
              background: 'var(--dsw-alias-bg-elevated, #1b1b1f)',
              color: 'var(--dsw-alias-fg, #e6e6e6)',
              fontSize: 20,
              cursor: 'pointer',
            },
          },
          '📱',
        )
      }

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
            title: t('panel.collapse'),
            onClick: () => setOpen(false),
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 14 },
          },
          '–',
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
        screen,
        h(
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
        footer,
        lockBar,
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
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'phone-mirror',
              order: 40,
              locale: NS,
            },
            PhoneMirrorPanel,
          ),
        )
      },
    }
  },
})