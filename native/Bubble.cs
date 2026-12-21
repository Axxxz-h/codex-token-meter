using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;
using System.Windows.Threading;
using IOPath = System.IO.Path;

namespace CodexTokenMeter
{
    internal sealed class Options
    {
        public string Thread;
        public string SessionFile;
        public bool Latest;
        public bool FollowLatest;
        public bool Check;
        public bool HostStdin;
        public string SingletonKey;
        public int ParentProcessId;

        public static Options Parse(string[] args)
        {
            Options result = new Options();
            for (int index = 0; index < args.Length; index++)
            {
                string value = args[index];
                if (value == "--check") result.Check = true;
                else if (value == "--host-stdin") result.HostStdin = true;
                else if (value == "--singleton")
                {
                    if (++index >= args.Length || String.IsNullOrWhiteSpace(args[index]))
                        throw new ArgumentException("缺少自动气泡单实例标识。");
                    result.SingletonKey = args[index];
                }
                else if (value == "--latest") result.Latest = true;
                else if (value == "--follow-latest") result.FollowLatest = true;
                else if (value == "--parent-pid")
                {
                    if (++index >= args.Length || !Int32.TryParse(args[index], out result.ParentProcessId) ||
                        result.ParentProcessId <= 0)
                        throw new ArgumentException("自动启动父进程标识无效。");
                }
                else if (value == "--thread" || value == "--session-file" || value == "--file")
                {
                    if (++index >= args.Length) throw new ArgumentException("缺少会话参数。");
                    if (value == "--thread") result.Thread = args[index];
                    else result.SessionFile = IOPath.GetFullPath(args[index]);
                }
                else throw new ArgumentException("无法识别的参数：" + value);
            }
            int selections = (result.Thread != null ? 1 : 0) +
                (result.SessionFile != null ? 1 : 0) + (result.Latest ? 1 : 0) +
                (result.FollowLatest ? 1 : 0);
            if (selections > 1) throw new ArgumentException("会话、文件和最新会话跟踪方式只能选择一种。");
            if (selections == 0)
            {
                result.Thread = Environment.GetEnvironmentVariable("CODEX_THREAD_ID");
                result.Latest = String.IsNullOrEmpty(result.Thread);
            }
            return result;
        }
    }

    internal sealed class BubbleInstanceLock : IDisposable
    {
        private Mutex mutex;
        private bool acquired;

