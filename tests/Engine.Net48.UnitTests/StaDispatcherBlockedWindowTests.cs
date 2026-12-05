using System;
using System.Threading;
using WinFormsDesigner.Engine.Net48;
using Xunit;

namespace Engine.Net48.UnitTests
{
    // A component that opens a modal window while it is constructed (a vendor's trial notice, a message box) blocks the
    // engine's STA thread on a desktop nobody sees. The dispatcher then reports that window by name instead of waiting
    // for the host's generic timeout, and fails every later call the same way, since they would queue behind it.
    // No window is created here: the probe stands in for the enumeration of the thread's windows.
    public sealed class StaDispatcherBlockedWindowTests
    {
        [Fact]
        public void ALongCallWithAWindowOnTheThread_IsReportedByThatWindow()
        {
            var dispatcher = new StaDispatcher(blockedCheckMs: 50);
            using (var release = new ManualResetEventSlim(false))
            {
                dispatcher.BlockingWindowProbe = () => "About DevExpress";
                var blocked = Assert.Throws<InvalidOperationException>(() => dispatcher.Invoke(() => { release.Wait(); return 1; }));
                Assert.Equal(StaDispatcher.BlockedByWindowPrefix + "About DevExpress", blocked.Message);

                var later = Assert.Throws<InvalidOperationException>(() => dispatcher.Invoke(() => 2));
                Assert.Equal(blocked.Message, later.Message);
                release.Set();
            }
        }

        [Fact]
        public void ACallQueuedBehindTheBlockedOne_IsRefusedAndNeverRuns()
        {
            var dispatcher = new StaDispatcher(blockedCheckMs: 50);
            string? reported = null;
            dispatcher.Blocked = window => reported = window;
            int queuedRan = 0;
            using (var release = new ManualResetEventSlim(false))
            using (var firstRunning = new ManualResetEventSlim(false))
            {
                var first = new Thread(() =>
                {
                    try { dispatcher.Invoke(() => { firstRunning.Set(); release.Wait(); return 1; }); } catch (InvalidOperationException) { }
                });
                first.Start();
                firstRunning.Wait();
                Exception? queuedError = null;
                var queued = new Thread(() =>
                {
                    try { dispatcher.Invoke(() => { Interlocked.Increment(ref queuedRan); return 2; }); }
                    catch (Exception ex) { queuedError = ex; }
                });
                queued.Start();
                Thread.Sleep(20); // the second call is queued behind the first
                dispatcher.BlockingWindowProbe = () => "Notice";
                queued.Join();
                first.Join();
                Assert.IsType<InvalidOperationException>(queuedError);
                Assert.Equal("Notice", reported);
                release.Set(); // the window goes away: the refused call must still not run
                Thread.Sleep(100);
                Assert.Equal(0, Volatile.Read(ref queuedRan));
            }
        }

        [Fact]
        public void ALongCallWithoutAWindow_KeepsWaitingAndReturns()
        {
            var dispatcher = new StaDispatcher(blockedCheckMs: 20);
            int probes = 0;
            dispatcher.BlockingWindowProbe = () => { Interlocked.Increment(ref probes); return null; };
            Assert.Equal(7, dispatcher.Invoke(() => { Thread.Sleep(150); return 7; }));
            Assert.True(probes > 0, "the probe was never asked while the call ran long");
            Assert.Equal(8, dispatcher.Invoke(() => 8));
        }

        [Fact]
        public void TheDispatcherThreadIsKnownAndAnExceptionStillTravels()
        {
            var dispatcher = new StaDispatcher();
            Assert.NotEqual(0, dispatcher.ThreadId);
            Assert.Equal(ApartmentState.STA, dispatcher.Invoke(() => Thread.CurrentThread.GetApartmentState()));
            var error = Assert.Throws<FormatException>(() => dispatcher.Invoke<int>(() => throw new FormatException("kept")));
            Assert.Equal("kept", error.Message);
        }
    }
}
