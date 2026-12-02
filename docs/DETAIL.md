# 设计说明

## 侧栏面板是怎么接进去的

DSH 的左侧导航不是固定列表，而是槽位订阅出来的：`sidebar` 包在启动时把
`ctx.slots.entriesOfSlot('sidebar.panellist')` 里所有条目按 `order` 排一遍，再逐行渲染图标和名字；
被用户取消固定的条目落进最后的「更多」菜单。所以"加一栏"= 往这个槽注册一个条目：

```js
// 侧栏那一行（图标 + 名字）
ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
  name: 'sidebar.panellist',
  id: 'phone-mirror',      // 也是 panel id
  order: 40,               // 插件 0 / 自动化任务 10 / 上下文洞察 20 / 记忆系统 30
  locale: 'phone-mirror',
  label: () => t('page.title'),
}, PhoneMirrorIcon))

// 点进去以后铺满主区域的内容
ctx.slots.inject('main', () => ctx.slots.register({
  name: 'main',
  key: 'phone-mirror',
  locale: 'phone-mirror',
}, PhoneMirrorPage))
```

两条约束值得记住：

1. **两个槽的 id 必须一致**：侧栏点击走 `ctx.layout.selectPanel(id)`，`main` 槽再按 `key` 把
   同一个 id 的内容挂出来。写错一个字符就是"点了没反应"。
2. **先注册 `main` 再注册侧栏项**：内置的 mnemon 插件就是这么嵌套的，否则侧栏可能先出现、
   点进去还是空的。

浮窗（`shell.overlay`）保留着，和面板共用同一个 `mirrorStore`：在面板里切设备，浮窗跟着切。

## 一、它解决什么

手机上跑着一个 App，agent 要"用"它——点按钮、填表单、看结果。同时人也想看见agent 到底在手机上点了什么。两个需求指向同一条数据通路，只是消费者不同：

- **人**：连续画面（越低延迟越好），可以接受 5–15fps 起步。
- **agent**：某一刻的**确定性快照**——控件树 + 必要时一张图；不需要视频流。

所以画面走 H.264 硬编码，而 agent 侧优先给结构化信息（控件树），截图只作为看渲染结果（Canvas/游戏/图表）的兜底。这条分工是刻意的：把视频塞给模型既慢又贵，而控件树通常只有几十行。

## 一点五、面板的三个位置

客户端插件占用三个 slot，共享同一份状态（模块级的 `mirrorStore`）：

| slot | 位置 | 作用 |
| --- | --- | --- |
| `sidebar.panellist`（id `phone-mirror`） | 左侧导航一行 | 📱 图标 + 「手机镜像」，点开管理页 |
| `main`（key `phone-mirror`） | 主区域整页 | **设备管理页**：列表、在线状态、输入归属、开/关镜像 |
| `shell.overlay`（id `phone-mirror`） | 右下角浮动窗口 | **画面本身**（H.264 canvas，可拖动 / 收起 / 关闭） |

当前 app frame 里 `shell.overlay` 排在主区域**之后**、且自身 `z-index: 20`，浮窗本来就在面板页之上；`打开镜像` 仍会 `layout.selectPanel(null)`，目的是切回会话，方便一边看手机一边聊。

这样分工的原因：如果画面铺在 `main` 里，切到面板就没法同时对话了。管理页只做「挑哪台、
开不开」，画面留在浮窗里，聊天区和画面可以并存。`serial` 存在共享 store 里，所以管理页点
另一台设备，浮窗立刻跟着切。

浮窗的 `–` 只把窗口收成标题条（`collapsed`），`×` 才真正隐藏（`mirrorOpen=false`）；
拖拽按浮窗自身四边夹紧，窗口缩放或收起/展开后会自动拉回可视区，标题栏双击回到右下角；
画面高度随视口收缩（`object-fit: contain`），小窗口里整机可见。都不影响 Host 侧采集——没有订阅者时 `createVideoHub` 会在 3 秒后自己停下。

