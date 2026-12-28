# TrackNothing 原生客户端工作区

状态：**开发验证阶段，不是正式可分发版本**。三端共用同一个 mihomo 内核（`core/`）和同一套策略：Hysteria2 → REALITY → XHTTP → WireGuard 自动降级（与订阅相同）、节点综合评分、智能分流 / 全局、隐藏诊断日志。Windows 托盘、Mac 菜单栏可一键连接 / 断开和切换路由；Android 有下拉快捷开关；iPhone / Mac 有「快捷指令」连接 / 断开。真机联网尚未验收。CI 不自动发布开发产物。

统一入口：`npm run clients:doctor` 检查本机工具；`npm run clients:build -- android` / `apple` / `windows` 构建后台、两个网页端与指定客户端；不指定平台构建全部。此命令**不部署服务器、不上传安装包**。正式一键联合发布尚未完成，不能把一次开发构建当成正式发布。

| 目录 | 平台 | 技术与职责 |
| --- | --- | --- |
| `core/` | 全平台 | Go + mihomo 共用内核：Android AAR、Apple `TunnelCore.xcframework`（gomobile），Windows `veilbird-core.exe`（子进程，标准输入输出通信，App 退出即停止） |
| `android/` | Android | Kotlin 原生 UI、VpnService + 内嵌内核、前台连接服务、快捷开关磁贴、Android Keystore 身份签名与加密会话 |
| `apple/` | iPhone、iPad、Mac | SwiftUI 共享界面和 Swift Package；独立 iOS/macOS App；iOS 隧道是 Packet Tunnel 扩展，Mac 隧道是系统扩展（Developer ID 直接下载只能用这种形式，以 root 运行，登录凭据由 App 启动隧道时交给它），内核在隧道里运行；Mac 为固定大小小窗口 + 菜单栏图标 |
| `windows/` | Windows x64/ARM64 | .NET 10 WPF 固定大小小窗口 + 托盘图标、DPAPI 用户级密钥保护；内核自建 wintun 虚拟网卡和路由，App 以管理员身份启动；关闭窗口留在托盘；Inno Setup 安装到 Program Files |
| `contracts/` | 全平台 | 设备身份、连接授权和发布清单约定；不将订阅或证书数量当作设备数 |

详细设计见 [客户端架构](../docs/architecture/04-clients.md)。跨端共享接口语义与测试向量，不强行共享系统 VPN 实现。

## 客户端界面

三端统一采用暖白背景、白色圆角卡片、深墨色文字与青绿色主操作：背景 `#F8F6EE`，正文 `#182731`，强调 `#007A64`，浅色选中态 `#E2F7F0`。Apple 使用相近的原生颜色值。主按钮最小高度约 52–56，布局随系统字号换行，内容可滚动；大屏限制阅读宽度，底部固定「连接 / 节点 / 我的」。

连接页保留一个主要连接操作；节点支持搜索、选中反馈与无匹配提示，选择后回到连接页；账号将身份、用量和授权设备分组，解除授权需要确认。

验证记录：Android APK、iOS 模拟器与 macOS 构建通过，iOS 登录页已检查中/英/俄模拟器实图。Windows 已使用 .NET 10 SDK 交叉编译通过，仍需在 Windows 真机验收键盘操作、缩放与实际布局。Android 真机视觉与三端登录后全流程仍需测试环境验收。

## 语言与文案

