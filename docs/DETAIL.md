# 设计说明

## 一、它解决什么

手机上跑着一个 App，agent 要"用"它——点按钮、填表单、看结果。同时人也想看见agent 到底在手机上点了什么。两个需求指向同一条数据通路，只是消费者不同：

- **人**：连续画面（越低延迟越好），可以接受 5–15fps 起步。
- **agent**：某一刻的**确定性快照**——控件树 + 必要时一张图；不需要视频流。

所以画面走 H.264 硬编码，而 agent 侧优先给结构化信息（控件树），截图只作为看渲染结果（Canvas/游戏/图表）的兜底。这条分工是刻意的：把视频塞给模型既慢又贵，而控件树通常只有几十行。

## 一点五、面板的两个位置

客户端插件占用两个 slot，共享同一份状态（模块级的 `mirrorStore`）：

| slot | 位置 | 作用 |
| --- | --- | --- |
| `shell.overlay`（id `phone-mirror-entry`） | `position: fixed` 贴在会话标题左侧座位上 | 📱 入口 + 设备管理浮层 |
| `shell.overlay`（id `phone-mirror`） | 右下角浮动窗口 | 镜像窗口本身（可拖动、收起、关闭） |

入口**没有**注册进 `conversation.header.leading`：契约上它确实是"会话标题前的一块
全局导航"（`kind: 'single'`、`scope: 'root'`、不传 props），但实测这版渲染里那个位置
不会出现，注册进去等于把按钮藏起来。现在改成自己测量
`[data-conversation-header-leading]` 的 `getBoundingClientRect()` 再 `position: fixed`
贴上去，拿不到座位就退回窗口左上角。`shell.leading` 也不行——它只在 `drawer` 模式或
darwin 折叠侧栏时挂载。

镜像窗口的 `–` 只把窗口收成标题条（`collapsed`），`×` 才真正隐藏（`mirrorOpen=false`）；
两者都不影响 Host 侧的采集——没有订阅者时 `createVideoHub` 会在 3 秒后自己停下。

## 二、数据通路

```
┌──────────── DSH 主进程（Host 插件）──────────────────┐
│  index.js  ──注册 17 个工具──▶ agent                 │
│     │                                                │
│  lib/server.js  ←127.0.0.1:7799→                     │
│     │  GET /stream  (DSPM1 分帧：k/d + Annex-B)      │
│     │  GET /frame.png /uitree /health /control       │
│     │  POST /tap /swipe /key /type /control          │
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
2. `adb shell "CLASSPATH=... app_process / com.genymobile.scrcpy.Server 1.25 tunnel_forward=true control=false max_size=720 max_fps=30 bit_rate=8000000"`。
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
5. **M5 scrcpy control 通道**：现在 `control=false`，输入走 `adb shell input`；打开 scrcpy 的 control socket 后可以支持多点触控、拖拽、物理键透传，延迟更低。
6. **iOS**：另一条路（WebDriverAgent 需要开发者签名，7 天重签；`pymobiledevice3` 在 iOS 17+ 需要 Developer Mode + `tunneld`），成本约 Android 的 5–10 倍。