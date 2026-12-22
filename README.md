# Codex Token Meter

用独立的 Windows 悬浮气泡查看 Codex 任务的 token 用量和任务平均速率。

**0.9.1 · 透明玻璃**  拖动时气泡直接跟随指针。右键可开启「桌面折射（本地采样边缘）」，展开、收起和中途反向时，玻璃边缘都会跟随背景变化。透明度保持不变。

![原生气泡收起与展开](docs/assets/liquid-glass-preview.png)

上图使用合成日志和示例背景，展示关闭桌面采样时的离屏渲染。

![网页用量面板](docs/assets/panel-liquid-glass.png)

<details>
<summary>查看展开数据来源后的窄屏布局</summary>

![窄屏用量面板与数据来源](docs/assets/panel-liquid-glass-details.png)

</details>

## 安装为 Codex 插件

需要 Windows、Node.js 22 或更新版本及支持插件命令的 Codex 客户端。当前已在 Codex CLI 0.177.4 验证。

~~~powershell
codex plugin marketplace add https://github.com/Axxxz-h/codex-token-meter.git --ref main
codex plugin add codex-token-meter@codex-token-meter-marketplace
~~~

安装后完全退出并重新打开 Codex，插件内置的本地 MCP 启动器会在 Codex 加载插件时自动显示独立原生气泡；无需每次再发启动提示。同一个 CODEX_HOME 下的多个会话和插件宿主共用这个气泡，数据跟随最近更新的本机会话日志。它没有读取前台标签页标识：单纯点击一个没有新日志的会话不会立即改变数据源。

本地源码或发布包也能安装：将第一条命令的 GitHub 地址替换为项目的绝对目录，再执行第二条命令。发布 ZIP 需要先解压；插件市场目录位于项目的 .agents/plugins/marketplace.json。

这是由插件内 MCP 生命周期入口启动的 Codex 插件，不会向 Codex 主程序注入界面。最后一个使用它的插件宿主退出后，气泡经过短暂交接宽限再关闭。首次启动会用系统自带编译器生成气泡程序；若插件缓存只读，可能需要允许写入该插件的 dist 目录。

发布包仍需要 Node.js；包含预编译的 Windows 气泡程序，并不是不依赖 Node.js 的独立安装程序。

## 立即试用

需要 Node.js 22 或更新版本。日常使用直接双击项目根目录的 start-bubble.cmd，也可以在 PowerShell 中运行：

~~~powershell
.\start-bubble.cmd
~~~

这会打开独立的原生 Windows 气泡。首次启动会用系统自带的 .NET Framework 编译器生成程序；之后可直接启动已有程序。气泡默认靠近屏幕右下角并置顶，拖动可移动，点击可展开详情，右键可切换置顶或退出。退出时会停止它自己启动的数据服务。

从 Codex 任务中启动时优先使用 CODEX_THREAD_ID。正常双击启动时如果没有该环境变量，会选择当时最新的会话并固定跟踪。请在展开的详情或悬停提示中核对会话标识。

固定跟踪某个会话时，给启动命令加上 --thread 和会话 UUID；指定本地日志文件则使用 --session-file。后台数据服务也保留独立启动方式，便于调试：

~~~powershell
node src/cli.mjs --latest
~~~

也支持 --thread 指定会话 UUID、--file 指定 rollout JSONL 文件、--port 0 自动选用空闲端口，以及 --json 输出机器可读的启动链接。按 Ctrl+C 停止服务。

网页面板保留为可选调试入口，已按 Liquid Glass 设计系统重做：单张 WebGL2 画布绘制极光背景、真实玻璃折射、霜化模糊、色散、fresnel 边缘光与指针高光；不支持 WebGL2 时自动回退到 CSS 玻璃。独立气泡由 WPF 窗口程序绘制，使用同一个本机只读数据接口。

## 当前功能

- 只读跟踪本机 Codex rollout 文件，按任务边界重置计数。
- 每秒刷新面板，通过 SSE 接收本地服务的数据。
- 展示输入＋输出任务平均速率、输出任务平均速率、累计计数、任务状态及数据更新时间。
- 识别重复记录、乱序记录、计数重置与不完整历史。
- 只监听 127.0.0.1；状态接口需要本次启动生成的随机本地访问参数。
- 不保存、显示或返回提示词、回复正文和完整会话日志。