除三个 slot 外，桥接服务还提供一个不依赖 DSH 壳的独立页面 `GET /mirror?serial=<设备>`
（`lib/mirror.html`，自包含）。`⤢` / `独立窗口` 按钮走 `POST /window/open`，宿主用
`lib/window.js` 按平台选择后端：macOS spawn `osascript -l JavaScript lib/window.jxa`，
开一个普通 AppKit 窗口（Titled + Closable + Miniaturizable + Resizable），里面用
`WKWebView` 加载 `/mirror?embed=1`；Windows spawn `lib/window-helper/DshMobileMirror.Window.exe`，
开一个普通 WinForms 窗口，里面用 WebView2 加载同一页面。因此窗口能拖到 DSH 之外、第二块屏，
位置会记住；窗口默认是普通层级，不置顶，DSH 退出后由心跳（30s）回收，关闭窗口即停止拉流。
窗口页的「置顶」通过 `POST /window/pin` 写 `<stateDir>/<serial>.pin`，helper 轮询后切换
AppKit 的 `setLevel(3/0)` 或 WinForms 的 `TopMost`；「贴右」通过
`POST /window/snap-right` 写 `.right` 标记，helper 把窗口移到当前屏幕工作区的右侧
（macOS `visibleFrame.maxX - width - 12`，Windows `WorkingArea.Right - width - 12`）并夹紧 y。

`/mirror` 的 H.264 默认在 Web Worker（`lib/mirror-worker.js`）里取流、拆 DSPM1、配置
`VideoDecoder` 并把帧转成 `ImageBitmap`，主线程只 `drawImage`；worker 加载/解码失败会自动
回退主线程路径，`?worker=0` 可强制回退。PNG 兜底仍由页面直接轮询 `/frame.png`。
`/mirror` 和浮窗共用 `/stream`、`/frame.png`、`/tap`、`/key`、`/control`；本机 HTTP 桥带 Origin
白名单（本机端口 + `dsh-app://app`），`/stream` 和 `/frame.png` 还拒绝 cross-site 读取。WebCodecs
不可用时同样退回 PNG 兜底。DSH 桌面主窗口的 `setWindowOpenHandler` 仍拒绝 `window.open`
内嵌新窗口并把 http(s) 交给系统浏览器，所以插件不再用 `window.open`；原生窗口的「置顶」
由各平台 helper 自己实现，不依赖 Electron 主进程。macOS 用系统自带 `osascript`，不需要编译
或另装 App；Windows helper 随包分发，依赖系统/Edge 自带的 WebView2 Runtime，缺失时降级为
Edge `--app` 窗口（无置顶/贴右，页面顶部提示安装）。Linux 目前没有原生窗口后端，
只能用浏览器打开 `/mirror`。

历史坑（保留备查）：最初把入口注册进 `conversation.header.leading`（契约上确实是"会话标题前的
全局导航"），但实测这版渲染里该位置不出现，于是退化成自绘浮层贴片——方向错了，用户要的是
侧栏导航项，最终改成上面的 panel + 管理页。

## 二、数据通路

```
┌──────────── DSH 主进程（Host 插件）──────────────────┐
│  index.js  ──注册 17 个工具──▶ agent                 │
│     │                                                │
│  lib/server.js  ←127.0.0.1:7799→                     │
│     │  GET /stream  (DSPM1 分帧：k/d/h + Annex-B)     │
│     │  GET /frame.png /mirror /uitree /health /control │
│     │  POST /tap /swipe /key /type /control         │
│     │  POST /window/open → helper → WebView2/WKWebView │
│  lib/video.js  ──scrcpy server + adb forward──▶ 手机 │
│  lib/adb.js    ──adb 子进程──▶ 手机                  │
│  lib/control.js ──输入归属租约（agent ↔ 真人）       │
└──────────────────────────────────────────────────────┘
          ▲
          │ fetch('/stream') → WebCodecs VideoDecoder → <canvas>
          │
┌─────────┴──────── DSH 渲染进程（client.js）──────────┐
│  shell.overlay 画中画：解码、点击、返回键、接管按钮  │
└──────────────────────────────────────────────────────┘
```

