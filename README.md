# Codex Token Meter

用独立的 Windows 悬浮气泡查看 Codex 任务的 token 用量和任务平均速率。

**版本 0.7.1：保持无色透明的原生气泡，质感更通透，动效更快更顺。** 0.7.0 引入 WebGL2 面板与弹簧动效；0.7.1 放大原生气泡的边缘光、外发光与交互反馈，并把动画改到渲染帧驱动。

![Liquid Glass 原生气泡在明暗示例背景上的收起与展开效果](docs/assets/liquid-glass-preview.png)

预览由 0.7.1 的实际 WPF 界面（2 倍渲染）和合成用量日志生成，示例背景用于检查透明度与文字可读性。

网页调试面板（0.7.0 WebGL2 玻璃引擎，实时数据下的首屏与下方卡片）：

![网页调试面板首屏](docs/assets/panel-liquid-glass.png)

![网页调试面板的计数与数据来源卡片](docs/assets/panel-liquid-glass-details.png)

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
- 无色透明玻璃：左上偏亮的白色液态渐变与局部中性白阅读层，深色数字；更强的白色镜面边缘、叠层白色外发光、内阴影、底部白色 caustic，以及随指针旋转的白色边缘光弧。
- 悬停时整体膨胀约 2.6%/4.5%、外发光与镜面高光同步变亮；按下再叠加一次按压膨胀。数据变化时对应数字放大并亮起一次高光脉冲，运行中状态点呼吸。
- 展开和收起由阻尼弹簧驱动并保持右下角锚定，动画由 WPF 渲染帧（vsync）驱动、使用真实帧间隔，约 0.2 秒内到位；外壳不再使用位图模糊或阴影特效，逐帧渲染更轻。
- 支持连续切换，空格或回车展开/收起，Escape 收起。
- 启动时遵循 Windows 减少动画和高对比度设置：关闭弹簧、呼吸与脉冲，只保留静态画面。
- 拖动气泡可移动；点击展开累计计数、会话和数据说明。
- 右键菜单可切换置顶或退出，关闭时只清理该气泡自己启动的服务。
- 数据过期或不完整时显示警示状态，不把旧快照当作连续生成计数。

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

参考 [原帖](https://x.com/Lovislexus/status/2131295853247881457) 所链接的 [GlassCard](https://liquidglass.onemorethink.dev/docs/card) 与 [GlassPopover](https://liquidglass.onemorethink.dev/docs/popover)，将玻璃边缘、透光层次和展开动效应用到 WPF 原生窗口。

此处是原生视觉适配：使用透明混合、渐变和阴影，没有引入 React/WebGL 工具包，也没有采集屏幕。边缘色散由分层渐变模拟。WPF 透明窗口没有桌面背景的真实模糊或像素折射，背景轮廓仍清晰可见。高光仅响应鼠标移动，静止时不持续绘制动画。

0.6.0 去掉蓝绿底色，主体改成低透明度的无色外壳，文字区域保留中性白色阅读底层，让深灰数字在明暗背景都清晰。色散集中在细窄边缘，避免整片玻璃染色。该阅读层是透明度和小字号可读性之间的取舍。

0.7.0 按同一套算法重写了网页调试面板：public/glass.js 是零依赖的 WebGL2 引擎，先在带 mipmap 的纹理里画极光背景，再对每个 [data-glass] 元素单独绘制玻璃（磨砂卡片用径向折射 + 多次采样霜化，胶囊用边缘折射 + 色散），并叠加 fresnel 边缘光、内外阴影带、顶部反光、caustic、指针高光与脉冲。动效沿用参考库的弹簧常量（悬停 17/0.42 与 12/0.34，按下 16/0.6，脉冲 4.2/0.85），prefers-reduced-motion 时只画静态帧，标签页隐藏时暂停重绘。原生气泡也换成同一组弹簧常量，并加入指针方向旋转的 rim 光弧、内阴影、caustic 层、数值脉冲和状态点呼吸；WPF 仍无法对桌面背景做真实模糊或折射。

0.7.1 按反馈继续打磨原生气泡的质感与手感：保持无色透明（白色液态渐变外壳、中性白阅读层、深色数字），加强白色镜面边缘、四层叠色模拟的白色外发光、内阴影、底部 caustic、随指针旋转的 rim 光弧与更大的镜面高光；悬停/按压膨胀、光晕亮度和数字脉冲都加大幅度。动效改由 CompositionTarget.Rendering 逐帧驱动，去掉位图模糊和投影特效，弹簧频率提高到 20–32 rad/s 并提前收敛，展开收起与悬停反馈明显更快更顺。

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

仓库提供 Windows 自动化测试和标签发布工作流。推送 v0.7.1 标签后，GitHub Actions 会重新执行测试、构建 ZIP 并创建带下载附件的 GitHub Release。

详细限制与数据处理见 [PRIVACY.md](PRIVACY.md)，版本说明见 [发布说明](docs/releases/v0.7.1.md)。

## 项目范围

第一版只关注当前任务和本地展示。历史分析、费用估算、多账号统计和云端采集不在第一版范围内。
