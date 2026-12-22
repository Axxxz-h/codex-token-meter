using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace CodexTokenMeter
{
    // Read a ring, never a full desktop frame. The GDI destination clip excludes
    // the pane before BitBlt, so text and the rendered rim can't feed back.
    internal sealed class EdgeSampler : IDisposable
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct BitmapInfo
        {
            public int Size, Width, Height;
            public ushort Planes, Bits;
            public int Compression, Bytes, Xppm, Yppm, Used, Important;
        }
        [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr obj);
        [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateDIBSection(IntPtr dc,
            ref BitmapInfo info, uint usage, out IntPtr bits, IntPtr section, uint offset);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateRoundRectRgn(int l,int t,int r,int b,int ew,int eh);
        [DllImport("gdi32.dll")] private static extern int CombineRgn(IntPtr dst, IntPtr a, IntPtr b, int mode);
        [DllImport("gdi32.dll")] private static extern int SelectClipRgn(IntPtr dc, IntPtr region);
        [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr dc, int x, int y, int width,
            int height, IntPtr src, int left, int top, uint op);
        [DllImport("gdi32.dll")] private static extern bool GdiFlush();

        internal static bool Read(int x, int y, int w, int h, int pad, int radius, byte[] frame)
        {
            if (pad < 4 || w <= pad*2 || h <= pad*2 || w > 2048 || h > 2048 || frame.Length < w*h*4) return false;
            IntPtr screen = GetDC(IntPtr.Zero);
            if (screen == IntPtr.Zero) return false;
            IntPtr dc = IntPtr.Zero, bitmap = IntPtr.Zero, old = IntPtr.Zero;
            IntPtr outer = IntPtr.Zero, inner = IntPtr.Zero;
            try
            {
                dc = CreateCompatibleDC(screen);
                if (dc == IntPtr.Zero) return false;
                BitmapInfo info = new BitmapInfo { Size = 40, Width = w, Height = -h, Planes = 1, Bits = 32 };
                IntPtr bits;
                bitmap = CreateDIBSection(dc, ref info, 0, out bits, IntPtr.Zero, 0);
                if (bitmap == IntPtr.Zero || bits == IntPtr.Zero) return false;
                old = SelectObject(dc, bitmap);
                if (old == IntPtr.Zero) return false;
                int inset = pad - Math.Max(1, pad / 8);
                int a = 2 * (radius + pad), b = a - 2 * inset;
                outer = CreateRoundRectRgn(0, 0, w+1, h+1, a, a);
                inner = CreateRoundRectRgn(inset, inset, w-inset+1, h-inset+1, b, b);
                if (outer == IntPtr.Zero || inner == IntPtr.Zero ||
                    CombineRgn(outer, outer, inner, 4) <= 1 || SelectClipRgn(dc, outer) <= 1) return false;
                if (!BitBlt(dc, 0, 0, w, h, screen, x, y, 0x00CC0020) || !GdiFlush()) return false;
                Marshal.Copy(bits, frame, 0, w*h*4);
                return true;
            }
            finally
            {
                if (old != IntPtr.Zero) SelectObject(dc, old);
                if (inner != IntPtr.Zero) DeleteObject(inner);
                if (outer != IntPtr.Zero) DeleteObject(outer);
                if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
                if (dc != IntPtr.Zero) DeleteDC(dc);
                ReleaseDC(IntPtr.Zero, screen);
            }
        }

        private readonly Border shell;
        private readonly RimEffect effect;
        private readonly DispatcherTimer refresh = new DispatcherTimer(DispatcherPriority.Background);
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private long lastRead = -1000, resumeAt;
        private bool busy, stopped;
        private byte[] buffer, previous;
        private double previousWidth, previousHeight;
        private WriteableBitmap texture;
        private int revision;
        public bool HasFrame { get { return texture != null; } }
        public event Action<bool> AvailabilityChanged;

        // The shader reprojects the last rim during rapid expansion. Don't
        // allocate and upload a differently sized texture on each layout pass.
        public void Resizing()
        {
            resumeAt = clock.ElapsedMilliseconds + 48;
            revision++;
        }

        public EdgeSampler(Border shell, RimEffect effect)
        {
            this.shell = shell;
            this.effect = effect;
            refresh.Interval = TimeSpan.FromMilliseconds(100);
            refresh.Tick += delegate { Request(); };
            refresh.Start();
        }

        private void Invalidate()
        {
            revision++;
            if (previous != null) Array.Clear(previous, 0, previous.Length);
            if (texture != null)
            {
                effect.SetBand(null);
                texture = null;
                if (AvailabilityChanged != null) AvailabilityChanged(false);
            }
        }

        private static bool Same(byte[] a, byte[] b, int bytes)
        {
            if (b == null || b.Length < bytes) return false;
            for (int i = 0; i < bytes; i++) if (a[i] != b[i]) return false;
            return true;
        }

        public async void Request()
        {
            if (stopped || busy || clock.ElapsedMilliseconds < resumeAt || !shell.IsVisible || shell.ActualHeight < 1 ||
                clock.ElapsedMilliseconds - lastRead < 16 || PresentationSource.FromVisual(shell) == null) return;
            Point p = shell.PointToScreen(new Point(0, 0));
            Point end = shell.PointToScreen(new Point(shell.ActualWidth, shell.ActualHeight));
            double scale = (end.X - p.X) / shell.ActualWidth;
            int pad = (int)Math.Round(scale * 12), radius = (int)Math.Round(scale * 34);
            int x = (int)Math.Round(p.X) - pad, y = (int)Math.Round(p.Y) - pad;
            int w = (int)Math.Round(end.X - p.X) + pad*2, h = (int)Math.Round(end.Y - p.Y) + pad*2;
            if (w <= 0 || h <= 0 || w > 2048 || h > 2048) return;
            int bytes = w*h*4;
            double width = shell.ActualWidth, height = shell.ActualHeight;
            if (buffer == null || buffer.Length < bytes)
                buffer = new byte[Math.Max(bytes, (int)(340 * 300 * 4 * scale * scale))];
            int token = revision;
            lastRead = clock.ElapsedMilliseconds;
            busy = true;
            try
            {
                bool resize = texture == null || texture.PixelWidth != w || texture.PixelHeight != h;
                bool compare = !resize && previousWidth == width && previousHeight == height;
                bool changed = true;
                bool ok = await Task.Run(() => {
                    if (!Read(x, y, w, h, pad, radius, buffer)) return false;
                    changed = !compare || !Same(previous, buffer, bytes);
                    return true;
                });
                if (stopped || revision != token) return;
                if (!ok) { Invalidate(); return; }
                if (!changed) return;
                bool first = texture == null;
                if (resize)
                {
                    texture = new WriteableBitmap(w, h, 96, 96, PixelFormats.Bgr32, null);
                }
                texture.WritePixels(new Int32Rect(0, 0, w, h), buffer, w*4, 0);
                if (resize || width != previousWidth || height != previousHeight)
                    effect.SetBand(new ImageBrush(texture) { Stretch = Stretch.Fill }, width, height);
                previousWidth = width;
                previousHeight = height;
                byte[] spare = previous;
                previous = buffer;
                buffer = spare;
                if (first && AvailabilityChanged != null) AvailabilityChanged(true);
            }
            catch (Exception) { Invalidate(); }
            finally
            {
                if (buffer != null) Array.Clear(buffer, 0, buffer.Length);
                busy = false;
            }
        }

        public void Dispose()
        {
            stopped = true;
            refresh.Stop();
            Invalidate();
        }
    }
}
