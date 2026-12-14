using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Reflection;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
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
        public bool Check;

        public static Options Parse(string[] args)
        {
            Options result = new Options();
            for (int index = 0; index < args.Length; index++)
            {
                string value = args[index];
                if (value == "--check") result.Check = true;
                else if (value == "--latest") result.Latest = true;
                else if (value == "--thread" || value == "--session-file" || value == "--file")
                {
                    if (++index >= args.Length) throw new ArgumentException("缺少会话参数。");
                    if (value == "--thread") result.Thread = args[index];
                    else result.SessionFile = IOPath.GetFullPath(args[index]);
                }
                else throw new ArgumentException("无法识别的参数：" + value);
            }
            int selections = (result.Thread != null ? 1 : 0) +
                (result.SessionFile != null ? 1 : 0) + (result.Latest ? 1 : 0);
            if (selections > 1) throw new ArgumentException("会话、文件和最新会话只能选择一种。");
            if (selections == 0)
            {
                result.Thread = Environment.GetEnvironmentVariable("CODEX_THREAD_ID");
                result.Latest = String.IsNullOrEmpty(result.Thread);
            }
            return result;
        }
    }

    internal sealed class BubbleController : IDisposable
    {
        private readonly Options options;
        private readonly string root;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();
        private Process backend;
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
            Control<TextBlock>("DataNote").Text = note;
            Control<Grid>("Header").ToolTip = caption + " · " + threadLabel +
                "\n拖动移动；点击展开；右键置顶或退出。\n" + note;
        }

        private void ToggleDetails()
        {
            double oldWidth = Window.Width, oldHeight = Window.Height;
            expanded = !expanded;
            Control<StackPanel>("Details").Visibility = expanded ? Visibility.Visible : Visibility.Collapsed;
            Control<TextBlock>("Chevron").Text = expanded ? "⌃" : "⌄";
            Window.Width = expanded ? 288 : 260;
            Window.Height = expanded ? 272 : 82;
            double left = Window.Left + oldWidth - Window.Width;
            double top = Window.Top + oldHeight - Window.Height;
            if (left >= SystemParameters.VirtualScreenLeft) Window.Left = left;
            if (top >= SystemParameters.VirtualScreenTop) Window.Top = top;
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
            Control<Grid>("Header").MouseLeftButtonDown += delegate(object sender, MouseButtonEventArgs e)
            {
                if (e.ClickCount > 1) return;
                double left = Window.Left, top = Window.Top;
                try { Window.DragMove(); } catch (InvalidOperationException) { }
                if (Math.Abs(Window.Left - left) < 3 && Math.Abs(Window.Top - top) < 3)
                    ToggleDetails();
                e.Handled = true;
            };
            Window.Closed += delegate { Dispose(); };
        }

        public Dictionary<string, object> Diagnostics()
        {
            double collapsedHeight = Window.Height;
            ToggleDetails();
            double expandedHeight = Window.Height;
            ToggleDetails();
            return new Dictionary<string, object> {
                {"WindowType", Window.GetType().FullName}, {"WindowStyle", Window.WindowStyle.ToString()},
                {"Topmost", Window.Topmost}, {"OutputRateText", Control<TextBlock>("OutputRate").Text},
                {"TotalRateText", Control<TextBlock>("TotalRate").Text},
                {"InputCountText", Control<TextBlock>("InputCount").Text},
                {"OutputCountText", Control<TextBlock>("OutputCount").Text},
                {"ThreadId", Text(last, "threadId")}, {"CollapsedHeight", collapsedHeight},
                {"ExpandedHeight", expandedHeight}, {"BackendPort", backendPort}
            };
        }

        public void StartUpdates()
        {
            timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
            timer.Tick += delegate
            {
                if (disposed) return;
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
            try
            {
                Options options = Options.Parse(args);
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
                    Application application = new Application();
                    application.ShutdownMode = ShutdownMode.OnMainWindowClose;
                    application.Run(controller.Window);
                }
                return 0;
            }
            catch (Exception exception)
            {
                if (check) WriteResult(exception.ToString(), true);
                else MessageBox.Show(exception.Message, "Codex Token Meter",
                    MessageBoxButton.OK, MessageBoxImage.Error);
                return 1;
            }
        }
    }
}
