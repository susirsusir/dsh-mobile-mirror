using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

namespace DshMobileMirror.Window
{
    internal static class Program
    {
        private const int ExitUsage = 64;
        private const int ExitWebView2Missing = 2;
        private const int ExitHelperError = 3;

        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length != 7)
            {
                Console.Error.WriteLine("usage: DshMobileMirror.Window <url> <frame> <focus> <heartbeat> <pin> <right> <arch>");
                return ExitUsage;
            }

            var options = new Options(args);
            NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-4));

            var processArch = RuntimeInformation.ProcessArchitecture;
            var arch = processArch == Architecture.Arm64
                ? "arm64"
                : processArch == Architecture.X86
                    ? "x86"
                    : "x64";
            var loaderDir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "loaders", arch);
            NativeMethods.SetDllDirectory(loaderDir);

            try
            {
                var version = CoreWebView2Environment.GetAvailableBrowserVersionString();
                if (string.IsNullOrWhiteSpace(version))
                {
                    Console.Error.WriteLine("WEBVIEW2_MISSING");
                    return ExitWebView2Missing;
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("WEBVIEW2_MISSING " + ex.GetType().Name + ": " + ex.Message);
                return ExitWebView2Missing;
            }

            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MirrorForm(options));
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("HELPER_ERROR " + ex);
                return ExitHelperError;
            }
        }
    }

    internal sealed class Options
    {
        public Options(string[] args)
        {
            Url = args[0];
            FrameFile = args[1];
            FocusFile = args[2];
            HeartbeatFile = args[3];
            PinFile = args[4];
            RightFile = args[5];
            var arch = (args[6] ?? string.Empty).ToLowerInvariant();
            Arch = arch == "arm64" || arch == "x86" ? arch : "x64";
            StateDir = Path.GetDirectoryName(FrameFile) ?? Path.GetTempPath();
            Serial = Path.GetFileNameWithoutExtension(FrameFile);
        }

        public string Url { get; private set; }
        public string FrameFile { get; private set; }
        public string FocusFile { get; private set; }
        public string HeartbeatFile { get; private set; }
        public string PinFile { get; private set; }
        public string RightFile { get; private set; }
        public string Arch { get; private set; }
        public string StateDir { get; private set; }
        public string Serial { get; private set; }
    }

    internal static class NativeMethods
    {
        [DllImport("user32.dll")]
        internal static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern bool SetDllDirectory(string lpPathName);

        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr hWnd);
    }
}