### 视频链路（0.2.0）

1. `lib/video.js` 把 `vendor/scrcpy-server-1.25.jar` push 到 `/data/local/tmp/`（**server 启动后会自删 jar**，所以每次开流前 md5 比对重推）。
2. `adb shell "CLASSPATH=... app_process / com.genymobile.scrcpy.Server 1.25 tunnel_forward=true control=true max_size=<画质预设长边> max_fps=<预设帧率> bit_rate=<预设码率>"`。
3. `adb forward tcp:0 localabstract:scrcpy` 拿动态端口。**注意**：adb forward 会在设备端还没 listen 时先接受连接再立刻关掉，所以"连上"不等于"通道好了"——必须等到 server 吐出的第 1 个字节（探活 dummy）。
4. 线上格式（1.25）：`1B dummy + 64B 设备名 + 2B 宽 + 2B 高`，随后每包 `8B pts/flags + 4B 长度 + Annex-B`。bit63 是 config 包（SPS/PPS），bit62 是 key 帧。config 缓存起来跟下一个 key 帧一起下发（`k` record），否则解码器拿不到参数集会全黑。
5. Host 侧再包一层：`DSPM1\n` 魔数 + 每条 `1B 类型 + 4B 长度 + 8B pts + 数据`，浏览器侧一次解析同一套格式。
6. 面板侧 `codecStringFromKeyChunk()` 从 SPS 里读 profile/constraints/level 拼 `avc1.PPCCLL`——写死 `avc1.42E01E` 在不同机型上会直接 `NotSupportedError`。
7. 静态画面编码器按需出帧（3–9fps），滑动/动画时 18–30fps（实测 6 秒滑动解出 111 帧 ≈ 18.5fps）；没有 WebCodecs 的浏览器退回 `/frame.png` PNG 轮询。
8. **新订阅者拿不到关键帧**是个隐蔽坑：scrcpy 只在开流时发一次 SPS/PPS + IDR，之后全是 delta。所以 hub 记录 `lastKeyAt`：关键帧超过 `KEY_FRESH_MS=1500` 才有人连进来，就主动重开会话换一条带 IDR 的干净流；关键帧还新鲜则直接把缓存的那条补发过去，画面秒出。

面板与 Host 之间没有走 `ctx.connection` 的 Remote RPC，因为那需要生成 descriptor（codegen 流程），骨架阶段成本过高。改用一个只监听 `127.0.0.1` 的小 HTTP 服务，好处是 `<img>` 天然支持流式渲染和浏览器缓存，坏处见下一节。

### 已知风险：mixed content

DSH 页面如果是 `https://`，浏览器会拦掉 `http://127.0.0.1` 的图片和 fetch。骨架里检测到 `location.protocol === 'https:'` 会直接提示。**迁移路径**：把这个服务换成 `ctx.connection` 的精确路由（`/api` 桥），画面改走 blob URL 或 canvas 绘制，二者都不受 mixed content 限制。

## 三、为什么是这套 Android 技术栈

| 方案 | 是否需要 root | 备注 |
| --- | --- | --- |
| `adb exec-out screencap -p` | 否 | 本骨架。每帧 PNG 编码 + 传输 + 解码，1080×2400 大约 200KB–1MB，所以 ≤5fps |
| scrcpy（`app_process` 起 server，MediaProjection/SurfaceControl 抓帧 → H.264） | 否 | 官方指标 35–70ms、30–120fps；客户端可用纯 TS 的 `@yume-chan/adb` + `@yume-chan/adb-scrcpy` |
| root 后直接读 framebuffer | 是 | 不采用 |

输入注入全部走 adb `input`（`tamper`/`keyevent`），不需要任何设备端 App。代价有两个：

