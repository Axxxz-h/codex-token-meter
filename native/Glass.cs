using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Shell;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace CodexTokenMeter
{
    // DWM owns the desktop blur. The lens below samples only a locally generated
    // environment, never the desktop, a window handle's contents or a screenshot.
    internal sealed class Glass
    {
        private readonly Window window;
        private readonly Border shell;
        private readonly Border lens;
        private readonly RadialGradientBrush shine;
        private readonly RadialGradientBrush rim;
        private readonly bool dark;
        private IntPtr handle;
        private int lastWidth, lastHeight, lastX, lastY, lastRadius;
        private const string Theme = @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";

        private static int Setting(string key, string name, int fallback)
        {
            try { return Convert.ToInt32(Registry.GetValue(key, name, fallback) ?? fallback); }
            catch (System.Security.SecurityException) { return fallback; }
            catch (UnauthorizedAccessException) { return fallback; }
            catch (OverflowException) { return fallback; }
            catch (InvalidCastException) { return fallback; }
            catch (System.IO.IOException) { return fallback; }
            catch (FormatException) { return fallback; }
        }

        public Glass(Window window, Border shell, bool check)
        {
            this.window = window;
            this.shell = shell;
            lens = (Border)window.FindName("Lens");
            Border highlight = (Border)window.FindName("Highlight");
            Border glint = (Border)window.FindName("Glint");
            highlight.Background = shine = ((RadialGradientBrush)highlight.Background).Clone();
            glint.BorderBrush = rim = ((RadialGradientBrush)glint.BorderBrush).Clone();
            if (SystemParameters.HighContrast)
            {
                ((Grid)window.FindName("Optics")).Visibility = Visibility.Collapsed;
                shell.Background = SystemColors.WindowBrush;
                foreach (string key in new [] {"TextPrimary","TextSecondary","Accent","Divider","Track","Segment"})
                    window.Resources[key] = SystemColors.WindowTextBrush;
                return;
            }

            dark = Setting(Theme, "AppsUseLightTheme", 1) == 0;
            if (dark)
            {
                ColorResource("TextPrimary", "#F6FAFF");
                ColorResource("TextSecondary", "#D3E0F4");
                ColorResource("Accent", "#8BEBDD");
                ColorResource("Divider", "#36FFFFFF");
                ColorResource("Track", "#38FFFFFF");
                ColorResource("Segment", "#92C1FF");
            }
            bool transparent = Setting(Theme, "EnableTransparency", 1) != 0;
            Tint(false, transparent);
            shell.SizeChanged += delegate { PaintLens(); Clip(); };
            if (!check && transparent &&
                Setting(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuildNumber", 0) >= 22621)
                PrepareBackdrop();
        }

        private void ColorResource(string key, string color)
        {
            window.Resources[key] = (Brush)new BrushConverter().ConvertFromString(color);
        }

        private void Tint(bool acrylic, bool transparent = true)
        {
            byte alpha = (byte)(!transparent ? 255 : acrylic ? 110 : 202);
            shell.Background = new SolidColorBrush(dark
                ? Color.FromArgb(alpha, 12, 21, 40) : Color.FromArgb(alpha, 243, 249, 255));
        }

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int key, ref int value, int size);
        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateRoundRectRgn(int x, int y, int right, int bottom, int w, int h);
        [DllImport("user32.dll")]
        private static extern int SetWindowRgn(IntPtr hwnd, IntPtr region, bool redraw);
        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr obj);

        private void PrepareBackdrop()
        {
            window.AllowsTransparency = false;
            WindowChrome.SetWindowChrome(window, new WindowChrome {
                CaptionHeight = 0, ResizeBorderThickness = new Thickness(0),
                GlassFrameThickness = new Thickness(-1), UseAeroCaptionButtons = false,
                CornerRadius = new CornerRadius(0)
            });
            window.SourceInitialized += delegate {
                handle = new WindowInteropHelper(window).Handle;
                int mode = dark ? 1 : 0, acrylic = 3;
                DwmSetWindowAttribute(handle, 20, ref mode, sizeof(int));
                // DWMWA_SYSTEMBACKDROP_TYPE / DWMSBT_TRANSIENTWINDOW on 11 22H2+.
                if (DwmSetWindowAttribute(handle, 38, ref acrylic, sizeof(int)) == 0) Tint(true);
                else window.Background = dark ? Brushes.Black : Brushes.White;
                Clip();
            };
            window.Loaded += delegate { Clip(); };
        }

        // Keep the native region in register with the transformed WPF pill, including its
        // transparent 12 DIP interaction margin. Windows owns a successfully applied HRGN.
        public void Clip()
        {
            if (handle == IntPtr.Zero || shell.ActualWidth <= 0) return;
            HwndSource source = HwndSource.FromHwnd(handle);
            if (source == null || source.CompositionTarget == null) return;
            double dpi = source.CompositionTarget.TransformToDevice.M11;
            ScaleTransform scale = (ScaleTransform)shell.RenderTransform;
            int w = (int)Math.Round((shell.ActualWidth + shell.Margin.Left * 2) * dpi);
            int h = (int)Math.Round((shell.ActualHeight + shell.Margin.Top * 2) * dpi);
            int x = (int)Math.Round((w - shell.ActualWidth * scale.ScaleX * dpi) / 2);
            int y = (int)Math.Round((h - shell.ActualHeight * scale.ScaleY * dpi) / 2);
            int radius = (int)Math.Round(shell.CornerRadius.TopLeft * 2 * dpi * scale.ScaleX);
            if (w == lastWidth && h == lastHeight && x == lastX && y == lastY && radius == lastRadius) return;
            IntPtr region = CreateRoundRectRgn(x, y, w - x + 1, h - y + 1, radius, radius);
            if (region == IntPtr.Zero) return;
            if (SetWindowRgn(handle, region, false) == 0) { DeleteObject(region); return; }
            lastWidth = w; lastHeight = h; lastX = x; lastY = y; lastRadius = radius;
        }

        public void Illuminate(double x, double y, double hover, double press)
        {
            Point center = new Point(x, y);
            shine.Center = shine.GradientOrigin = rim.Center = rim.GradientOrigin = center;
            shine.RadiusX = rim.RadiusX = 105 / Math.Max(1, shell.ActualWidth);
            shine.RadiusY = rim.RadiusY = 90 / Math.Max(1, shell.ActualHeight);
            shine.Opacity = Math.Min(1, 0.16 + 0.46 * hover + 0.34 * press);
            rim.Opacity = Math.Min(1, 0.42 + 0.55 * hover);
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
                if (depth < -1 || depth > 11) continue;
                double nx = Math.Sign(px) * (length > 0 ? dx / length : (qx > qy ? 1 : 0));
                double ny = Math.Sign(py) * (length > 0 ? dy / length : (qy >= qx ? 1 : 0));
                double sin = Math.Min(1, 1 - depth / 11), cos = Math.Sqrt(1 - sin * sin);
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
                pixels[i+3] = (byte)Math.Min(255, 185 * specular + sin * sin * (55 + 100 * green));
            }
            BitmapSource map = BitmapSource.Create(w, h, 96, 96, PixelFormats.Bgra32, null, pixels, w * 4);
            map.Freeze();
            lens.Background = new ImageBrush(map);
        }
    }
}
