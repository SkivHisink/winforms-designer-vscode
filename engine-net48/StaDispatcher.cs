using System;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Windows.Forms;

namespace WinFormsDesigner.Engine.Net48
{
    /// <summary>Runs all WinForms work on one persistent STA thread inside the child domain. Mirrors the net9
    /// engine's StaDispatcher.</summary>
    public sealed class StaDispatcher
    {
        /// <summary>Prefix of the error a caller gets when the STA thread is waiting on a window a component opened.
        /// The host recognizes it, names the window and restarts the engine.</summary>
        public const string BlockedByWindowPrefix = "VENDOR_WINDOW_BLOCKED: ";

        private readonly System.Collections.Concurrent.BlockingCollection<Action> _queue =
            new System.Collections.Concurrent.BlockingCollection<Action>();
        private readonly int _blockedCheckMs;
        private volatile string? _blockedBy;

        /// <summary>The STA thread's Win32 id, for enumerating the windows it owns.</summary>
        public int ThreadId { get; private set; }

        /// <summary>Names the modal windows (other than this engine's own previews) the STA thread shows, or null. Asked
        /// only while a call has been running for longer than the check interval.</summary>
        public Func<string?>? BlockingWindowProbe { get; set; }

        /// <summary>Called once, with the window's name, when the thread is found blocked.</summary>
        public Action<string>? Blocked { get; set; }

        private int _blockedReported;

        public StaDispatcher(int blockedCheckMs = 12000)
        {
            _blockedCheckMs = Math.Max(10, blockedCheckMs);
            using (var started = new ManualResetEventSlim(false))
            {
                var t = new Thread(() => { ThreadId = RenderDesktop.CurrentThreadId(); started.Set(); Loop(); })
                {
                    IsBackground = true, Name = "winforms-net48-sta",
                };
                t.SetApartmentState(ApartmentState.STA);
                t.Start();
                started.Wait();
            }
        }

        private void Loop()
        {
            // NOTE: this thread does NOT choose its desktop — a thread inherits the PROCESS's, and an STA thread
            // cannot switch (COM's hidden window makes SetThreadDesktop refuse with ERROR_BUSY; measured). The whole
            // process is placed on the private render desktop at startup instead — see RenderDesktop.
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            // Never let WinForms answer an exception with its modal ThreadExceptionDialog. A vendor control that
            // throws inside a WndProc while we pump would otherwise open "Unhandled exception has occurred in your
            // application" — a MODAL window, so on the render desktop it would block this thread invisibly and wedge
            // the engine. Letting the exception travel instead surfaces it as a render failure the host can report.
            try { Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException); } catch { /* already set */ }
            foreach (var action in _queue.GetConsumingEnumerable()) action();
        }

        public T Invoke<T>(Func<T> func)
        {
            // A thread already waiting on such a window would hold every later call in the queue behind it.
            string? blockedBy = _blockedBy;
            if (blockedBy != null) throw new InvalidOperationException(BlockedByWindowPrefix + blockedBy);
            T result = default!;
            Exception? error = null;
            // Not disposed while the call can still be running: a call abandoned below sets it later.
            var done = new ManualResetEventSlim(false);
            var abandoned = new StrongBox<bool>();
            _queue.Add(() =>
            {
                try
                {
                    // A caller that was already told the thread is blocked must not have its work run afterwards.
                    if (!Volatile.Read(ref abandoned.Value)) result = func();
                }
                catch (Exception ex) { error = ex; }
                finally { done.Set(); }
            });
            // A component can open a modal window while it is constructed or realized: a vendor's trial or licence
            // notice, a message box. On the hidden render desktop nobody can answer it, so the call would wait until the
            // host gives up and only a generic timeout would be reported. When a call runs long and the thread shows
            // such a window, report the window by name instead. The window is left alone; the engine leaves.
            while (!done.Wait(_blockedCheckMs))
            {
                string? window = null;
                try { window = BlockingWindowProbe?.Invoke(); } catch { /* diagnostics only */ }
                if (string.IsNullOrWhiteSpace(window) || done.IsSet) continue; // finished while the probe looked
                Volatile.Write(ref abandoned.Value, true);
                _blockedBy = window;
                Console.Error.WriteLine("[engine:net48] a window a component opened is blocking the designer: " + window);
                if (Interlocked.Exchange(ref _blockedReported, 1) == 0) Blocked?.Invoke(window!);
                throw new InvalidOperationException(BlockedByWindowPrefix + window);
            }
            done.Dispose();
            if (error != null) throw error; // preserve the original exception (e.g. LicenseException) for the host
            return result;
        }
    }
}
