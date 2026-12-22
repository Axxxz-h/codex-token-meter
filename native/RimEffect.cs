using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Effects;

namespace CodexTokenMeter
{
    internal sealed class RimEffect : ShaderEffect
    {
        private static readonly DependencyProperty Outside = RegisterPixelShaderSamplerProperty(
            "Outside", typeof(RimEffect), 1, SamplingMode.Bilinear);
        private static readonly DependencyProperty Dimensions = DependencyProperty.Register(
            "Dimensions", typeof(Point), typeof(RimEffect),
            new UIPropertyMetadata(new Point(256, 68), PixelShaderConstantCallback(0)));
        private static readonly DependencyProperty SampledSize = DependencyProperty.Register(
            "SampledSize", typeof(Point), typeof(RimEffect),
            new UIPropertyMetadata(new Point(0, 0), PixelShaderConstantCallback(1)));

        private static readonly DependencyProperty UvScale = DependencyProperty.Register(
            "UvScale", typeof(Point), typeof(RimEffect),
            new UIPropertyMetadata(new Point(1, 1), PixelShaderConstantCallback(2)));

        public RimEffect(PixelShader program)
        {
            PixelShader = program;
            SetValue(Outside, Effect.ImplicitInput);
            UpdateShaderValue(Outside);
            UpdateShaderValue(Dimensions);
            UpdateShaderValue(SampledSize);
            UpdateShaderValue(UvScale);
        }
        public void Resize(double width, double height)
        {
            SetValue(Dimensions, new Point(width, height));
        }
        public void SetBand(Brush brush, double width = 0, double height = 0, double u = 1, double v = 1)
        {
            SetValue(Outside, brush ?? Effect.ImplicitInput);
            SetValue(SampledSize, new Point(width, height));
            SetValue(UvScale, new Point(u, v));
        }

        // Compile only the embedded shader, once. No SDK, shader cache or external include files.
        [DllImport("d3dcompiler_47.dll", ExactSpelling = true, CharSet = CharSet.Ansi)]
        private static extern int D3DCompile(byte[] source, UIntPtr length, string name, IntPtr defines,
            IntPtr include, string entry, string target, uint flags, uint flags2, out IntPtr code, out IntPtr errors);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate IntPtr BlobMethod(IntPtr self);

        private static IntPtr BlobValue(IntPtr blob, int slot)
        {
            IntPtr fn = Marshal.ReadIntPtr(Marshal.ReadIntPtr(blob), slot * IntPtr.Size);
            return ((BlobMethod)Marshal.GetDelegateForFunctionPointer(fn, typeof(BlobMethod)))(blob);
        }

        internal static PixelShader Compile()
        {
            IntPtr code = IntPtr.Zero, errors = IntPtr.Zero;
            try
            {
                byte[] source;
                using (Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("TokenMeter.Rim.hlsl"))
                using (BinaryReader reader = new BinaryReader(resource))
                    source = reader.ReadBytes((int)resource.Length);
                int hr = D3DCompile(source, (UIntPtr)source.Length, null, IntPtr.Zero, IntPtr.Zero,
                    "main", "ps_3_0", 0, 0, out code, out errors);
                if (hr < 0) throw new InvalidOperationException(errors == IntPtr.Zero ? "Rim shader unavailable" :
                    Marshal.PtrToStringAnsi(BlobValue(errors, 3)));
                byte[] bytes = new byte[BlobValue(code, 4).ToInt32()];
                Marshal.Copy(BlobValue(code, 3), bytes, 0, bytes.Length);
                PixelShader shader = new PixelShader { ShaderRenderMode = ShaderRenderMode.HardwareOnly };
                using (MemoryStream stream = new MemoryStream(bytes)) shader.SetStreamSource(stream);
                shader.Freeze();
                return shader;
            }
            finally
            {
                if (code != IntPtr.Zero) Marshal.Release(code);
                if (errors != IntPtr.Zero) Marshal.Release(errors);
            }
        }
    }
}
