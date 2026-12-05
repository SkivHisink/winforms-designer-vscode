using System.IO;
using System.Linq;
using WinFormsDesigner.Engine.Net48;
using Xunit;

namespace Engine.Net48.UnitTests
{
    // The assembly facts of a vendor certification passport, read from metadata: identity, hash and architecture, and
    // the editors and designers the component types name. FakeVendor stands in for the suite here; the passport of a
    // real cohort is produced from its installed assemblies.
    public sealed class VendorPassportScannerTests
    {
        private static string VendorDirectory => Path.GetDirectoryName(typeof(FakeVendor.VendorEdit).Assembly.Location)!;

        [Fact]
        public void Scan_RecordsIdentityHashEditorsAndDesigners_WithoutConstructingAType()
        {
            var scan = new VendorPassportScanner().Scan(VendorDirectory, "", new[] { "FakeVendor", "Missing.Vendor.Assembly" });

            Assert.Null(scan.Error);
            var vendor = Assert.Single(scan.Assemblies, row => row.Name == "FakeVendor");
            Assert.Null(vendor.Error);
            Assert.Matches("^[0-9a-f]{64}$", vendor.Sha256);
            Assert.Equal(typeof(FakeVendor.VendorEdit).Assembly.GetName().Version!.ToString(), vendor.Version);
            Assert.True(vendor.ComponentTypes > 0);
            Assert.Contains("System.Design", vendor.References);
            Assert.Equal("not found", Assert.Single(scan.Assemblies, row => row.File == "Missing.Vendor.Assembly.dll").Error);

            Assert.Contains(scan.Editors, use => use.Type == "FakeVendor.VendorComplexValueEditor, FakeVendor"
                && use.BaseType == "System.Drawing.Design.UITypeEditor, System.Drawing" && use.DeclaredIn.SequenceEqual(new[] { "FakeVendor" }));
            Assert.Contains(scan.Editors, use => use.Type == "FakeVendor.VendorThresholdsEditor, FakeVendor");
            Assert.Contains(scan.Designers, use => use.Type == "FakeVendor.FancyButtonDesigner, FakeVendor");
        }

        [Fact]
        public void Scan_AMissingDirectory_IsAnError()
        {
            Assert.Equal("directory not found", new VendorPassportScanner().Scan(Path.Combine(VendorDirectory, "absent"), "").Error);
        }

        // A mixed-mode (C++/CLI) or native image is never loaded: loading one for execution runs its native start-up.
        [Fact]
        public void OnlyAnILOnlyImageIsLoaded()
        {
            Assert.True(VendorPassportScanner.IsILOnly(typeof(FakeVendor.VendorEdit).Assembly.Location));
            string native = Path.Combine(System.Environment.GetFolderPath(System.Environment.SpecialFolder.System), "kernel32.dll");
            Assert.False(VendorPassportScanner.IsILOnly(native));
            Assert.False(VendorPassportScanner.IsILOnly(Path.Combine(VendorDirectory, "absent.dll")));
        }
    }
}