1. `input text` 只认 ASCII（空格要转义成 `%s`）。中文要靠设备装 ADBKeyboard，或者 `inject-text` 之外的剪贴板方案。骨架选择**报错而不是静默丢字**。
2. `FLAG_SECURE` 窗口截出来是全黑，无 root 无解。`phone_screenshot` 会区分"不是 PNG"这种情况并给出 `SCREENSHOT_INVALID`。

## 四、agent 侧的取舍

- **先树后图**：`phone_ui_tree` 返回 `{text, desc, id, cls, clickable, scrollable, bounds}`，默认最多 200 个节点并标记 `truncated`。1080×2400 的 PNG 对模型约 1.5–3k tokens，控件树通常几十到几百 token。
- **坐标要有来源**：`phone_tap` 的 x/y 应该来自 bounds 中心点，而不是模型凭视觉估算。所以 `phone_ui_tree` 里直接给 `bounds: {x, y, width, height}`。
- **断言式工具**（0.2.0 已实现）：`phone_wait_for`、`phone_assert_visible`、`phone_wait_stable`、`phone_find`、`phone_tap_text`。"点完等结果"变成一次工具调用，而不是模型回合轮询或固定 sleep。
- **输入归属租约**（0.2.0 已实现）：见下一节。

## 五、输入归属租约（为什么需要它）

手机只有一块屏、一套输入。人和 agent 同时点，轻则互相打断，重则在真实 App 里点错（转账、发送、删除）。所以把"谁在操作"做成一个**显式的、会过期的租约**，而不是靠礼仪：

| 状态 | 谁能输入 | 怎么切换 |
| --- | --- | --- |
| `human`（默认） | 真人 | agent 调 `phone_arm` |
| `agent` | agent | TTL 到期自动回 `human`；`phone_disarm` 主动交还；真人在面板点「接管」立刻抢回 |

- `lib/control.js` 是唯一状态源，Host 内部所有工具和 HTTP 入口都过它：agent 侧 `assertAgent`，面板侧 `assertHuman`。
- 面板点击被拒时返回 **HTTP 409 `CONTROL_AGENT_OWNED`**，而不是静默失效——用户能看见"为什么我点不动"。
- TTL 默认 120s、上限 30min：宁可让 agent 到期续租，也不要让一次崩溃把手机永久锁死。
- `note` 字段会显示在面板上（"agent 正在操作 · 帮你回一条微信 · 剩余 87s"），人知道它在干嘛才敢把手机交出去。

## 六、roadmap

1. ~~**M1 scrcpy 管道**~~（0.2.0 已完成）：真机 30fps / ~70ms；静止画面降到 3–9fps。
2. ~~**M3 断言与会话锁**~~（0.2.0 已完成）。
3. **M2 通道迁移**：`ctx.connection` 精确路由替换 localhost http，解决 https mixed content；顺带支持多窗口/多设备。
4. **M4 录屏与回放**：把一段操作存成 webm，供 review。
5. **M5 scrcpy control 通道**（0.4.3 已实现）：`control=true`，视频连上后在同一 `localabstract:scrcpy` 上开第二条 socket 发触摸/按键消息；`/tap`、`/swipe`、`/key` 带 `space:"video"` 时走控制通道，scrcpy 不可用时回退 `adb shell input`。
6. **M6 输入权限探测**（0.4.4 已实现）：`createVideoHub` 启动 scrcpy 后用
   `adb shell input keyevent 0` 探测 shell 注入权限；被拒绝时缓存 2 秒，`GET /input/status`
   返回 `blocked:true`，`space:"video"` 的输入请求返回 412 `INPUT_FORBIDDEN`，`/mirror`
   顶部显示开启「USB 调试（安全设置）」的提示。允许的结果缓存 5 分钟。
6. **iOS**（0.9.0 已实现外部 sidecar 路径）：宿主只做代理；CoreDevice/DisplayService 由用户单独安装的
   `pymobiledevice3` + `PyAV` sidecar 提供（GPL，不随 MIT 包分发），要求 iOS 27+。`/ios` 页面用
   WebCodecs 解 HEVC，触控走 sidecar 的 HID 接口；没有内置音频/键盘/无线。