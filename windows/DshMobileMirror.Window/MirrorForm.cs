using System;
using System.Drawing;
using System.IO;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace DshMobileMirror.Window
{
    internal sealed class MirrorForm : Form
    {
        private readonly Options _options;
        private readonly WebView2 _webView;
        private readonly Timer _timer;
        private readonly DateTime _startedAt = DateTime.UtcNow;

        private long _lastFocusTicks;
        private string _lastRight = string.Empty;
        private bool _pinned;
        private bool _saving;
        private bool _failed;
        private bool _readySent;

        public MirrorForm(Options options)
        {
            _options = options;

            Text = "手机镜像";
            StartPosition = FormStartPosition.Manual;
            Size = new Size(360, 780);
            MinimumSize = new Size(300, 480);
            ShowInTaskbar = true;
            BackColor = Color.Black;
            RestoreFrame();

            _webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.Black,
                CreationProperties = new CoreWebView2CreationProperties
                {
                    UserDataFolder = Path.Combine(options.StateDir, "webview2", SafeName(options.Serial)),
                },
            };
            _webView.CoreWebView2InitializationCompleted += OnWebViewInitialized;
            Controls.Add(_webView);
            _webView.Source = new Uri(options.Url);

            _timer = new Timer { Interval = 1000 };
            _timer.Tick += OnTick;

            Shown += OnShown;
            FormClosing += OnFormClosing;
            Move += delegate { SaveFrame(); };
            Resize += delegate { SaveFrame(); };
        }

        private void OnShown(object sender, EventArgs e)
        {
            ApplyPin();
            _lastFocusTicks = ReadLastWriteTicks(_options.FocusFile);
            _lastRight = ReadText(_options.RightFile);
            _timer.Start();
            if (_webView.CoreWebView2 != null)
            {
                SendReady();
            }
        }

        private void OnWebViewInitialized(object sender, CoreWebView2InitializationCompletedEventArgs e)
        {
            if (!e.IsSuccess)
            {
                Fail("WEBVIEW2_INIT_FAILED", e.InitializationException);
                return;
            }

            var core = _webView.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs args) { args.Handled = true; };
            SendReady();
        }

        private void OnTick(object sender, EventArgs e)
        {
            if (_failed)
            {
                return;
            }

            if (!HeartbeatIsFresh())
            {
                Close();
                return;
            }

            var focusTicks = ReadLastWriteTicks(_options.FocusFile);
            if (focusTicks > _lastFocusTicks)
            {
                _lastFocusTicks = focusTicks;
                BringForward();
            }

            var pinned = ReadFlag(_options.PinFile);
            if (pinned != _pinned)
            {
                _pinned = pinned;
                TopMost = pinned;
                if (pinned)
                {
                    BringForward();
                }
            }

            var right = ReadText(_options.RightFile);
            if (!string.Equals(right, _lastRight, StringComparison.Ordinal))
            {
                _lastRight = right;
                SnapRight();
            }
        }

        private bool HeartbeatIsFresh()
        {
            if (!File.Exists(_options.HeartbeatFile))
            {
                return DateTime.UtcNow - _startedAt < TimeSpan.FromSeconds(45);
            }

            var age = DateTime.UtcNow - File.GetLastWriteTimeUtc(_options.HeartbeatFile);
            return age < TimeSpan.FromSeconds(30);
        }

        private void BringForward()
        {
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }

            Show();
            Activate();
            NativeMethods.SetForegroundWindow(Handle);
        }

        private void ApplyPin()
        {
            _pinned = ReadFlag(_options.PinFile);
            TopMost = _pinned;
        }

        private void SnapRight()
        {
            var area = Screen.FromControl(this).WorkingArea;
            var x = area.Right - Width - 12;
            var y = Math.Max(area.Top, Math.Min(Top, area.Bottom - Height));
            Location = new Point(x, y);
        }

        private void RestoreFrame()
        {
            var fallback = new Rectangle(
                Screen.PrimaryScreen.WorkingArea.Right - 360 - 12,
                Screen.PrimaryScreen.WorkingArea.Top + 48,
                360,
                780);

            var text = ReadText(_options.FrameFile);
            var parts = text.Split(',');
            int x, y, w, h;
            if (parts.Length != 4 ||
                !int.TryParse(parts[0], out x) ||
                !int.TryParse(parts[1], out y) ||
                !int.TryParse(parts[2], out w) ||
                !int.TryParse(parts[3], out h) ||
                w < MinimumSize.Width || h < MinimumSize.Height)
            {
                Bounds = ClampToScreen(fallback);
                return;
            }

            Bounds = ClampToScreen(new Rectangle(x, y, w, h));
        }

        private static Rectangle ClampToScreen(Rectangle bounds)
        {
            foreach (var screen in Screen.AllScreens)
            {
                var workArea = screen.WorkingArea;
                var visible = Rectangle.Intersect(workArea, bounds);
                if (visible.Width >= 80 && visible.Height >= 80)
                {
                    var width = Math.Min(bounds.Width, workArea.Width);
                    var height = Math.Min(bounds.Height, workArea.Height);
                    var x = Math.Max(workArea.Left, Math.Min(bounds.X, workArea.Right - width));
                    var y = Math.Max(workArea.Top, Math.Min(bounds.Y, workArea.Bottom - height));
                    return new Rectangle(x, y, width, height);
                }
            }

            var area = Screen.PrimaryScreen.WorkingArea;
            var w = Math.Min(bounds.Width, area.Width);
            var h = Math.Min(bounds.Height, area.Height);
            return new Rectangle(area.Right - w - 12, area.Top + 48, w, h);
        }

        private void SaveFrame()
        {
            if (_saving || !IsHandleCreated)
            {
                return;
            }

            _saving = true;
            try
            {
                var bounds = WindowState == FormWindowState.Minimized ? RestoreBounds : Bounds;
                File.WriteAllText(
                    _options.FrameFile,
                    string.Format("{0},{1},{2},{3}", bounds.X, bounds.Y, bounds.Width, bounds.Height),
                    Encoding.UTF8);
            }
            catch
            {
                // The frame file is best-effort; a read-only profile must not break the window.
            }
            finally
            {
                _saving = false;
            }
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            _timer.Stop();
            SaveFrame();
            _webView.Dispose();
        }

        private void Fail(string code, Exception exception)
        {
            if (_failed)
            {
                return;
            }

            _failed = true;
            Console.Error.WriteLine(code + (exception == null ? string.Empty : " " + exception.Message));
            if (IsHandleCreated)
            {
                BeginInvoke(new Action(Close));
            }
            else
            {
                Application.Exit();
            }
        }

        private static bool ReadFlag(string path)
        {
            return string.Equals(ReadText(path), "1", StringComparison.Ordinal);
        }

        private static string ReadText(string path)
        {
            try
            {
                return File.Exists(path) ? File.ReadAllText(path).Trim() : string.Empty;
            }
            catch
            {
                return string.Empty;
            }
        }

        private static long ReadLastWriteTicks(string path)
        {
            try
            {
                return File.Exists(path) ? File.GetLastWriteTimeUtc(path).Ticks : 0L;
            }
            catch
            {
                return 0L;
            }
        }

        private static string SafeName(string value)
        {
            var builder = new StringBuilder(value.Length);
            foreach (var ch in value)
            {
                builder.Append(char.IsLetterOrDigit(ch) || ch == '-' || ch == '_' ? ch : '_');
            }
            return builder.ToString();
        }

        private void SendReady()
        {
            if (_readySent) return;
            _readySent = true;
            WriteLine("READY");
        }

        private static void WriteLine(string line)
        {
            try
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
            catch
            {
                // stdout may be unavailable when launched from a GUI host.
            }
        }
    }
}