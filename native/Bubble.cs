using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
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
            ApplyAccessibility();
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
            Control<TextBlock>("OutputRate").Text = Rate(Value(last, "averageOutputTokensPerSecond"));
            Control<TextBlock>("TotalRate").Text = Rate(Value(last, "averageTotalTokensPerSecond"));
            Control<TextBlock>("InputCount").Text = Flag(last, "hasUsage")
                ? Convert.ToDouble(Value(last, "inputTokens")).ToString("N0", CultureInfo.InvariantCulture) : "—";
            Control<TextBlock>("OutputCount").Text = Flag(last, "hasUsage")
                ? Convert.ToDouble(Value(last, "outputTokens")).ToString("N0", CultureInfo.InvariantCulture) : "—";
            long seconds = Math.Max(0, (long)Convert.ToDouble(Value(last, "elapsedSeconds")));
            Control<TextBlock>("Elapsed").Text = (seconds / 60).ToString() + ":" + (seconds % 60).ToString("D2");
            Dictionary<string, string> labels = new Dictionary<string, string> {
                {"waiting", "等待任务"}, {"running", "运行中"}, {"completed", "已完成"},
                {"cancelled", "已取消"}, {"failed", "任务失败"}
            };
            string status = Text(last, "status");
            string caption = labels.ContainsKey(status) ? labels[status] : "等待任务";
            Control<TextBlock>("TaskStatus").Text = caption;
            string color = status == "running" ? "#87E3B0" : "#8BA4BE";
            if (Flag(last, "stale") || Flag(last, "partial") || Text(source, "status") != "watching")
                color = "#E5BD7B";
            if (status == "failed") color = "#F19B98";
            Control<Ellipse>("StatusDot").Fill = (Brush)new BrushConverter().ConvertFromString(color);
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

        private void ApplyAccessibility()
        {
            if (!SystemParameters.HighContrast) return;
            Window.Resources["TextPrimary"] = SystemColors.WindowTextBrush;
            Window.Resources["TextSecondary"] = SystemColors.WindowTextBrush;
            Window.Resources["Accent"] = SystemColors.WindowTextBrush;
            Window.Resources["Divider"] = SystemColors.WindowTextBrush;
            Border shell = Control<Border>("Shell");
            shell.Background = SystemColors.WindowBrush;
            shell.BorderBrush = SystemColors.WindowTextBrush;
            shell.Effect = null;
            Control<Border>("ReadabilityLayer").Visibility = Visibility.Collapsed;
            Control<Border>("SheenLayer").Visibility = Visibility.Collapsed;
            Control<Border>("BloomLayer").Visibility = Visibility.Collapsed;
            Control<Border>("Highlight").Visibility = Visibility.Collapsed;
            Control<Border>("ChromaticEdge").Visibility = Visibility.Collapsed;
            Control<Border>("CyanFringe").Visibility = Visibility.Collapsed;
            Control<Border>("VioletFringe").Visibility = Visibility.Collapsed;
        }

        private void Resize(DependencyProperty property, double value, int milliseconds)
        {
            double current = (double)Window.GetValue(property);
            Window.BeginAnimation(property, null);
            Window.SetValue(property, value);
            if (!Animate) return;
            Window.BeginAnimation(property, new DoubleAnimation(current, value,
                TimeSpan.FromMilliseconds(milliseconds)) {
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
                FillBehavior = FillBehavior.Stop
            });
        }

        private void ToggleDetails()
        {
            double oldWidth = Window.Width, oldHeight = Window.Height;
            expanded = !expanded;
            StackPanel details = Control<StackPanel>("Details");
            details.Visibility = expanded ? Visibility.Visible : Visibility.Collapsed;
            details.BeginAnimation(UIElement.OpacityProperty, null);
            details.Opacity = 1;
            if (expanded && Animate)
                details.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation(0, 1,
                    TimeSpan.FromMilliseconds(240)) { FillBehavior = FillBehavior.Stop });
            Control<TextBlock>("Chevron").Text = expanded ? "⌃" : "⌄";
            System.Windows.Automation.AutomationProperties.SetName(Control<Grid>("Header"),
                expanded ? "Token 均速，按空格或回车收起详情" : "Token 均速，按空格或回车展开详情");
            double width = expanded ? 312 : 280, height = expanded ? 286 : 92;
            double left = Math.Max(SystemParameters.VirtualScreenLeft, Window.Left + oldWidth - width);
            double top = Math.Max(SystemParameters.VirtualScreenTop, Window.Top + oldHeight - height);
            int duration = expanded ? 260 : 200;
            Resize(Window.WidthProperty, width, duration);
            Resize(Window.HeightProperty, height, duration);
            Resize(Window.LeftProperty, left, duration);
            Resize(Window.TopProperty, top, duration);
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
            Control<Border>("Shell").ContextMenu = menu;
            Border highlight = Control<Border>("Highlight");
            Control<Border>("Shell").MouseEnter += delegate { FadeHighlight(highlight, 1); };
            Control<Border>("Shell").MouseLeave += delegate { FadeHighlight(highlight, 0); };
            Control<Border>("Shell").MouseMove += delegate(object sender, MouseEventArgs e)
            {
                if (SystemParameters.HighContrast || !SystemParameters.ClientAreaAnimation) return;
                Point point = e.GetPosition(highlight);
                RadialGradientBrush brush = highlight.Background as RadialGradientBrush;
                if (brush != null && highlight.ActualWidth > 0 && highlight.ActualHeight > 0)
                    brush.Center = brush.GradientOrigin = new Point(point.X / highlight.ActualWidth,
                        point.Y / highlight.ActualHeight);
            };
            Control<Grid>("Header").KeyDown += delegate(object sender, KeyEventArgs e)
            {
                if (e.Key == Key.Space || e.Key == Key.Enter) { ToggleDetails(); e.Handled = true; }
                else if (e.Key == Key.Escape && expanded) { ToggleDetails(); e.Handled = true; }
            };
            Control<Grid>("Header").MouseLeftButtonDown += delegate(object sender, MouseButtonEventArgs e)
            {
                if (e.ClickCount > 1) return;
                Control<Grid>("Header").Focus();
                double right = Window.Left + Window.Width, bottom = Window.Top + Window.Height;
                foreach (DependencyProperty property in new DependencyProperty[] {
                    Window.WidthProperty, Window.HeightProperty, Window.LeftProperty, Window.TopProperty })
                    Window.BeginAnimation(property, null);
                Window.Width = expanded ? 312 : 280;
                Window.Height = expanded ? 286 : 92;
                Window.Left = Math.Max(SystemParameters.VirtualScreenLeft, right - Window.Width);
                Window.Top = Math.Max(SystemParameters.VirtualScreenTop, bottom - Window.Height);
                double left = Window.Left, top = Window.Top;
                try { Window.DragMove(); } catch (InvalidOperationException) { }
                if (Math.Abs(Window.Left - left) < 3 && Math.Abs(Window.Top - top) < 3)
                    ToggleDetails();
                e.Handled = true;
            };
            Window.Closed += delegate { Dispose(); };
        }

        private void FadeHighlight(Border highlight, double opacity)
        {
            double current = highlight.Opacity;
            highlight.BeginAnimation(UIElement.OpacityProperty, null);
            highlight.Opacity = opacity;
            if (Animate) highlight.BeginAnimation(UIElement.OpacityProperty,
                new DoubleAnimation(current, opacity, TimeSpan.FromMilliseconds(160)) {
                    FillBehavior = FillBehavior.Stop
                });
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
            ToggleDetails();
            return new Dictionary<string, object> {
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
            Control<Ellipse>("StatusDot").Fill = (Brush)new BrushConverter().ConvertFromString("#E5BD7B");
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            if (timer != null) timer.Stop();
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
