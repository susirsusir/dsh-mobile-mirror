# iPhone 投屏（实验性）

iPhone 的画面不能像 Android 那样用 adb 抓。Apple 的 CoreDevice `DisplayService`
走一套私有协议，宿主侧需要 `pymobiledevice3` 和 `PyAV`。本插件**不把这段代码打进
MIT 包**，而是把它当成一个独立的 sidecar 进程：

```
DSH host（本插件，MIT） ──HTTP──> ios_bridge.py（外部 sidecar，GPL）
                                     │
                                     ├─ CoreDevice / DisplayService（HEVC）
                                     └─ HID 触控/按键
```

这样插件本身仍然可以按 MIT 分发；sidecar 由用户单独安装，许可证与升级路径都和插件解耦。

## 前置条件

- **iOS 27 及以上**。更早的 iOS 没有 CoreDevice 实时显示流，无法投屏。
- iPhone 用 USB 连接，已解锁并「信任此电脑」。
- iPhone 已打开「开发者模式」（设置 → 隐私与安全性 → 开发者模式）。
- 电脑侧：
  - macOS：系统自带 `usbmuxd`。
  - Windows：安装 Apple Devices 或 iTunes（提供 Apple Mobile Device Service）。
  - Linux：安装 `usbmuxd`。
- Python 3.11+，并安装：

  ```bash
  python3 -m venv ~/.dsh/phone-mirror-ios-venv
  ~/.dsh/phone-mirror-ios-venv/bin/pip install pymobiledevice3 av
  ```

## 安装 sidecar

sidecar 是 `liyuhan7/dsh-phone-mirror` 里的
[`bridge/ios_bridge.py`](https://github.com/liyuhan7/dsh-phone-mirror/blob/main/bridge/ios_bridge.py)
（GPL-3.0-or-later，单独分发，不随本插件打包）。把它放到：

```
~/.dsh/phone-mirror/ios-bridge/ios_bridge.py
```

也可以放任意位置，然后在插件配置里填 `iosBridge`；Python 解释器用 `iosPython` 指定：

```yaml
iosBridge: /Users/you/.dsh/phone-mirror/ios-bridge/ios_bridge.py
iosPython: /Users/you/.dsh/phone-mirror-ios-venv/bin/python
```

或者用环境变量 `PHONE_MIRROR_IOS_BRIDGE` / `PHONE_MIRROR_IOS_PYTHON`。

## 使用

1. 插上 iPhone，解锁并信任电脑。
2. 打开侧栏「手机镜像」→ 设备页会出现 **iPhone** 分区；点「iPhone 窗口」。
3. 首次连接会花几十秒挂载开发者镜像；页面显示「正在启动 iOS 投屏…」属于正常。
4. 窗口里可以点击、拖动；底部有主屏、多任务、音量、电源、旋转。

也可以直接打开：

```
http://127.0.0.1:7799/ios?serial=<UDID>
```

## 能力与限制

已实现：

- USB 连接、HEVC 实时画面（WebCodecs `VideoDecoder`）
- 触控：点按、拖动、长按；滚轮映射为滚动
- 主屏 / 多任务 / 音量 / 电源 / 旋转
- macOS JXA 与 Windows WebView2 原生窗口（复用 `/window/open` 的 `platform:"ios"`）

暂不支持：

- **音频**（sidecar 有 AAC-ELD，本插件第一版不接）
- 键盘/文本输入（HID keymap 尚未接入）
- 无线连接与配对（需要 sidecar 的 `pair-wireless`，本版只开 USB）
- Windows 上的 HEVC 解码取决于 WebView2/系统是否安装 HEVC 视频扩展；缺解码器时页面会明确提示，
  不会假装成黑屏。macOS WKWebView 由系统 VideoToolbox 解码，通常可用。
- 当前验证环境只有一台 **iOS 18.2** 的 iPhone，低于 iOS 27，因此只验证到“版本不满足/未信任”等提示；真实 HEVC 出画与触控仍需 iOS 27+ 真机。协议按 sidecar 的公开接口实现。

## 故障排查

| 现象/提示 | 处理 |
| --- | --- |
| 「未安装 iOS 投屏 sidecar」 | 按上面的路径放 `ios_bridge.py`，或配置 `iosBridge` |
| 「iPhone 尚未信任这台电脑」 | 解锁手机，点「信任」，再重新连接 |
| 「iPhone 没有开启开发者模式」 | 设置 → 隐私与安全性 → 开发者模式，打开后重启手机 |
| 「需要 iOS 27 及以上」 | 当前 iPhone 系统过低，CoreDevice 实时投屏不可用 |
| 「开发者镜像没有挂载成功」 | 保持解锁、重插 USB；首次连接可能需几十秒 |
| 「没有找到可用的 iPhone」 | 检查 USB 线、解锁/信任，确认 Apple Mobile Device Service / usbmuxd 正常 |
| 「Apple Mobile Device Service / usbmuxd 没有响应」 | 重启对应服务或重新插拔 USB |
| 「sidecar 的 Python 环境不完整」 | 用 Python 3.11+ 安装 `pymobiledevice3` 和 `PyAV`，并用 `iosPython` 指向它 |
| 「启动 iOS 投屏超时」 | 保持 iPhone 解锁，重插 USB，确认信任弹窗；首次挂载开发者镜像可能较慢 |
| 「当前 WebView 没有 WebCodecs」 | 用系统原生窗口，不要用旧浏览器打开 `/ios` |
| 「HEVC 解码失败」 | Windows 安装 HEVC 视频扩展，或改用 macOS 原生窗口 |
| 没有 iPhone 分区 | 确认 Apple Mobile Device Service / usbmuxd 正常，`ls /var/run/usbmuxd`（macOS） |