**限制：本机日志只提供请求阶段的用量快照，没有逐 token 连续计数。面板明确显示“暂无实时计数”，不会将任务平均速率冒充即时生成速度。**

## 气泡操作

- 默认仅显示状态点、输出任务均速和输入＋输出任务均速。
- 将指针移到气泡上，边缘反光随指针移动。按压时气泡略微收紧，松开后回弹。两个均速数字在数据变化时分别轻微放大。
- 点击顶部区域展开或收起，右下角保持固定。展开后蓝色表示输入，青色表示输出。缓存输入已经计入输入总数。
- 没有可用计数时不显示占比，过期或不完整的快照会显示提示。
- 支持连续切换，空格或回车展开/收起，Escape 收起。
- 启动时遵循 Windows 减少动画和高对比度设置：关闭弹簧、呼吸与脉冲，只保留静态画面。
- 拖动顶部可移动气泡。
- 右键菜单可切换置顶、桌面折射或退出。桌面采样默认关闭，仅在手动启用后读取气泡外沿窄带，设置会在本机保留。详见 [本地数据说明](PRIVACY.md)。

## 自动启动

v0.6.0 使用一个共享启动器协调同一 CODEX_HOME 下的所有自动启动宿主。连接代表使用权，切换会话不再反复创建窗口；关闭单个宿主也不会关掉其它会话正在使用的气泡。最后一个连接离开后等待约两秒，气泡正常关闭并清理数据服务。正常交接期间的新宿主会复用窗口；关闭已经开始时会等旧窗口退出后再开新窗口。原生单实例锁还会阻止异常重启时的新旧窗口重叠。

本地源码更新后，先将市场指向这个项目目录，再重新安装插件。将下方路径替换为你的源码或已解压发布包的目录：

~~~powershell
codex plugin remove codex-token-meter@codex-token-meter-marketplace
codex plugin marketplace remove codex-token-meter-marketplace
codex plugin marketplace add "C:\path\to\codex-token-meter"
codex plugin add codex-token-meter@codex-token-meter-marketplace
~~~

随后完全退出并重新打开 Codex。已经运行的 0.5.x 气泡请先右键退出；旧进程没有新版本的单实例协调能力，安装更新不会改写旧进程。

v0.5.1 修复 Windows 上插件启动目录无效的问题。旧格式插件不会替换启动参数中的路径占位符，因此启动入口直接根据 CODEX_HOME（默认 ~/.codex）定位已安装缓存。已用 Codex 0.178.0-alpha.5 隔离安装并确认 MCP 握手成功。

从本地市场更新旧版后，需要先移除再安装插件，最后完全退出并重新打开 Codex：

~~~powershell
codex plugin remove codex-token-meter@codex-token-meter-marketplace
codex plugin add codex-token-meter@codex-token-meter-marketplace
~~~


自动启动依赖 Codex 加载插件 MCP；应用刚打开、尚未加载插件时不能保证出现。若你的 Codex 版本未自动启用插件 MCP 服务，可在插件设置中启用它并重载 Codex。

## Liquid Glass 视觉实现

