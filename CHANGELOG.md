# Changelog

All notable changes to this project. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning is [SemVer](https://semver.org/).

## [Unreleased]

## [0.10.0] — 2026-12-22

### Fixed
- DSH 桌面 App 内浮窗（`dsh-app://app`）开镜像后一直黑屏且没有提示：页面到
  `127.0.0.1:7799` 的 fetch 被浏览器标成 `Sec-Fetch-Site: cross-site`，撞上 0.7.1
  的防盗图拦截而返回 403。现在「cross-site + `mode=cors` + 白名单 Origin」放行，
  无 Origin 的 `no-cors` 加载和外部 Origin 仍然返回 403。
- 拉流失败不再静默：浮窗状态栏显示「画面拉流失败：HTTP xxx」，错误单独存在
  `streamError`，不会被 5 秒一次的设备轮询清掉。
- `/client-graph` 诊断端点此前用错 `ctx.inject` 回调参数，一直报
  `cannot get property "composed" without inject`，现在能正常返回插件清单。

### Added
- 浏览器 Web GUI 支持：Host 半在 `webServer` 上注册同源前缀路由 `/phone-mirror`，
  把请求（含 `/stream` 长连接）流式转给本机 bridge，绕开 Web GUI 的
  `connect-src 'self'` CSP；Client 半新增 `resolveBridgeBase()`，Web GUI 走相对路径，
  独立窗口用页面自身 origin，`dsh-app://` 仍直连 127.0.0.1。
- 桥接的来源白名单接受宿主 `webServer.getOrigin()` 报告的实际 Web GUI origin，
  端口变化自动跟随。
- `scripts/start-web.sh`：用 `dsh --profile web` 起浏览器实例并打印带 token 的登录
  链接，同时把本插件链接进 web profile（Desktop 窗口按设计隐藏「设置 → 远程连接」）。

## [0.9.1] — 2026-12-15

### Fixed
- iOS 投屏 sidecar 启动失败后，`/ios/status` 会一直停在 `starting` 且 `error` 为空；
  现在所有启动失败（包括 75 秒启动超时）统一走 `fail()` 路径，状态置为 `failed`
  并记录原始 sidecar 报错。修复前，超时路径直接调用 `reject`，绕过了 `fail()`。

## [0.9.0] — 2026-12-02

### Added
- iOS（CoreDevice）投屏入口：`/ios` 页面、`/ios/devices|status|codec|stream|open|close` 代理，
  以及触控/按键/旋转接口；HEVC 由 WebCodecs `VideoDecoder` 解码。
- 侧栏设备页新增 iPhone 分区；`/window/open` 接受 `platform:"ios"`，用同一套原生窗口打开
  `/ios?serial=<UDID>`（macOS WKWebView / Windows WebView2）。
- `lib/ios.js`：usbmux 设备发现、外部 sidecar 进程管理（就绪握手/超时/清理）、流与输入代理。
- `iosBridge` / `iosPython` 配置项；`docs/IOS.md` 记录安装、能力和故障排查。
- 启动失败的可操作提示：未信任电脑、未开开发者模式、iOS < 27、开发者镜像/隧道失败、
  usbmuxd/Apple Mobile Device Service 异常、Python 依赖缺失、启动超时。
- HEVC 解码提示：Windows 缺 HEVC 扩展、WebView 无 WebCodecs、硬件解码配置失败时自动降级。

### Changed
- 插件描述和 README 从「Android only」改为 Android + 实验性 iPhone。

### Known limitations
- iOS 需要 27+ 和外部 GPL sidecar（pymobiledevice3 + PyAV），sidecar 不随 MIT 包分发。
- 第一版没有音频、键盘/文本输入、无线配对；Windows 的 HEVC 解码依赖系统 HEVC 扩展。
- 当前测试机是 iOS 18.2 的 iPhone，低于 iOS 27，只验证了版本不满足/未信任等错误提示；
  真实 HEVC 出画、触控和原生窗口仍需 iOS 27+ 真机验证。

## [0.8.0] — 2026-12-02

### Added
- H.264 解码迁移到 Web Worker：`/mirror` 的取流、DSPM1 拆包、`VideoDecoder` 配置和
  `VideoFrame → ImageBitmap` 转换都在 worker 内完成，主线程只负责 `drawImage` 和输入。
- Worker 不可用、脚本加载失败、解码器配置失败时自动回退主线程；`?worker=0` 可强制旧路径。
- 调试日志新增 `worker`/`workerReady`/`ua` 字段，便于区分 worker 解码与主线程回退。

### Changed
- `/mirror-worker.js` 由宿主提供（同源、no-store），worker 每秒回报 reads/outputs/queue 等统计。

### Known limitations
- 绘制仍在主线程，尚未使用 `OffscreenCanvas`；Worker 解码在 Chrome/WebView2 与 WKWebView
  已实测出画，但长时间运行、弱网和切后台恢复未做回归。

## [0.7.1] — 2026-12-01

### Security
- 本机桥接不再返回 `access-control-allow-origin: *`：只放行 `http://127.0.0.1:<端口>`、
  `http://localhost:<端口>` 和 DSH 的 `dsh-app://app`，其它 Origin 的请求直接 403。
- `/stream` 和 `/frame.png` 拒绝 `Sec-Fetch-Site: cross-site`，外部网页不能再把手机画面
  当 `<img>` 嵌入或跨站读取。

### Changed
- `/stream` 每个订阅独立做关键帧门控：慢客户端只丢 delta，IDR/SPS/PPS 始终保留；
  丢帧后 2.5s 等不到关键帧就重启一次会话逼出 IDR，6s 内不重复重启
  （scrcpy 1.25 没有 `RESET_VIDEO`，不能按需请求关键帧）。

### Added
- `?spike=1` Worker 能力探针：上报 Worker 内 `VideoDecoder`、`OffscreenCanvas`、
  H.264 `isConfigSupported` 结果。Chrome/WebView2 与 WKWebView 均返回支持。
- `npm run test:stream`：覆盖关键帧门控、背压丢帧和重启节流。

### Known limitations
- Worker 解码只做了能力验证，正式渲染仍在主线程。
- 0.7.1 的流控未在慢网络/真机长时间运行下回归。

## [0.7.0] — 2026-12-01

### Added
- 完整输入通道：滚动、长按、键盘输入、文本/剪贴板、电源、旋转、通知栏、音量键；
  `/mirror` 指针事件改为按下/移动/抬起实时上报，长按和拖动不再依赖一次 click。
- 画质预设：流畅 540p/4Mbps、均衡 720p/8Mbps、清晰 1080p/12Mbps、超清 1600p/20Mbps，
  `GET/POST /quality` 可读写，切换后自动重连。
- 无线调试：`GET /wireless/status`，`POST /wireless/enable|pair|connect|disconnect`，
  支持 Android 11+ 配对码和旧版 `adb tcpip 5555`。
- 自动准备 adb：系统没有 adb 时下载官方 platform-tools 到 `~/.dsh/phone-mirror/platform-tools`；
  `GET /input/status` 的权限探测仍保留。
- `docs/DEVICES.md`：小米/OPPO/vivo/华为/三星/魅族等品牌需要打开的开发者选项、无线步骤和排查顺序。

### Changed
- 启动时先 `ensureAdb()` 再启动面板桥；下载失败退回 PATH 里的 adb。
- 设备未连接或 adb 不可用时返回 503，不再落到 500。
- `npm run test:protocol`：校验 scrcpy 1.25 的 touch/key/scroll/text/clipboard/power 字节布局。

### Known limitations
- 0.7.0 的输入/画质/无线路径尚未在真机上完整回归（本次开发时设备已断开）；协议字节和路由已做离线校验。
- 无线调试受 ROM 与局域网 AP 隔离影响；部分品牌仍需「USB 调试（安全设置）」。

## [0.6.0] — 2026-12-01

### Added
- Windows 原生独立窗口：`lib/window-helper/DshMobileMirror.Window.exe`（.NET Framework 4.8 +
  WinForms + WebView2）提供与 macOS `window.jxa` 相同的窗口行为（普通层级、拖动、缩放、
  位置记忆、置顶、贴右、心跳退出、按 serial 去重）。宿主 `lib/window.js` 按平台选择后端，
  状态文件协议不变。
- Windows 缺少 WebView2 Runtime 时自动降级为 Edge `--app` 窗口，并在 `/mirror` 顶部提示
  安装 WebView2；降级窗口隐藏置顶/贴右。服务端返回 `{fallback:'edge', installUrl}`，
  客户端提示用户。
- `npm run build:windows`：在任意带 .NET SDK 的平台上编译 helper 并复制到 `lib/window-helper`；
  产物随 npm 包分发，x64/ARM64/x86 三种 `WebView2Loader.dll` 分开存放，运行时按进程架构选目录。

### Changed
- Windows 下自动探测 `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`、
  `ANDROID_HOME` / `ANDROID_SDK_ROOT` 和 `PATH`；所有 adb/scrcpy 子进程加 `windowsHide`，
  避免弹出控制台窗口；关闭窗口时用 `taskkill /PID /T /F` 结束进程树。
- README 增加 Windows 支持矩阵、WebView2 依赖与降级行为；`package.json` 版本 0.6.0。

### Known limitations
- WebView2 helper 在 macOS 上交叉编译通过，尚未在 Windows 实机跑通；Windows 10 22H2/11、
  125%/150% DPI、双屏和 ARM64 仍需实机验证。
- Edge 降级窗口不支持置顶/贴右；关闭时可能需要在 Edge 里手动关标签。

## [0.5.1] — 2026-12-01

### Fixed
- 把 `scripts/` 纳入发布文件，`npm run selftest` 在安装后的包内也能运行；
  0.5.0 的 tarball 里只有 `package.json` 的 scripts 字段，没有脚本本体。

## [0.5.0] — 2026-12-01

### Changed
- 项目改名为 **dsh-mobile-mirror**（原 `dsh-phone-mirror` 与 npm 上已有的 Windows 同名插件冲突，
  无法发布）。包名、bundle 名、GitHub 仓库、文档与安装示例同步更新；旧仓库地址由 GitHub 重定向。
- README 状态更新到 0.5.0，并说明原生窗口当前仅 macOS，`/mirror` 页面本身跨平台。

### Fixed
- `files` 漏掉 `vendor`，导致 npm / release tarball 里没有
  `vendor/scrcpy-server-1.25.jar`，装上后无法拉流。现在打包会带上 jar。

### Added
- 新增 `assets/icon-180.png`，供插件市场卡片使用（SVG 仍是 DSH 内的图标）。
- `npm run selftest`：离线校验 bundle 清单、vendor jar 大小与 MD5、JS 语法、
  locale 详情路径、图标尺寸和版本一致性。

## [0.4.4] — 2026-12-01

### Added
- 输入权限探测：宿主用 `input keyevent 0`（无副作用的 KEYCODE_UNKNOWN）探测设备是否允许
  shell 注入。MIUI/HyperOS 等 ROM 默认关闭「USB 调试（安全设置）」时，`input tap` 会抛
  `SecurityException: ... requires INJECT_EVENTS`，scrcpy control 也会被系统丢掉，表现就是
  “画面能看，但点击/滑动没反应”。
- 新增 `GET /input/status`：返回 `{available, blocked, message}`。`/tap`、`/swipe`、`/key`
  带 `space:"video"` 且探测到拒绝时返回 HTTP 412 `INPUT_FORBIDDEN`，页面顶部显示
  “请到开发者选项打开 USB 调试（安全设置）”，不再是静默成功。
- 被拒绝的结果只缓存 2 秒，用户改完设置后下一次点击会重新探测并立即恢复；允许的结果缓存
  5 分钟，不拖慢正常输入。

## [0.4.3] — 2026-12-01

### Fixed
- 画面里的点击坐标错了：`/mirror` 的 canvas 是视频尺寸（328×720），页面却把视频像素
  直接发给 `/tap`，`adb input tap` 按设备像素（1080×2400）解释，于是点击落在左上角附近，
  经常“点了没反应”。现在页面发归一化坐标，宿主按视频尺寸走 scrcpy，回退 adb 时再按
  `wm size` 换算成设备像素。
- 画面只绑了 `click`，没有拖拽手势，滑动手机没有任何反应。现在改成 Pointer Events：
  按下/移动/抬起，短按算点击，拖动算滑动（时长按实际手势夹到 120–900ms）。

### Added
- 原生窗口和 `/mirror` 的输入改走 scrcpy control 通道：`control=true` 后在同一
  `localabstract:scrcpy` 上开第二条 socket，直接发触摸/按键消息，不再为每次点击启动
  一个 `adb shell input` 进程。点击请求从 ~600ms 降到 ~10ms，滑动可以在手指抬起前
  就开始注入。scrcpy 不可用时自动回退到 adb `input`，坐标仍按设备尺寸换算。

## [0.4.2] — 2026-12-01

### Fixed
- `/stream` 退订时机错误：GET 请求的 `request` 在读完请求头时就触发 `close`，订阅被立刻
  取消，3 秒后视频源被停掉；HTTP 响应还挂着，客户端 reader 永远等不到新数据，画面就停在
  最后一帧。现在只监听 `response` 的 `close`，连接真断时才退订。
- 原生窗口失焦后 WKWebView 会暂停读取 `/stream` 的 body，页面仍能收到点击。现在任意
  `pointerdown` / `keydown` 都会检查最后一次读取时间，超过 1.5s 就换一条新流，点击和
  画面恢复在同一次交互里完成。
- `screenrecord` 兜底进程退出后没有回收 `source.session`，订阅者会一直挂在死流上；现在
  child `exit` 会触发重拉。

### Added
- 视频源每秒发一个空心跳（记录类型 `0x68`），客户端据此区分“手机画面静止”和“连接已死”；
  只在窗口可见且聚焦时按 4 秒无心跳重连，避免静止画面被误判。

## [0.4.1] — 2026-12-01

### Added
- **独立窗口内的「置顶」和「贴右」。** 窗口页新增两个只在原生窗口里出现的按钮：
  「置顶」在普通层级（0）和浮动层级（3）之间切换，默认关；「贴右」把窗口移到屏幕
  可见区域右侧并夹紧纵向位置。对应宿主接口 `POST /window/pin {serial, pinned}` 和
  `POST /window/snap-right {serial}`，窗口进程每秒轮询状态文件生效。
- 窗口被 DSH 挡住时，WebKit 会把 `body` 读取限流到约 1 帧/1.4s；页面现在在窗口重新
  可见或重新获得焦点、且超过 1.5s 没新字节时自动换一条流。不按「多久没新字节」做定时
  看门狗：手机画面静止时本来就没有新帧，定时断开会把正常静止误判成卡死。

### Fixed
- 解码队列超过 8 帧时最多等 2 秒，不再可能无限等待；解码器状态异常会断开重连，
  而不是让整条管道静默卡住。
- 明确记录：画面看起来"不动"多半是窗口被 DSH 盖住（普通层级 + 重叠 191pt 时只露出
  右侧 111pt），不是解码停住；置顶或并排后即可完整看到。

## [0.4.0] — 2026-12-01

### Added
- **原生独立窗口。** `⤢` 和「独立窗口」按钮不再打开浏览器，而是由宿主 spawn 一个
  AppKit 窗口（`lib/window.jxa`，`osascript -l JavaScript` 执行）：标准标题栏可拖动、
  可缩放，能放到 DSH 窗口之外或第二块屏；记住上次位置，DSH 退出时窗口一起关闭。
  窗口内仍是 `/mirror` 页面（`?embed=1` 会隐藏重复标题和无效的全屏按钮），
  因此设备切换、点击点按、输入归属、H.264/PNG 兜底全部复用。
- 新增 `POST /window/open {serial}`：宿主侧窗口管理器（`lib/window.js`）负责进程生命周期、
  同设备复用窗口、心跳与孤儿进程回收。

### Changed
- 独立窗口是**普通层级**，不置顶；点 DSH 会把它盖住（0.4.1 起窗口内可手动「置顶」）。
- 仅 macOS：依赖系统自带的 `osascript`，不需要编译，也不需要另装 App。
- `/mirror` 页面保留，作为窗口内容和直接打开调试的入口。

## [0.3.5] — 2026-12-01

### Added
- **独立窗口 `/mirror`。** 桥接服务新增一个自包含页面（`lib/mirror.html`），不依赖 DSH 的
  React 壳，直接在系统浏览器里打开：可任意拉伸、全屏、拖到第二块屏，画面不再受 DSH 窗口
  边界限制。支持 H.264 / WebCodecs，缺解码器时退回 PNG 兜底；带设备切换、返回/主页/任务、
  点击点按、输入归属提示和「接管」。
- 浮窗标题栏新增「⤢ 在独立窗口打开」，设备管理页每台在线设备也多了「独立窗口」按钮。
  两者都走 `window.open`，DSH 桌面会把 http 链接交给系统浏览器（主窗口拒绝内嵌新窗口）。

### Changed
- 独立窗口是浏览器标签/窗口，**不会总在最前**；真正置顶浮窗需要 Electron 主进程能力，
  插件侧做不到。

## [0.3.4] — 2026-12-01

### Fixed
- **浮窗拖到右侧会被窗口裁掉。** 旧拖拽夹紧按 `innerWidth - 120` / `innerHeight - 80` 算，
  允许把大半个浮窗拖出应用窗口，超出部分自然看不见。现在按浮窗自身的四条边夹紧：无论怎么
  拖，整窗都留在视口内；窗口尺寸变化或重新打开时也会自动拉回可视区。
- **小窗口里画面放不下。** 画面高度改为随视口收缩（`max-height: calc(100vh - 190px)`，
  `object-fit: contain`），窗口再矮也能看到完整手机，代价是画面按比例缩小。
- 缩放后用 `object-fit: contain` 会留黑边，点击坐标改按实际画面区域反算，避免点偏。
- 标题栏双击可回到右下角默认位置。

## [0.3.3] — 2026-12-01

### Fixed
- **点击「打开镜像」后浮窗不出现。** `PhoneMirrorPanel` 先以 `open=false` 挂载，早退
  `if (!open) return null` 之后还留着 `toggleLock` 这个 `useCallback`；点开镜像时多跑一个
  hook，React 直接抛 `Rendered more hooks than during the previous render`，整个浮窗渲染
  失败，于是看不到画面。所有 hook 已移到早退之前。
- **文档纠正。** `shell.overlay` 在当前 app frame 里排在主区域之后且 `z-index:20`，本身就在
  面板页之上；0.3.1 里"浮层在 DOM 里排在主区域之前、会被盖住"的说法已过时。打开镜像仍会
  `selectPanel(null)`，但理由改成"回到会话、边看边聊"。

## [0.3.2] — 2026-12-01

### Fixed
- **Sidebar row could vanish on a bad startup.** The client half now beacons to the Host
  bridge the moment `apply` starts (`report.stage` = `start` → `locale` → `mounted`), so a
  missing entry can be told apart from "never loaded" without opening devtools. The
  `layout` service is read through `ctx.get('layout')` instead of `ctx.layout`, the sidebar
  label is resolved to a plain string up front, and the sidebar row is registered before the
  main view.
- **`/client-graph` (host side).** New diagnostic endpoint that reports whether this package
  is in the client-module graph, the chunk URL the renderer should request, and the status
  that URL answers with — enough to separate "not composed" from "composed but not served".

## [0.3.1] — 2026-12-01

### Fixed
- **`打开镜像` now returns to the conversation.** The floating window lives in
  `shell.overlay`, which the app frame renders *before* the main region in DOM order, so a
  full-bleed panel page painted over it. Opening the mirror now closes the panel
  (`layout.selectPanel(null)`) and the picture shows up over the chat, which is the whole
  point of streaming it.
- **Theme-aware surfaces.** The manager page and the floating window used made-up token
  names (`--dsw-alias-border`, `--dsw-alias-fg-muted`, `--dsw-alias-warning`) with dark
  literal fallbacks, so on a light theme the card rendered as a black block and the
  window chrome looked out of place. Everything now uses the real aliases
  (`label-primary/secondary/tertiary`, `border-l2/l3`, `bg-layer-1/2`, `brand-primary`,
  `state-warn-label`) with neutral fallbacks.

## [0.3.0] — 2026-12-01

### Added
- **Sidebar panel = device manager.** `手机镜像` now sits in the left sidebar (after
  `记忆系统`, before `更多`) and opens a management page: one row per phone with model,
  serial, connection state, input-ownership chip, and `打开镜像` / `关闭镜像` /
  `接管` / `禁止 agent` actions. Registered through `main` + `sidebar.panellist`, the
  same pattern the built-in schedule panel uses (`order: 40`).

### Changed
- **The picture stays floating.** Embedding the live surface in the main area made the
  conversation unusable while watching the phone, so the H.264 view remains the
  `shell.overlay` window; the page only opens/closes it. Both share `mirrorStore`, so
  switching device in either place switches both.

### Removed
- The self-positioned 📱 overlay entry (`MirrorEntryHost` / `PhoneMirrorEntry`) — the
  sidebar navigation list was the target all along.

## [0.2.3] — 2026-12-01

### Fixed
- **The top-left entry did not show up.** It was registered into
  `conversation.header.leading`, which this build renders only in some views; the entry
  vanished with it. The button now renders from `shell.overlay` and positions itself over
  the header's leading seat (`[data-conversation-header-leading]`), falling back to the
  window's top-left corner when that seat is absent.

### Added
- `POST /client-log` / `GET /client-log` on the bridge: the client half reports its
  version and slot-registration outcome once on load, so "is the plugin loaded at all?"
  can be answered with `curl 127.0.0.1:7799/client-log` instead of opening devtools.

## [0.2.2] — 2026-12-01

### Added
- **Top-left entry point.** A 📱 button in `conversation.header.leading` (before the
  session title) opens a device manager: per-device connection state and input-ownership
  chip, one-click open/close of the mirror, refresh, and a hint when no device is
  attached. This is also where multiple devices will be managed.
- **Real close button.** The panel header now has `×` (close, hides the panel) next to
  `–` (collapse to just the title bar), so the mirror can be dismissed without leaving
  the app.

### Fixed
- **Header buttons were dead.** `onHeaderPointerDown` captured the pointer for dragging
  even when the pointerdown landed on a button, select or input, so `–`/`×`/the device
  picker swallowed their clicks. Dragging now bails out for interactive targets.

## [0.2.1] — 2026-12-01

### Fixed
- **New subscribers got no key frame.** scrcpy only sends SPS/PPS + an IDR once when the
  stream opens, so anyone joining a running session received deltas only and the canvas
  stayed black for up to ~12s. The hub now tracks `lastKeyAt`: if the newest key frame is
  older than `KEY_FRESH_MS` (1500ms) the session is restarted to get a clean IDR, otherwise
  the cached key frame is replayed immediately.

### Added
- `phone_lock` tool plus the panel switch that blocks the agent from borrowing control
  (`CONTROL_LOCKED`); locking forces an agent lease back to the human.

## [0.2.0] — 2026-12-01

### Added
- H.264 video channel: scrcpy server 1.25 over `adb forward`, custom framing on `/stream`
  (`k`/`d` + length + pts + Annex-B), decoded with WebCodecs in the panel canvas.
- Assertion tools: `phone_find`, `phone_tap_text`, `phone_wait_for`,
  `phone_assert_visible`, `phone_wait_stable`.
- Input ownership lease: `phone_arm` / `phone_disarm` / `phone_control`, TTL release,
  panel takeover, HTTP 409 for human input while the agent holds the lease.

### Changed
- `/frame.png` PNG polling is now only a fallback for browsers without WebCodecs.

## [0.1.0] — 2026-11-30

### Added
- First skeleton: local bridge on `127.0.0.1:7799`, 8 tools, PNG screen mirroring in a
  `shell.overlay` picture-in-picture window.
