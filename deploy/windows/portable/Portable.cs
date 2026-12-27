// Windows x64 portable entry point. Built with the Windows .NET Framework compiler.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("OpenLabStock Portable")]
[assembly: AssemblyProduct("OpenLabStock")]
[assembly: AssemblyCompany("OpenLabStock contributors")]

internal sealed class Portable : ApplicationContext
{
    const string Title = "OpenLabStock 便携版";
    readonly NotifyIcon tray = new NotifyIcon();
    readonly ContextMenuStrip menu = new ContextMenuStrip();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    readonly ToolStripItem backup, reset, quit;
    readonly string root;
    readonly EventWaitHandle activate;
    EventWaitHandle upgrading;
    static readonly Version ThisVersion = Assembly.GetExecutingAssembly().GetName().Version;
    Process service;
    volatile bool ready, browserError;
    bool busy, stopping;
    string lastError;
    static readonly bool quiet = Environment.GetEnvironmentVariable("OPENLABSTOCK_NO_ERROR_DIALOG") == "1";

    [STAThread]
    static int Main()
    {
        Application.EnableVisualStyles();
        try {
            string profile = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (String.IsNullOrEmpty(profile) || !Path.IsPathRooted(profile))
                throw new IOException("找不到本机用户目录。");
            string key = WindowsIdentity.GetCurrent().User.Value;
            using (var hash = SHA256.Create())
                key += BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(Path.GetFullPath(profile).ToUpperInvariant())));
            bool first;
            using (var signal = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\OpenLabStock-" + key, out first)) {
                EventWaitHandle switching = null;
                try {
                    string upgrade = null;
                    if (!first) {
                        bool exclusive;
                        switching = new EventWaitHandle(false, EventResetMode.ManualReset,
                            @"Local\OpenLabStock-Upgrade-" + key, out exclusive);
                        if (!exclusive) { Error("正在准备升级。请完成已打开的升级提示。"); return 1; }
                        upgrade = ConfirmUpgrade(profile, signal);
                        if (upgrade == null) return 0;
                    }
                    using (var payload = new Payload(profile)) {
                        payload.Extract();
                        using (var context = new Portable(payload.Root, signal, switching, upgrade)) Application.Run(context);
                    }
                } finally { if (switching != null) switching.Dispose(); }
            }
            return Environment.ExitCode;
        } catch (Exception e) {
            Error("无法启动，请检查可用空间、用户目录和下载文件是否完整。\n" + e.Message);
            return 1;
        }
    }

    static void Error(string text)
    {
        if (quiet) Console.Error.WriteLine(text);
        else MessageBox.Show(text, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    static string DisplayVersion(Version v)
    {
        return String.Format("{0}.{1}.{2}-r{3}", v.Major, v.Minor, v.Build, v.Revision);
    }

    // r8 and earlier also hold the activation event. Identify their actual
    // runtime, even if the user moved or renamed the downloaded executable.
    static string ConfirmUpgrade(string profile, EventWaitHandle signal)
    {
        string home = Path.Combine(profile, "OpenLabStock");
        string marker = Path.Combine(home, "Warehouse", "launcher.pid");
        int pid;
        Version current;
        try {
            if (!Int32.TryParse(File.ReadAllText(marker), out pid) || pid <= 0) throw new InvalidDataException();
            using (var service = Process.GetProcessById(pid)) {
                string node = service.MainModule.FileName;
                string run = Directory.GetParent(node).Parent.FullName;
                Guid id;
                if (!Guid.TryParseExact(Path.GetFileName(run), "N", out id) ||
                    !String.Equals(node, Path.GetFullPath(Path.Combine(home, "Run", id.ToString("N"), "runtime", "node.exe")),
                        StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
                using (var reader = new StreamReader(Path.Combine(run, "BUILD.txt"))) {
                    var stamp = Regex.Match(reader.ReadLine() ?? "", @"^OpenLabStock: (\d{4})(\d{2})(\d{2})-r([1-9]\d*)$");
                    if (!stamp.Success) throw new InvalidDataException();
                    current = new Version(Int32.Parse(stamp.Groups[1].Value), Int32.Parse(stamp.Groups[2].Value),
                        Int32.Parse(stamp.Groups[3].Value), Int32.Parse(stamp.Groups[4].Value));
                }
            }
        } catch (Exception) {
            Error("无法确认已运行的版本。请等程序启动完成后重试，或保存登记并从通知区退出旧版后再打开。");
            return null;
        }
        if (current >= ThisVersion) {
            if (current > ThisVersion) Error("正在使用更新的 " + DisplayVersion(current) + "。将打开当前版本，保留现有数据。");
            signal.Set();
            return null;
        }
        string message = "正在使用 " + DisplayVersion(current) + "，要升级到 " + DisplayVersion(ThisVersion) + " 吗？\n\n"
            + "请先保存所有窗口中的登记。确认后会备份本机库存，退出旧版并打开新版。备份失败时旧版会继续运行。\n\n"
            + "选择“否”可继续使用旧版。";
        if (quiet || MessageBox.Show(message, "升级 OpenLabStock", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
            MessageBoxDefaultButton.Button2) != DialogResult.Yes) return null;
        return " --keep-existing --upgrade-from=" + pid + ":" + DisplayVersion(current) + ":" + DisplayVersion(ThisVersion);
    }

    Portable(string path, EventWaitHandle signal, EventWaitHandle switching, string upgrade)
    {
        root = path;
        activate = signal;
        upgrading = switching;
        tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        tray.Text = Title + (upgrade == null ? " · 正在启动" : " · 正在备份并切换版本");
        tray.DoubleClick += delegate { Send("open"); };
        menu.Items.Add("打开 OpenLabStock", null, delegate { Send("open"); });
        menu.Items.Add(new ToolStripSeparator());
        backup = menu.Items.Add("备份本机库存", null, delegate { RunTool(false); });
        reset = menu.Items.Add("重置本机管理员密码…", null, delegate { RunTool(true); });
        menu.Items.Add(new ToolStripSeparator());
        quit = menu.Items.Add("退出", null, delegate {
            stopping = true;
            tray.Text = Title + " · 正在安全退出";
            Send("stop");
        });
        backup.Enabled = reset.Enabled = false;
        tray.ContextMenuStrip = menu;
        StartServer(upgrade);
        tray.Visible = true;
        timer.Interval = 200;
        timer.Tick += CheckService;
        timer.Start();
    }

    ProcessStartInfo Command(string option)
    {
        var start = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"), "launcher.mjs " + option) {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        start.EnvironmentVariables.Remove("NODE_OPTIONS");
        start.EnvironmentVariables.Remove("NODE_PATH");
        return start;
    }

    void StartServer(string upgrade = null)
    {
        ready = browserError = false;
        lastError = null;
        service = new Process { StartInfo = Command("--portable-ui" + upgrade) };
        service.OutputDataReceived += delegate(object sender, DataReceivedEventArgs line) {
            if (line.Data == "OPENLABSTOCK_READY") ready = true;
            if (line.Data == "OPENLABSTOCK_BROWSER_ERROR") browserError = true;
        };
        service.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs line) {
            if (!String.IsNullOrWhiteSpace(line.Data)) lastError = line.Data;
        };
        service.Start();
        service.BeginOutputReadLine();
        service.BeginErrorReadLine();
    }

    void Send(string command)
    {
        if (busy || service.HasExited) return;
        try { service.StandardInput.WriteLine(command); }
        catch (IOException) { /* Exit is observed by the timer. */ }
    }

    void CheckService(object sender, EventArgs e)
    {
        if (busy) return;
        if (service.HasExited) {
            timer.Stop();
            tray.Visible = false;
            service.WaitForExit();
            Environment.ExitCode = service.ExitCode;
            if (service.ExitCode != 0) Error(lastError ?? "本机服务已停止，请重新打开软件。");
            ExitThread();
            return;
        }
        if (activate.WaitOne(0) && !stopping) Send("open");
        if (browserError && !stopping) {
            browserError = false;
            tray.ShowBalloonTip(5000, Title, "无法打开浏览器。请检查默认浏览器设置，再双击通知区图标。", ToolTipIcon.Warning);
        }
        backup.Enabled = reset.Enabled = ready && !stopping;
        quit.Enabled = !stopping;
        if (ready && !stopping) {
            tray.Text = Title + " " + DisplayVersion(ThisVersion) + " · 双击打开，右键管理";
            if (upgrading != null) {
                upgrading.Dispose();
                upgrading = null;
                tray.ShowBalloonTip(5000, "已升级到 " + DisplayVersion(ThisVersion), "库存已备份。请使用新打开的页面，或刷新旧页面。", ToolTipIcon.Info);
            }
        }
    }

    async void RunTool(bool recover)
    {
        if (!ready || busy || stopping || service.HasExited) return;
        busy = true;
        backup.Enabled = reset.Enabled = quit.Enabled = false;
        try {
            if (recover && MessageBox.Show("请先保存登记。将停止本机服务、备份库存并重置本机管理员密码。旧会话会退出，实验室网页密码不变。继续吗？",
                    Title, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            tray.Text = Title + (recover ? " · 正在重置" : " · 正在备份");
            using (var tool = Process.Start(Command(recover ? "--reset-owner-password" : "--backup --keep-existing"))) {
                var stdout = tool.StandardOutput.ReadToEndAsync();
                var stderr = tool.StandardError.ReadToEndAsync();
                if (recover) tool.StandardInput.WriteLine("Y");
                tool.StandardInput.Close();
                await Task.Run(() => tool.WaitForExit());
                string output = await stdout;
                string error = await stderr;
                if (tool.ExitCode != 0) { Error(error.Trim()); return; }
                if (recover) {
                    int index = output.LastIndexOf("登录账号：", StringComparison.Ordinal);
                    if (index >= 0) output = output.Substring(index);
                } else {
                    foreach (string line in output.Split('\n')) {
                        if (!line.StartsWith("备份完成：", StringComparison.Ordinal)) continue;
                        output = line.Trim() + "\n\n请将备份和同目录下的清单复制到另一台设备。";
                        break;
                    }
                }
                MessageBox.Show(output.Trim(), recover ? "请记下临时密码，关闭后重新登录" : "本机备份完成",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        } catch (Exception ex) { Error(ex.Message); }
        finally {
            if (recover && service.HasExited) {
                service.Dispose();
                try { StartServer(); }
                catch (Exception ex) { Error(ex.Message); Environment.ExitCode = 1; ExitThread(); }
            }
            busy = false;
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) {
            timer.Dispose();
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
            if (service != null) service.Dispose();
        }
        base.Dispose(disposing);
    }

    // A private, fresh directory per run. Never execute a previous run's files,
    // or remove a directory recursively. User data lives in Warehouse.
    sealed class Payload : IDisposable
    {
        public readonly string Root;
        readonly List<string> files = new List<string>();
        readonly HashSet<string> folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        public Payload(string profile)
        {
            Root = Path.Combine(profile, "OpenLabStock", "Run", Guid.NewGuid().ToString("N"));
        }

        public void Extract()
        {
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip")) {
                using (var hash = SHA256.Create()) {
                    if (BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "") != Build.Digest)
                        throw new InvalidDataException("文件校验失败，请重新下载便携版。");
                }
                stream.Position = 0;
                using (var zip = new ZipArchive(stream, ZipArchiveMode.Read)) {
                    if (Directory.Exists(Root)) throw new IOException("临时目录已存在。");
                    Directory.CreateDirectory(Root);
                    foreach (ZipArchiveEntry entry in zip.Entries) {
                        string name = entry.FullName.Replace('\\', '/');
                        if (!name.StartsWith(Build.Prefix, StringComparison.Ordinal) || name.Contains(":"))
                            throw new InvalidDataException("无效的程序包路径。");
                        if (name.EndsWith("/")) continue;
                        string target = Path.GetFullPath(Path.Combine(Root, name.Substring(Build.Prefix.Length)));
                        if (!target.StartsWith(Root + "\\", StringComparison.OrdinalIgnoreCase))
                            throw new InvalidDataException("无效的程序包路径。");
                        string parent = Path.GetDirectoryName(target);
                        Directory.CreateDirectory(parent);
                        for (string dir = parent; dir.Length > Root.Length; dir = Path.GetDirectoryName(dir))
                            folders.Add(dir);
                        using (var output = File.Open(target, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        using (var input = entry.Open()) {
                            files.Add(target);
                            input.CopyTo(output);
                        }
                    }
                }
            }
        }

        public void Dispose()
        {
            // Windows can keep the runtime image open briefly after the child exits.
            // Retry only our own remaining files, never walk the profile or block exit indefinitely.
            for (int attempt = 0; files.Count > 0 && attempt < 6; attempt++) {
                if (attempt > 0) Thread.Sleep(50 << (attempt - 1));
                for (int i = files.Count - 1; i >= 0; i--) {
                    try {
                        File.Delete(files[i]);
                        files.RemoveAt(i);
                    } catch (IOException) {} catch (UnauthorizedAccessException) {}
                }
            }
            var dirs = new List<string>(folders);
            dirs.Sort((a, b) => b.Length.CompareTo(a.Length));
            dirs.Add(Root);
            foreach (string dir in dirs) {
                try { Directory.Delete(dir, false); } catch (IOException) {} catch (UnauthorizedAccessException) {}
            }
        }
    }
}