Portal、Console 和三类原生客户端支持中文、英文、俄语，默认跟随系统，登录前即可手动切换。不使用在线翻译服务。原生文案统一维护于 `locales/messages.json`，通过 `npm run i18n:generate` 生成平台标准资源；`npm run i18n:check` 检查缺失翻译、占位符与生成结果。资源 ID 保持稳定，显示语言与设备身份/协议状态分离。完整规则见[产品国际化约定](../docs/architecture/04-clients.md#产品国际化约定)。

## 开发构建命令

- Android：JDK 17+、Android SDK 35、Gradle 8.14.5；`cd clients/android && ./gradlew :app:assembleDebug`。完整 wrapper 已加入并固定发行包 SHA-256。`VEILBIRD_API_ORIGIN` 在构建时内置服务地址；未设置的开发包需要填写 HTTPS 地址。APK 位于 `app/build/outputs/apk/debug/app-debug.apk`，仅用于测试。
- Apple：完整 Xcode、XcodeGen、Go（版本见 `core/go.mod`）；执行 `bash clients/apple/scripts/build.sh ios` 或 `macos`，脚本先用 `core/build-apple.sh` 生成 `TunnelCore.xcframework`（内核未变时跳过）。iOS 使用模拟器 ad-hoc 签名；macOS 未签名。这些开发产物不能用于真机 VPN 验收或正式分发。
- Windows：Windows + .NET 10 SDK；`pwsh clients/windows/build.ps1 -Runtime win-x64`，ARM64 使用 `win-arm64`。需要 Go（版本见 `core/go.mod`）：先交叉编译 `veilbird-core.exe`，再生成自包含 ZIP；加 `-Version -Build -Installer` 生成安装程序 `TrackNothing-<版本>-<构建号>-<runtime>-setup.exe`（未做代码签名，首次运行 SmartScreen 会提示）。
- GitHub Actions：手动运行 `Client build check`。三平台独立构建，只上传开发 artifacts，不创建公开 Release。

## 用户下载与正式发布

发布记录保存在数据库 `client_releases`，在控制台「客户端 → 客户端发布」管理。门户下载、固定下载链接和客户端更新检查都读取这里；旧的 `VEILBIRD_CLIENT_RELEASES_JSON` 仍作为只读清单合并展示。

流程（一步步操作见 [RELEASING.md](RELEASING.md)）：

1. 改版本：编辑 `clients/version.json` 的 `version`（三端共用的对外版本号）。构建号由 CI 运行序号提供，更新检查只比较构建号。
2. 推送标签 `client-v<version>`（或手动运行 Actions「Client release」）：CI 构建签名的 Android prod APK 和 Windows x64/arm64 安装程序，安装包始终保存为该次运行的 Artifacts，可下载后在控制台上传；配置了 `VEILBIRD_RELEASE_API` 和 `VEILBIRD_RELEASE_TOKEN` 时 CI 直接上传并**发布到测试版**。所需变量和密钥列在 `.github/workflows/client-release.yml` 顶部；本地存储和 S3 都支持。
3. 在控制台「客户端发布」先给测试版设置灰度比例（1–100%，默认 100），再点「晋升正式版」；已安装的客户端按安装随机 ID 分桶，只有落在比例内的才会收到更新提示，匿名的固定下载链接始终给全量正式版。确认没问题后把比例调到 100%。
4. 需要强制升级时设置最低构建号（只能指向全量发布的正式版）。

本地手动发布同样可用：`VEILBIRD_RELEASE_API=https://api.example.com VEILBIRD_RELEASE_TOKEN=… npm run release:client -- --platform android --version 1.2.0 --build 12 --min-os "Android 8.0" --file app-release.apk --publish`。`--file` 在 S3 模式下通过预签名 URL 直传对象存储，默认本地存储下分块上传到 Controller 数据卷；也可以用 `--url` 登记已经托管在别处的 HTTPS 地址，或在控制台手动登记。

Controller 下载一次安装包，记录**实际**的 SHA-256 和大小，不采信上传方提供的值。构建号对同一平台/架构不可重复。

发布令牌只能上传、登记草稿和发布到测试版（beta）；晋升正式版、灰度、撤回、最低版本和公告只能在控制台操作。

| 接口 | 用途 |
| --- | --- |
| `/download/{platform}[/{arch}]` | 固定下载链接，302 到最新已发布的正式版（`?channel=beta` 取测试版）；门户和 API 域名都可用 |
| `GET /api/v1/client-releases/latest?platform=&arch=&build=&channel=&installation=` | 客户端更新检查：`latest`、`updateAvailable`、`mandatory`、`minBuild`、`announcement`、`contactUrl`（灰度按 `installation` 分桶；`contactUrl` 是控制台 → 站点里填的管理员联系方式，没填为空） |
| `GET /api/v1/client-releases` | 门户下载列表 |
| `POST /api/v1/admin/client-releases`、`…/uploads`、`…/{id}` | 登记草稿、申请上传 URL、publish / promote / rollout / withdraw / delete |
| `PUT /api/v1/admin/client-policy` | 设置平台最低构建号和客户端公告 |
| `POST /api/v2/native/diagnostics` | 客户端上报连接失败代码（不含密钥、地址或流量），控制台汇总近 7 天，保留 30 天 |

**版本上报与强制升级**：三端每个请求都带 `X-Veilbird-Client: <platform>/<version>+<build>`。设置最低构建号后，低于该构建号（或不带此请求头）的客户端在登录和连接时收到 `426 CLIENT_UPDATE_REQUIRED`（附带 `minBuild` 和 `downloadPath`）。最低构建号必须有已发布的正式版满足，撤回版本时也会检查，避免用户无版本可升。默认不限制。

**客户端内更新**：Android prod 包启动时检查更新，下载后校验 SHA-256 和包名，交给系统安装器（系统同时校验签名一致，用户确认一次）；必须升级时隐藏连接按钮。dev 包（`com.veilbird.client.dev`）不自更新。iOS / macOS / Windows 显示新版本提示并打开 App Store 或固定下载链接；Windows 下载新安装程序覆盖安装即可升级；macOS Sparkle 和 Windows 静默安装尚未实现。

Android 构建：`prod` / `dev` 两个 flavor；发布签名只从环境变量读取（`VEILBIRD_ANDROID_KEYSTORE`、`…_KEYSTORE_PASSWORD`、`…_KEY_ALIAS`、`…_KEY_PASSWORD`），`VEILBIRD_BUILD_NUMBER` 决定 versionCode。签名密钥丢失后已安装用户无法升级，务必离线备份。

清单校验不能代替二进制签名验证。iPhone / iPad 只登记 App Store / TestFlight 链接。

## 服务端试点与上线门槛

1. 备份后运行 `npm run db:migrate`，增加 native 会话、签名挑战、授权设备与租约表。
2. 所有正常账号都能用客户端登录连接（订阅照常可用），设备数上限来自账号的套餐（后台「套餐」，留空为不限），客户端登录和单节点配置合计计数，订阅不占设备（同时在线的地方另行统计，见 `server/online-clients.ts`）；`VEILBIRD_NATIVE_ACCESS_ENABLED=0` 可整体关闭客户端。
3. 升级测试节点 Agent 至 2.10.0，确认 `northstar-native-expiry.timer` 正常，心跳报告 `nativeLeaseEnforcement:1`；旧 Agent 不参与原生节点选择。保持服务器时间同步。
4. 后台账号「访问详情」里的套餐决定有效期、流量和设备上限（「更换套餐」直接换，「增加权益」用于续期和赠送）；选「仅 TrackNothing」会停用该账号的订阅和第三方配置（只对未曾导出配置的账号开放，旧账号尚无安全迁移流程）。
5. 真机测试首次系统权限、实际出口 IP、IPv4/IPv6/DNS 防泄漏、锁屏后台续租、网络切换、断网恢复、撤销/停用/到期、Agent 停止与重启、跨端并发额度及安装升级卸载。普通终端重装会被视为新身份；当前实现不提供抗 root/管理员复制私钥的硬件证明。

当前租约 300 秒、客户端约 90 秒续租；通过设备签名及权益校验的连接/续租把会话滑动延长 `VEILBIRD_NATIVE_SESSION_DAYS` 天（默认 30），闲置超过该天数才需重新登录；Agent 2.10 起续租只通过任务轮询下发截止时间，不再触发整节点重配。撤销后等待旧租约截止加 20 秒才释放名额，不能承诺“即时全网下线”。节点先安装内核 UTC 截止时间规则，再启用 peer；即使 Agent/watchdog 卡住，内核仍阻断过期流量。独立 watchdog 负责清理 live peer 和持久化配置，重启先恢复防火墙再拉起隧道。只有已经使用原生租约的节点启用这组规则，legacy-only 节点不改变防火墙。修改节点规则、回拨系统时间等不在保证边界内；必须完成 Linux 真机故障注入后才能制定 SLA。启用原生访问的节点不要回退旧 Agent：旧版本新增的 peer 会被保留的默认拒绝规则阻断。

未完成的发布门槛：Windows 代码签名、Apple 生产签名、Apple Developer 团队/描述文件、生产 API 地址、真机端到端验收、自动发布与回滚、第三方许可证随包核验。现有开发包不可进入门户 stable 下载列表。

Android 发布签名 APK/AAB；macOS Developer ID 签名、公证后分发 DMG/PKG；Windows 对可执行文件和安装包签名。iPhone/iPad 默认走 TestFlight 或 App Store，不把普通 IPA 下载链接当作面向所有用户的安装入口。

发布项示例（仅格式示例，URL 与摘要必须替换，不是现成下载包）：

```json
{
  "platform": "android", "arch": "universal", "channel": "stable",
  "version": "1.0.0", "build": 100, "status": "published",
  "distribution": "direct", "url": "https://downloads.example.com/veilbird-1.0.0.apk",
  "sha256": "替换为真实文件的64位十六进制SHA256", "sizeBytes": 12345678,
  "minOs": "Android 8.0", "publishedAt": "2026-10-06T00:00:00Z"
}
```

`platform`: android / ios / macos / windows（iPad 使用 ios）；`arch`: arm64 / x64 / universal；iOS 必须 universal + app-store（stable）或 testflight（beta）。完整字段和白名单在 `shared/client-releases.ts`。未发布时显示“尚未发布”，不会生成假链接。
