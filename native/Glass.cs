using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Microsoft.Win32;

namespace CodexTokenMeter
{
    // Leave the single XAML fill untouched. All optical effects are confined to the rim.
    internal sealed class Glass
    {
        private readonly Window window;
        private readonly Border shell;
        private readonly Border lens;
        private readonly RadialGradientBrush rim;
        private const string Theme = @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";

        private static bool DarkTheme()
        {
            try { return Convert.ToInt32(Registry.GetValue(Theme, "AppsUseLightTheme", 1) ?? 1) == 0; }
            catch (System.Security.SecurityException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
            catch (OverflowException) { return false; }
            catch (InvalidCastException) { return false; }
            catch (System.IO.IOException) { return false; }
            catch (FormatException) { return false; }
        }

        private RimEffect effect;
        private EdgeSampler sampler;
        private const string Settings = @"HKEY_CURRENT_USER\Software\CodexTokenMeter";
        internal bool Active { get { return sampler != null && sampler.HasFrame; } }
        internal bool Supported { get { return effect != null; } }

        public void SetLive(bool enabled)
        {
            if (enabled && effect != null && sampler == null)
            {
                sampler = new EdgeSampler(shell, effect);
                sampler.AvailabilityChanged += OnAvailabilityChanged;
                sampler.Request();
            }
            if (!enabled && sampler != null) { sampler.Dispose(); sampler = null; }
        }

        private void OnAvailabilityChanged(bool live)
        {
            if (window.IsLoaded)
                window.Title = live ? "Codex Token Meter · 桌面折射" : "Codex Token Meter";
        }

        public MenuItem LiveMenu()
        {
            MenuItem item = new MenuItem {
                Header = "桌面折射（本地采样边缘）", IsCheckable = true, IsEnabled = Supported,
                ToolTip = "仅采样气泡外沿，不保存、不上传。关闭后使用模拟光带。"
            };
            if (!Supported) return item;
            try { item.IsChecked = Object.Equals(Registry.GetValue(Settings, "LiveRim", 0), 1); }
            catch (System.Security.SecurityException) { }
            catch (UnauthorizedAccessException) { }
            SetLive(item.IsChecked);
            item.Click += delegate {
                SetLive(item.IsChecked);
                try { Registry.SetValue(Settings, "LiveRim", item.IsChecked ? 1 : 0); }
                catch (Exception) { item.ToolTip = "无法保存偏好，本次启动期间有效。"; }
            };
            return item;
        }

        public Glass(Window window, Border shell, bool check)
        {
            this.window = window;
            this.shell = shell;
            lens = (Border)window.FindName("Lens");
            Border glint = (Border)window.FindName("Glint");
            glint.BorderBrush = rim = ((RadialGradientBrush)glint.BorderBrush).Clone();
            if (SystemParameters.HighContrast)
            {
                ((Grid)window.FindName("Optics")).Visibility = Visibility.Collapsed;
                shell.Background = SystemColors.WindowBrush;
                foreach (string key in new [] {"TextPrimary","TextSecondary","Accent","Divider","Segment"})
                    window.Resources[key] = SystemColors.WindowTextBrush;
                return;
            }

            if (DarkTheme())
            {
                ColorResource("TextPrimary", "#F6FAFF");
                ColorResource("TextSecondary", "#D3E0F4");
                ColorResource("Accent", "#8BEBDD");
                ColorResource("Divider", "#36FFFFFF");
                ColorResource("Segment", "#92C1FF");
            }
            if (!check && RenderCapability.IsPixelShaderVersionSupported(3, 0))
            {
                try
                {
                    effect = new RimEffect(RimEffect.Compile());
                    lens.Background = Brushes.Transparent;
                    lens.Effect = effect;
                }
                catch (Exception) { effect = null; }
            }
            shell.SizeChanged += delegate {
                if (sampler != null) sampler.GeometryChanged();
                if (effect != null) effect.Resize(shell.ActualWidth, shell.ActualHeight);
                else if (check || shell.ActualHeight == 68 || shell.ActualHeight == 248) PaintLens();
            };
            shell.RenderTransform.Changed += delegate { if (sampler != null) sampler.GeometryChanged(); };
            window.LocationChanged += delegate { if (sampler != null) sampler.GeometryChanged(); };
        }

        public void Dispose()
        {
            if (sampler != null) sampler.AvailabilityChanged -= OnAvailabilityChanged;
            SetLive(false);
        }

        private void ColorResource(string key, string color)
        {
            window.Resources[key] = (Brush)new BrushConverter().ConvertFromString(color);
        }

        public void Illuminate(double x, double y, double hover, double press)
        {
            Point center = new Point(x, y);
            rim.Center = rim.GradientOrigin = center;
            rim.RadiusX = 105 / Math.Max(1, shell.ActualWidth);
            rim.RadiusY = 90 / Math.Max(1, shell.ActualHeight);
            rim.Opacity = 0.12 + 0.45 * hover + 0.23 * press;
        }

        // A soft luminous ribbon reflected in the lens. The bevel is a quarter
        // cylinder. Trace its normal through glass with Snell's law, separately
        // for each wavelength. Only recompute the small bitmap on layout changes.
        private static double Offset(double sin, double cos, double index)
        {
            double s = sin / index, c = Math.Sqrt(1 - s * s);
            return 14 * (sin * c - cos * s) / (cos * c + sin * s);
        }

        private static double Ribbon(double x)
        {
            return 1 / (1 + x * x);
        }

        private void PaintLens()
        {
            int w = (int)Math.Round(shell.ActualWidth), h = (int)Math.Round(shell.ActualHeight);
            if (w < 2 || h < 2 || w > 1024 || h > 1024) return;
            double radius = Math.Min(shell.CornerRadius.TopLeft, Math.Min(w, h) * 0.5);
            byte[] pixels = new byte[w * h * 4];
            for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                double px = x + 0.5 - w * 0.5, py = y + 0.5 - h * 0.5;
                double qx = Math.Abs(px) - w * 0.5 + radius, qy = Math.Abs(py) - h * 0.5 + radius;
                double dx = Math.Max(0, qx), dy = Math.Max(0, qy);
                double length = Math.Sqrt(dx * dx + dy * dy);
                double depth = radius - length - Math.Min(0, Math.Max(qx, qy));
                if (depth < -1 || depth > 6) continue;
                double nx = Math.Sign(px) * (length > 0 ? dx / length : (qx > qy ? 1 : 0));
                double ny = Math.Sign(py) * (length > 0 ? dy / length : (qy >= qx ? 1 : 0));
                double sin = Math.Min(1, 1 - depth / 6), cos = Math.Sqrt(1 - sin * sin);
                double u = px * 0.019 + py * 0.024 + 0.52;
                double v = nx * 0.019 + ny * 0.024;
                double red = Ribbon(4 * Math.Sin(u - v * Offset(sin, cos, 1.45)));
                double green = Ribbon(4 * Math.Sin(u - v * Offset(sin, cos, 1.51)));
                double blue = Ribbon(4 * Math.Sin(u - v * Offset(sin, cos, 1.58)));
                double light = (0.55 * nx + 0.83 * ny);
                double specular = Math.Pow(Math.Abs(light), 3) * Math.Pow(1 - cos, 2);
                int i = (y * w + x) * 4;
                pixels[i] = (byte)(160 + 95 * blue);
                pixels[i+1] = (byte)(105 + 150 * green);
                pixels[i+2] = (byte)(70 + 185 * red);
                pixels[i+3] = (byte)Math.Min(255, 100 * specular + sin * sin * (36 + 62 * green));
            }
            BitmapSource map = BitmapSource.Create(w, h, 96, 96, PixelFormats.Bgra32, null, pixels, w * 4);
            map.Freeze();
            lens.Background = new ImageBrush(map);
        }
    }
}