        public BubbleInstanceLock(string key)
        {
            if (String.IsNullOrEmpty(key)) return;
            string identity;
            using (WindowsIdentity user = WindowsIdentity.GetCurrent())
                identity = user.User.Value;
            string name;
            using (SHA256 hash = SHA256.Create())
                name = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(identity + ":" + key)))
                    .Replace("-", "");
            mutex = new Mutex(false, @"Local\CodexTokenMeter." + name);
            try
            {
                try { acquired = mutex.WaitOne(15000); }
                catch (AbandonedMutexException) { acquired = true; }
                if (!acquired) throw new TimeoutException("已有气泡正在运行，未重复打开窗口。");
            }
            catch { Dispose(); throw; }
        }

        public void Dispose()
        {
            if (mutex == null) return;
            if (acquired) { mutex.ReleaseMutex(); acquired = false; }
            mutex.Dispose();
            mutex = null;
        }
    }

    internal sealed class BubbleController : IDisposable
    {
        // Damped spring: the same integrator the Liquid Glass kit uses for hover, press and pulse.
        private sealed class Spring
        {
            public double X;
            public double V;
            public Spring(double value) { X = value; }
            public void Set(double value) { X = value; V = 0; }
            public bool Step(double target, double omega, double zeta, double dt)
            {
                // Long frames during resize must not destabilize the stiff pointer spring.
                int steps = Math.Max(1, (int)Math.Ceiling(dt * 90));
                double h = dt / steps;
                for (int i = 0; i < steps; i++)
                {
                    double accel = omega * omega * (target - X) - 2.0 * zeta * omega * V;
                    V += accel * h;
                    X += V * h;
                }
                // Snap early: the last 0.02px is invisible and only stretches the animation tail.
                double tolerance = Math.Max(0.02, Math.Abs(target) * 0.0005);
                if (Math.Abs(target - X) < tolerance && Math.Abs(V) < 0.4) { X = target; V = 0; return false; }
                return true;
            }
        }

        private readonly Options options;
        private readonly string root;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();
        private Process backend;
        private Process parentProcess;
        private HttpClient client;
        private DispatcherTimer timer;
        private Task<string> pending;
        private string stateUrl;
        private int backendPort;
        private bool expanded;
        private bool disposed;
        private Dictionary<string, object> last;
        public Window Window { get; private set; }

        private Glass glass;
        private readonly Spring lightX = new Spring(24), lightY = new Spring(0);
        private readonly Spring winW = new Spring(280), winH = new Spring(92);
        private readonly Spring hoverX = new Spring(0), hoverY = new Spring(0), press = new Spring(0);
        private readonly Spring outputBump = new Spring(0), totalBump = new Spring(0);
        private readonly Spring chevron = new Spring(0);
        private readonly Spring detailsFade = new Spring(0), detailsLift = new Spring(0);
        private bool motionHooked;
        private TimeSpan lastRender = TimeSpan.MinValue;
        private IntPtr hwnd;
        private double dpiScale = 1.0;
        private Border shell;
        private ScaleTransform shellScale;
        private RotateTransform chevronRotate;
        private TranslateTransform detailsShift;
        private Ellipse statusDot;
        private ScaleTransform statusDotScale;
        private double targetWidth = 280, targetHeight = 92, anchorRight, anchorBottom;
        private double pointerX = 0.5, pointerY = 0.15;
        private bool pointerInside, pointerDown, breathing;
        private string lastOutputRate, lastTotalRate;

        public BubbleController(Options settings)
        {
            options = settings;
            root = IOPath.GetFullPath(IOPath.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
            json.MaxJsonLength = 65536;
        }

        private T Control<T>(string name) where T : class
        {
            T result = Window.FindName(name) as T;
            if (result == null) throw new InvalidOperationException("界面控件缺失：" + name);
            return result;
        }

        private static object Value(Dictionary<string, object> sample, string name)
        {
            object value;
            return sample != null && sample.TryGetValue(name, out value) ? value : null;
        }

        private static string Text(Dictionary<string, object> sample, string name)
        {
            return Convert.ToString(Value(sample, name), CultureInfo.InvariantCulture);
        }

        private static bool Flag(Dictionary<string, object> sample, string name)
        {
            return Object.Equals(Value(sample, name), true);
        }

        private static string Rate(object value)
        {
            if (value == null) return "—";
            double number = Convert.ToDouble(value, CultureInfo.InvariantCulture);
            if (Double.IsNaN(number) || Double.IsInfinity(number) || number < 0) return "—";
            if (number >= 1000000) return (number / 1000000).ToString("0.0", CultureInfo.InvariantCulture) + "m";
            if (number >= 1000) return (number / 1000).ToString("0.0", CultureInfo.InvariantCulture) + "k";
            if (number > 0 && number < 0.1) return "<0.1";
            return number.ToString("0.0", CultureInfo.InvariantCulture);
        }

        private static string Quote(string value)
        {
            StringBuilder result = new StringBuilder("\"");
            int slashes = 0;
            foreach (char character in value)
            {
                if (character == '\\') { slashes++; continue; }
                if (character == '"') result.Append('\\', slashes * 2 + 1).Append('"');
                else result.Append('\\', slashes).Append(character);
                slashes = 0;
            }
            return result.Append('\\', slashes * 2).Append('"').ToString();
        }

        public void Initialize()
        {
            using (Stream resource = Assembly.GetExecutingAssembly()
                .GetManifestResourceStream("CodexTokenMeter.Bubble.xaml"))
            {
                if (resource == null) throw new InvalidOperationException("原生气泡界面资源缺失。");
                Window = (Window)XamlReader.Load(resource);
            }
            Window.Left = SystemParameters.WorkArea.Right - Window.Width - 20;
            Window.Top = SystemParameters.WorkArea.Bottom - Window.Height - 20;
            winW.Set(Window.Width);
            winH.Set(Window.Height);
            anchorRight = Window.Left + Window.Width;
            anchorBottom = Window.Top + Window.Height;
            CacheLayers();
            glass = new Glass(Window, shell);
            if (options.ParentProcessId > 0)
            {
                try { parentProcess = Process.GetProcessById(options.ParentProcessId); }
                catch (ArgumentException) { throw new InvalidOperationException("Codex 已结束，本次自动启动已取消。"); }
            }
            string node = Environment.GetEnvironmentVariable("CODEX_TOKEN_METER_NODE");
            if (String.IsNullOrEmpty(node)) node = "node.exe";
            List<string> arguments = new List<string> {
                IOPath.Combine(root, "src", "cli.mjs"), "--port", "0", "--json"
            };
            if (!String.IsNullOrEmpty(options.Thread))
            {
                arguments.Add("--thread"); arguments.Add(options.Thread);
            }
            else if (options.SessionFile != null)
            {
                arguments.Add("--file"); arguments.Add(options.SessionFile);
            }
            else if (options.FollowLatest) arguments.Add("--follow-latest");
            else arguments.Add("--latest");
            List<string> quoted = arguments.ConvertAll<string>(Quote);
            ProcessStartInfo start = new ProcessStartInfo(node, String.Join(" ", quoted.ToArray()));
            start.WorkingDirectory = root;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            backend = new Process();
            backend.StartInfo = start;
            if (!backend.Start()) throw new InvalidOperationException("无法启动本地用量服务。");
            Task<string> errors = backend.StandardError.ReadToEndAsync();
            Task<string> readyTask = backend.StandardOutput.ReadLineAsync();
            if (!readyTask.Wait(10000)) throw new TimeoutException("本地用量服务启动超时。");
            string readyLine = readyTask.Result;
            if (String.IsNullOrEmpty(readyLine))
            {
                string error = backend.HasExited ? errors.GetAwaiter().GetResult() : "";
                throw new InvalidOperationException("本地服务未能启动。请检查 Node.js 和会话参数。\n" + error);
            }
            Dictionary<string, object> ready = json.Deserialize<Dictionary<string, object>>(readyLine);
            Uri uri;
            if (Text(ready, "type") != "ready" ||
                !Uri.TryCreate(Text(ready, "url"), UriKind.Absolute, out uri) ||
                uri.Scheme != "http" || uri.Host != "127.0.0.1" || uri.AbsolutePath != "/" ||
                !uri.Query.StartsWith("?token=", StringComparison.Ordinal))
                throw new InvalidOperationException("本地服务返回的启动信息无效。");
            backendPort = uri.Port;
            stateUrl = uri.GetLeftPart(UriPartial.Authority) + "/api/state" + uri.Query;
            HttpClientHandler handler = new HttpClientHandler();
            handler.UseProxy = false;
            client = new HttpClient(handler);
            client.Timeout = TimeSpan.FromSeconds(3);
            UpdateView(client.GetStringAsync(stateUrl).GetAwaiter().GetResult());
            ConfigureInteractions();
        }

        private void UpdateView(string content)
        {
            last = json.Deserialize<Dictionary<string, object>>(content);
            Dictionary<string, object> source = Value(last, "source") as Dictionary<string, object>;
            TextBlock outputRate = Control<TextBlock>("OutputRate");
            TextBlock totalRate = Control<TextBlock>("TotalRate");
            string outputText = Rate(Value(last, "averageOutputTokensPerSecond"));
            string totalText = Rate(Value(last, "averageTotalTokensPerSecond"));
            outputRate.Text = outputText;
            totalRate.Text = totalText;
            if (lastOutputRate != null && lastOutputRate != outputText) PulseAt(outputRate);
            if (lastTotalRate != null && lastTotalRate != totalText) PulseAt(totalRate);
            lastOutputRate = outputText;
            lastTotalRate = totalText;
            Control<TextBlock>("InputCount").Text = Flag(last, "hasUsage")
                ? Convert.ToDouble(Value(last, "inputTokens")).ToString("N0", CultureInfo.InvariantCulture) : "—";
            Control<TextBlock>("OutputCount").Text = Flag(last, "hasUsage")
                ? Convert.ToDouble(Value(last, "outputTokens")).ToString("N0", CultureInfo.InvariantCulture) : "—";
            double input = Convert.ToDouble(Value(last, "inputTokens"));
            double output = Convert.ToDouble(Value(last, "outputTokens"));
            Grid bar = Control<Grid>("UsageBar");
            bool usage = Flag(last, "hasUsage");
            bar.Visibility = usage && input + output > 0 ? Visibility.Visible : Visibility.Hidden;
            bar.ColumnDefinitions[0].Width = new GridLength(Math.Max(0, input), GridUnitType.Star);
            bar.ColumnDefinitions[1].Width = new GridLength(Math.Max(0, output), GridUnitType.Star);
            Control<TextBlock>("TokenTotal").Text = usage
                ? (input + output).ToString("N0", CultureInfo.InvariantCulture) + " tokens" : "";
            long seconds = Math.Max(0, (long)Convert.ToDouble(Value(last, "elapsedSeconds")));
            Control<TextBlock>("Elapsed").Text = (seconds / 60).ToString() + ":" + (seconds % 60).ToString("D2");
            Dictionary<string, string> labels = new Dictionary<string, string> {
                {"waiting", "等待任务"}, {"running", "运行中"}, {"completed", "已完成"},
                {"cancelled", "已取消"}, {"failed", "任务失败"}
            };
            string status = Text(last, "status");
            string caption = labels.ContainsKey(status) ? labels[status] : "等待任务";
            Control<TextBlock>("TaskStatus").Text = caption;
            string color = status == "running" ? "#00BA80" : "#568DC9";
            if (Flag(last, "stale") || Flag(last, "partial") || Text(source, "status") != "watching")
                color = "#E59A2F";
            if (status == "failed") color = "#E95858";
            Control<Ellipse>("StatusDot").Fill = (Brush)new BrushConverter().ConvertFromString(color);
            UpdateBreathing(status);
            string thread = Text(last, "threadId");
            string threadLabel = String.IsNullOrEmpty(thread) ? "等待会话元数据" : "会话 " + thread;
            Control<TextBlock>("ThreadLabel").Text = threadLabel;
            Control<TextBlock>("ThreadLabel").ToolTip = thread;
            string note = "请求快照 · 逐 token 计数暂无数据";
            if (Flag(last, "stale")) note = "等待新快照；当前为已记录用量的任务均速。";
            if (Flag(last, "partial")) note = "历史计数不完整；仅显示可核实的用量。";
            if (Text(source, "selection") == "latest") note += " 启动时自动选定最新会话。";
            if (Text(source, "selection") == "follow-latest") note += " 自动跟随最近活动会话。";
            Control<TextBlock>("DataNote").Text = note;
            Control<Grid>("Header").ToolTip = caption + " · " + threadLabel +
                "\n拖动移动；点击展开；右键置顶或退出。\n" + note;
        }

        private bool Animate
        {
            get { return !options.Check && SystemParameters.ClientAreaAnimation && !SystemParameters.HighContrast; }
        }

        private void CacheLayers()
        {
            shell = Control<Border>("Shell");
            shellScale = shell.RenderTransform as ScaleTransform;
            chevronRotate = Control<System.Windows.Shapes.Path>("Chevron").RenderTransform as RotateTransform;
            detailsShift = Control<StackPanel>("Details").RenderTransform as TranslateTransform;
            statusDot = Control<Ellipse>("StatusDot");
            statusDotScale = statusDot.RenderTransform as ScaleTransform;
        }

        private static double Clamp01(double value)
        {
            return value < 0 ? 0 : (value > 1 ? 1 : value);
        }

        // Frames are driven by the WPF render loop (vsync aligned) instead of a 16 ms timer, so the
        // window never queues extra frames and each step uses the real elapsed time.
        private void EnsureMotion()
        {
            if (!Animate || motionHooked) return;
            motionHooked = true;
            lastRender = TimeSpan.MinValue;
            CompositionTarget.Rendering += OnRendering;
        }

        private void StopMotionHook()
        {
            if (!motionHooked) return;
            motionHooked = false;
            CompositionTarget.Rendering -= OnRendering;
        }

        private void OnRendering(object sender, EventArgs e)
        {
            if (!Animate) { StopMotionHook(); return; }
            double dt = 1.0 / 60.0;
            RenderingEventArgs args = e as RenderingEventArgs;
            if (args != null)
            {
                if (lastRender == TimeSpan.MinValue) lastRender = args.RenderingTime;
                double seconds = (args.RenderingTime - lastRender).TotalSeconds;
                if (seconds <= 0.0005) return;
                lastRender = args.RenderingTime;
                dt = Math.Min(seconds, 1.0 / 20.0);
            }
            if (!StepMotion(dt)) StopMotionHook();
        }

        private bool OverShell
        {
            get
            {
                return shell.ActualWidth > 0 && pointerX >= 0 && pointerX <= 1 && pointerY >= 0 && pointerY <= 1;
            }
        }

        private bool StepMotion(double dt)
        {
            bool moving = false;
            double oldWidth = winW.X, oldHeight = winH.X;
            moving |= winW.Step(targetWidth, 19, 0.92, dt);
            moving |= winH.Step(targetHeight, 19, 0.92, dt);
            if (moving || winW.X != oldWidth || winH.X != oldHeight) ApplyGeometry();
            bool over = pointerInside && OverShell;
            moving |= hoverX.Step(over ? 1 : 0, 18, 0.72, dt);
            moving |= hoverY.Step(over ? 1 : 0, 15, 0.7, dt);
            moving |= press.Step(pointerDown && over ? 1 : 0, 24, 0.8, dt);
            moving |= lightX.Step(over ? pointerX * 100 : 24, 24, 0.94, dt);
            moving |= lightY.Step(over ? pointerY * 100 : 0, 24, 0.94, dt);
            moving |= UpdatePulse("OutputRate", outputBump, dt);
            moving |= UpdatePulse("TotalRate", totalBump, dt);
            moving |= chevron.Step(expanded ? 180 : 0, 18, 0.85, dt);
            moving |= detailsFade.Step(expanded ? 1 : 0, 19, 0.95, dt);
            moving |= detailsLift.Step(expanded ? 0 : 1, 17, 0.9, dt);

            double sx = hoverX.X - press.X * 1.9;
            double sy = hoverY.X - press.X * 1.8;
            if (shellScale != null)
            {
                shellScale.ScaleX = 1.0 + 0.018 * sx;
                shellScale.ScaleY = 1.0 + 0.032 * sy;
            }
            if (chevronRotate != null) chevronRotate.Angle = chevron.X;
            glass.Illuminate(lightX.X / 100, lightY.X / 100, Clamp01(hoverX.X), Clamp01(press.X));
            StackPanel details = Control<StackPanel>("Details");
            details.Opacity = Clamp01(detailsFade.X);
            if (!expanded && detailsFade.X == 0) details.Visibility = Visibility.Collapsed;
            if (detailsShift != null) detailsShift.Y = 10.0 * detailsLift.X;

            return moving;
        }

        private void ApplyGeometry()
        {
            double w = Math.Max(120.0, winW.X), h = Math.Max(60.0, winH.X);
            EnsureNativeWindow();
            if (hwnd != IntPtr.Zero)
            {
                // Move and resize the layered window in one Win32 call. Sizes and anchors are rounded
                // in device pixels, so the opposite corner stays pinned on every single frame instead
                // of waiting for WPF's deferred Left/Top/Width/Height sync (which jumps in bursts).
                int widthPx = (int)Math.Round(w * dpiScale);
                int heightPx = (int)Math.Round(h * dpiScale);
                int leftPx = (int)Math.Round(anchorRight * dpiScale) - widthPx;
                int topPx = (int)Math.Round(anchorBottom * dpiScale) - heightPx;
                int minLeft = (int)Math.Round(SystemParameters.VirtualScreenLeft * dpiScale);
                int minTop = (int)Math.Round(SystemParameters.VirtualScreenTop * dpiScale);
                if (leftPx < minLeft) leftPx = minLeft;
                if (topPx < minTop) topPx = minTop;
                SetWindowPos(hwnd, IntPtr.Zero, leftPx, topPx, widthPx, heightPx,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
                return;
            }
            double left = Math.Max(SystemParameters.VirtualScreenLeft, anchorRight - w);
            double top = Math.Max(SystemParameters.VirtualScreenTop, anchorBottom - h);
            if (Math.Abs(Window.Width - w) > 0.01) Window.Width = w;
            if (Math.Abs(Window.Height - h) > 0.01) Window.Height = h;
            if (Math.Abs(Window.Left - left) > 0.01) Window.Left = left;
            if (Math.Abs(Window.Top - top) > 0.01) Window.Top = top;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeRect { public int Left, Top, Right, Bottom; }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out NativeRect rect);

        private const uint SWP_NOZORDER = 0x0004, SWP_NOACTIVATE = 0x0010, SWP_NOOWNERZORDER = 0x0200;

        private void EnsureNativeWindow()
        {
            if (hwnd != IntPtr.Zero || !Window.IsLoaded) return;
            IntPtr handle = new WindowInteropHelper(Window).Handle;
            if (handle == IntPtr.Zero) return;
            HwndSource source = HwndSource.FromHwnd(handle);
            if (source != null && source.CompositionTarget != null)
                dpiScale = source.CompositionTarget.TransformToDevice.M11;
            if (dpiScale <= 0) dpiScale = 1.0;
            hwnd = handle;
        }

        private NativeRect CurrentRect()
        {
            EnsureNativeWindow();
            NativeRect rect;
            if (hwnd != IntPtr.Zero && GetWindowRect(hwnd, out rect)) return rect;
            rect.Left = (int)Math.Round(Window.Left * dpiScale);
            rect.Top = (int)Math.Round(Window.Top * dpiScale);
            rect.Right = (int)Math.Round((Window.Left + Window.Width) * dpiScale);
            rect.Bottom = (int)Math.Round((Window.Top + Window.Height) * dpiScale);
            return rect;
        }

        private void CaptureAnchors()
        {
            NativeRect rect = CurrentRect();
            anchorRight = rect.Right / dpiScale;
            anchorBottom = rect.Bottom / dpiScale;
        }

        // A fresh value nudges the number itself: the spring is kicked by velocity, so the
        // bump eases in over ~0.1 s and decays smoothly instead of popping on at full strength.
        private void PulseAt(FrameworkElement element)
        {
            if (!Animate || shell == null || shell.ActualWidth <= 0 || shell.ActualHeight <= 0) return;
            Spring bump = element.Name == "TotalRate" ? totalBump : outputBump;
            bump.Set(0);
            bump.V = 9.9;
            EnsureMotion();
        }

        private bool UpdatePulse(string name, Spring bump, double dt)
        {
            if (bump.X == 0 && bump.V == 0) return false;
            bool moving = bump.Step(0, 9, 0.65, dt);
            ScaleTransform scale = (ScaleTransform)Control<TextBlock>(name).RenderTransform;
            scale.ScaleX = scale.ScaleY = 1 + 0.09 * Math.Max(0, bump.X);
            return moving;
        }

        private void UpdateBreathing(string status)
        {
            bool running = status == "running" && Animate;
            if (breathing == running) return;
            breathing = running;
            if (statusDot == null) return;
            statusDot.BeginAnimation(UIElement.OpacityProperty, null);
            if (statusDotScale != null)
            {
                statusDotScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
                statusDotScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            }
            if (!running)
            {
                statusDot.Opacity = 1;
                if (statusDotScale != null) statusDotScale.ScaleX = statusDotScale.ScaleY = 1;
                return;
            }
            DoubleAnimation breathe = new DoubleAnimation(0.55, 1.0, TimeSpan.FromMilliseconds(950))
            {
                AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever
            };
            DoubleAnimation grow = new DoubleAnimation(1.0, 1.3, TimeSpan.FromMilliseconds(950))
            {
                AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever
            };
            statusDot.BeginAnimation(UIElement.OpacityProperty, breathe);
            if (statusDotScale != null)
            {
                statusDotScale.BeginAnimation(ScaleTransform.ScaleXProperty, grow);
                statusDotScale.BeginAnimation(ScaleTransform.ScaleYProperty, grow);
            }
        }

        private void ToggleDetails()
        {
            expanded = !expanded;
            CaptureAnchors();
            targetWidth = expanded ? 312 : 280;
            targetHeight = expanded ? 272 : 92;
            StackPanel details = Control<StackPanel>("Details");
            System.Windows.Automation.AutomationProperties.SetName(Control<Grid>("Header"),
                expanded ? "Token 均速，按空格或回车收起详情" : "Token 均速，按空格或回车展开详情");
            if (!Animate)
            {
                details.Visibility = expanded ? Visibility.Visible : Visibility.Collapsed;
                details.Opacity = 1;
                if (detailsShift != null) detailsShift.Y = 0;
                if (chevronRotate != null) chevronRotate.Angle = expanded ? 180 : 0;
                winW.Set(targetWidth);
                winH.Set(targetHeight);
                ApplyGeometry();
                return;
            }
            if (expanded && details.Visibility != Visibility.Visible)
            {
                details.Opacity = 0;
                details.Visibility = Visibility.Visible;
                detailsLift.Set(1);
            }
            EnsureMotion();
        }

        private void ConfigureInteractions()
        {
            ContextMenu menu = new ContextMenu();
            MenuItem pin = new MenuItem { Header = "保持置顶", IsCheckable = true, IsChecked = true };
            pin.Click += delegate { Window.Topmost = pin.IsChecked; };
            MenuItem exit = new MenuItem { Header = "退出" };
            exit.Click += delegate { Window.Close(); };
            menu.Items.Add(pin);
            menu.Items.Add(exit);
            shell.ContextMenu = menu;
            shell.MouseEnter += delegate { pointerInside = true; EnsureMotion(); };
            shell.MouseLeave += delegate
            {
                pointerInside = false;
                pointerDown = false;
                pointerX = pointerY = -1;
                EnsureMotion();
            };
            shell.MouseMove += delegate(object sender, MouseEventArgs e)
            {
                if (!Animate || shell.ActualWidth <= 0 || shell.ActualHeight <= 0) return;
                Point point = e.GetPosition(shell);
                pointerX = Clamp01(point.X / shell.ActualWidth);
                pointerY = Clamp01(point.Y / shell.ActualHeight);
                pointerInside = true;
                EnsureMotion();
            };
            shell.MouseLeftButtonUp += delegate { pointerDown = false; EnsureMotion(); };
            Control<Grid>("Header").KeyDown += delegate(object sender, KeyEventArgs e)
            {
                if (e.Key == Key.Space || e.Key == Key.Enter) { ToggleDetails(); e.Handled = true; }
                else if (e.Key == Key.Escape && expanded) { ToggleDetails(); e.Handled = true; }
            };
            Control<Grid>("Header").MouseLeftButtonDown += delegate(object sender, MouseButtonEventArgs e)
            {
                if (e.ClickCount > 1) return;
                Control<Grid>("Header").Focus();
                NativeRect start = CurrentRect();
                pointerDown = true;
                EnsureMotion();
                try { Window.DragMove(); }
                catch (InvalidOperationException) { }
                finally { pointerDown = false; EnsureMotion(); }
                NativeRect moved = CurrentRect();
                if (Math.Abs(moved.Right - start.Right) < 3 && Math.Abs(moved.Bottom - start.Bottom) < 3)
                    ToggleDetails();
                else
                    CaptureAnchors();
                e.Handled = true;
            };
            Window.Closed += delegate { Dispose(); };
        }

        // Sample the composited material, including optical overlays but excluding text.
        private byte[] PaneAlpha(FrameworkElement surface, FrameworkElement content)
        {
            content.Visibility = Visibility.Hidden;
            try
            {
                int w = (int)Window.Width, h = (int)Window.Height;
                var bitmap = new System.Windows.Media.Imaging.RenderTargetBitmap(w, h, 96, 96, PixelFormats.Pbgra32);
                surface.UpdateLayout();
                bitmap.Render(surface);
                byte[] row = new byte[4 * w];
                bitmap.CopyPixels(new Int32Rect(0, h / 2, w, 1), row, row.Length, 0);
                return new byte[] { row[w / 4 * 4 + 3], row[w / 2 * 4 + 3], row[w * 3 / 4 * 4 + 3] };
            }
            finally { content.Visibility = Visibility.Visible; }
        }

        public Dictionary<string, object> Diagnostics()
        {
            double collapsedHeight = Window.Height;
            ToggleDetails();
            double expandedHeight = Window.Height;
            FrameworkElement surface = (FrameworkElement)Window.Content;
            surface.Measure(new Size(Window.Width, Window.Height));
            surface.Arrange(new Rect(0, 0, Window.Width, Window.Height));
            surface.UpdateLayout();
            FrameworkElement content = Control<StackPanel>("Content");
            FrameworkElement viewport = (FrameworkElement)content.Parent;
            content.Measure(new Size(viewport.ActualWidth, Double.PositiveInfinity));
            bool detailsFit = content.DesiredSize.Height <= viewport.ActualHeight + 0.5;
            double angle = chevronRotate.Angle;
            bool lens = Control<Border>("Lens").Background is ImageBrush;
            Grid bar = Control<Grid>("UsageBar");
            byte[] restingAlpha = PaneAlpha(surface, content);
            glass.Illuminate(0.5, 0.5, 1, 1);
            byte[] pressedAlpha = PaneAlpha(surface, content);
            ToggleDetails();
            surface.Measure(new Size(Window.Width, Window.Height));
            surface.Arrange(new Rect(0, 0, Window.Width, Window.Height));
            byte[] collapsedAlpha = PaneAlpha(surface, content);
            return new Dictionary<string, object> {
                {"TransparentWindow", Window.AllowsTransparency},
                {"CollapsedAlpha", collapsedAlpha},
                {"RestingAlpha", restingAlpha}, {"PressedAlpha", pressedAlpha},
                {"ExpandedAngle", angle}, {"CollapsedAngle", chevronRotate.Angle},
                {"LensRendered", lens}, {"HighContrast", SystemParameters.HighContrast},
                {"UsageVisible", bar.Visibility == Visibility.Visible},
                {"InputWeight", bar.ColumnDefinitions[0].Width.Value},
                {"OutputWeight", bar.ColumnDefinitions[1].Width.Value},
                {"TokenTotal", Control<TextBlock>("TokenTotal").Text},
                {"WindowType", Window.GetType().FullName}, {"WindowStyle", Window.WindowStyle.ToString()},
                {"Topmost", Window.Topmost}, {"OutputRateText", Control<TextBlock>("OutputRate").Text},
                {"TotalRateText", Control<TextBlock>("TotalRate").Text},
                {"InputCountText", Control<TextBlock>("InputCount").Text},
                {"OutputCountText", Control<TextBlock>("OutputCount").Text},
                {"ThreadId", Text(last, "threadId")}, {"CollapsedHeight", collapsedHeight},
                {"ExpandedHeight", expandedHeight}, {"DetailsFit", detailsFit}, {"BackendPort", backendPort}
            };
        }

        public void StartUpdates()
        {
            if (options.HostStdin)
            {
                // The shared host owns this pipe. EOF must take the normal close path,
                // so the window disposes its backend before a replacement can open.
                Task.Run(delegate
                {
                    try
                    {
                        using (Stream input = Console.OpenStandardInput())
                        {
                            byte[] buffer = new byte[64];
                            while (input.Read(buffer, 0, buffer.Length) != 0) { }
                        }
                    }
                    catch (IOException) { }
                    if (!Window.Dispatcher.HasShutdownStarted)
                        Window.Dispatcher.BeginInvoke(new Action(delegate
                        {
                            if (!disposed) Window.Close();
                        }));
                });
            }
            timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
            timer.Tick += delegate
            {
                if (disposed) return;
                if (parentProcess != null && parentProcess.HasExited) { Window.Close(); return; }
                if (backend.HasExited) { Disconnected("本地服务已停止，请右键退出后重新启动。"); timer.Stop(); return; }
                if (pending != null && pending.IsCompleted)
                {
                    try { UpdateView(pending.GetAwaiter().GetResult()); }
                    catch (Exception) { Disconnected("连接中断，当前为上次收到的快照，正在重连。"); }
                    pending = null;
                }
                if (pending == null) pending = client.GetStringAsync(stateUrl);
            };
            timer.Start();
        }

        private void Disconnected(string message)
        {
            Control<TextBlock>("TaskStatus").Text = "数据连接中断";
            Control<TextBlock>("DataNote").Text = message;
            Control<Grid>("Header").ToolTip = message;
            Control<Ellipse>("StatusDot").Fill = (Brush)new BrushConverter().ConvertFromString("#E59A2F");
            UpdateBreathing(String.Empty);
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            if (timer != null) timer.Stop();
            if (motionHooked) StopMotionHook();
            if (client != null) { client.CancelPendingRequests(); client.Dispose(); }
            if (backend != null)
            {
                try { if (!backend.HasExited) { backend.Kill(); backend.WaitForExit(3000); } }
                finally { backend.Dispose(); }
            }
            if (parentProcess != null) parentProcess.Dispose();
        }
    }

    internal static class Program
    {
        private static void WriteResult(string value, bool error)
        {
            using (StreamWriter writer = new StreamWriter(error ? Console.OpenStandardError() :
                Console.OpenStandardOutput(), new UTF8Encoding(false)))
            {
                writer.WriteLine(value);
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            bool check = Array.IndexOf(args, "--check") >= 0;
            bool hosted = Array.IndexOf(args, "--host-stdin") >= 0;
            try
            {
                Options options = Options.Parse(args);
                using (BubbleInstanceLock instance = new BubbleInstanceLock(options.Check ? null : options.SingletonKey))
                using (BubbleController controller = new BubbleController(options))
                {
                    controller.Initialize();
                    if (options.Check)
                    {
                        Dictionary<string, object> result = controller.Diagnostics();
                        controller.Dispose();
                        WriteResult(new JavaScriptSerializer().Serialize(result), false);
                        return 0;
                    }
                    controller.StartUpdates();
                    if (options.HostStdin)
                        controller.Window.Loaded += delegate { WriteResult("{\"type\":\"ready\"}", false); };
                    Application application = new Application();
                    application.ShutdownMode = ShutdownMode.OnMainWindowClose;
                    application.Run(controller.Window);
                }
                return 0;
            }
            catch (Exception exception)
            {
                if (check || hosted) WriteResult(exception.ToString(), true);
                else MessageBox.Show(exception.Message, "Codex Token Meter",
                    MessageBoxButton.OK, MessageBoxImage.Error);
                return 1;
            }
        }
    }
}