参考[设计分享](https://x.com/lwssfxhj/status/2129778624073228309/photo/1)和 [Liquid Glass UI](https://liquidglass.onemorethink.dev/docs) 的卡片、弹簧和指针交互。项目沿用 WPF 和原生 WebGL2，无需安装前端框架。

### Windows 气泡

- 气泡只保留一块圆角玻璃，底色固定为 #1AFFFFFF（约 10.2% 不透明度）。悬停、按压和展开都不改变底色。普通明暗主题只调整前景色，系统高对比度模式使用系统指定的背景和文字颜色。
- 支持像素着色器 3.0 时，native/Rim.hlsl 沿圆角法线分开计算红、绿、蓝三个通道的偏移。开启桌面折射后，native/EdgeSampler.cs 在后台通过 GDI 裁剪区域采样气泡外沿约 12 个逻辑像素内的窄带，只在内部约 6 个逻辑像素的边缘显示折射。中央保持透明，不模糊。未开启或采样失败时使用程序生成的光带。
- 系统不支持硬件着色器或无法编译时会回退到静态纹理，桌面采样选项不可用。高对比度模式隐藏玻璃装饰。诊断命令 --check 不采样桌面。
- native/Bubble.cs 根据指针的屏幕坐标移动窗口，避免 Windows 用矩形轮廓预览整个透明窗口。开合时窗口固定，箭头、详情和玻璃共用一个弹簧进度，连续操作保留当前速度。动画稳定后解除渲染帧回调。
- 开启桌面折射后，气泡移动或改变尺寸会触发采样。两次采样的开始时间至少相隔 16 毫秒，上一轮尚未完成时只保留最新请求。纹理按展开尺寸预留空间，开合时只更新用到的区域。

### 网页面板

public/glass.js 在同一张 WebGL2 画布中绘制背景纹理与各个玻璃表面。卡片通过偏移采样、模糊和边缘光处理背景，顶部胶囊加入色散。指针移动、布局变化和数值脉冲会唤醒渲染，弹簧稳定后停止绘制。WebGL2 不可用或上下文丢失时使用 CSS 背景模糊。

点击“数据来源”或使用键盘展开会话和任务信息。过期、日志解析异常等警告在收起时仍可见。

## 统计口径

| 指标 | 定义 |
| --- | --- |
| 输出任务平均 tokens/s | 当前任务已记录的输出 token 数除以任务已运行时间 |
| 输入＋输出 tokens/s | 当前任务累计输入与输出 token 数之和除以任务已运行时间 |
| 逐 token 生成速率 | 当前日志数据源不支持，显示“暂无实时计数” |

缓存输入不会重复相加。输出是否包含推理 token，以实际数据源提供的字段和语义为准。生成速率和包含工具执行时间的任务吞吐量将明确区分。

## 验证范围与后续工作

已用合成日志执行自动化测试，并用本机真实 rollout 验证计数读取。测试不需要连接模型 API；可执行：

~~~powershell
npm.cmd test
npm.cmd run check
~~~

目前仍需验证：

1. 目标电脑的多屏缩放、拖动和原生窗口视觉效果。
2. 后续是否有可靠的逐 token 连续数据源。
3. 不同 Codex 桌面版本的插件选择器与权限体验。

已有观察：当前开发环境的 Codex CLI 提供 app-server 协议工具，当前聊天也提供打开 Codex 内部面板的能力。这两点尚不能证明可分发插件能接入桌面任务或扩展原生状态栏。

## 设计文件

[原型设计与验收标准](docs/superpowers/specs/2026-12-14-codex-token-meter-design.md)

## 开发顺序

- [x] 确认目标平台为 Codex 桌面版。
- [x] 确认同时展示输出速率与输入＋输出速率。
- [x] 根据用户后续确认，改用独立原生悬浮气泡。
- [x] 整理初始设计。
- [x] 评审设计并制定实现计划。
- [x] 验证本机日志中的任务与用量数据来源。
- [x] 实现原型、测试统计口径并验证真实日志。
- [x] 验证原生窗口构建、数据渲染和配套服务退出。
- [ ] 在目标桌面实测气泡的拖动与视觉效果。
- [x] 完成插件入口、市场清单及安装说明。
- [x] 在独立配置目录验证 Codex 插件安装，避免修改用户配置。
- [ ] GitHub 发布与远程安装验证（取决于发布账户登录）。

## 发布与校验

执行 npm.cmd run package 会在 release 目录生成 Windows 插件 ZIP、SHA-256 校验文件和包内容清单。运行时文件及本机会话不会进入发布包。

仓库提供 Windows 自动化测试和标签发布工作流。推送 v0.9.1 标签后，GitHub Actions 会重新执行测试、构建 ZIP 并创建带下载附件的 GitHub Release。

详细限制与数据处理见 [PRIVACY.md](PRIVACY.md)，版本说明见 [发布说明](docs/releases/v0.9.1.md)。

## 项目范围

第一版只关注当前任务和本地展示。历史分析、费用估算、多账号统计和云端采集不在第一版范围内。
