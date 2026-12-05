using System;
using System.IO;
using System.Linq;
using Microsoft.CodeAnalysis.CSharp;
using WinFormsDesigner.Engine;

namespace Engine.UnitTests;

/// <summary>
/// A font's GDI arguments through a grid edit. Visual Studio writes ordinary fonts with an explicit GdiCharSet
/// (<c>…, GraphicsUnit.Point, 0)</c>); the grid's font string has no place for it, so such a font was read-only. Where
/// the source writes the arguments as constants in the font's construction, the edit now carries them over.
/// </summary>
public sealed class FontCharSetEditTests
{
    private static readonly StaDispatcher Sta = new();

    private const string Form = """
        namespace Demo
        {
            partial class Form1
            {
                private System.Windows.Forms.Button button1;
                private void InitializeComponent()
                {
                    this.button1 = new System.Windows.Forms.Button();
                    this.SuspendLayout();
                    FONT
                    this.button1.Location = new System.Drawing.Point(10, 10);
                    this.button1.Name = "button1";
                    this.button1.Size = new System.Drawing.Size(120, 30);
                    this.button1.Text = "OK";
                    this.Controls.Add(this.button1);
                    this.Name = "Form1";
                    this.ResumeLayout(false);
                }
            }
        }
        """;

    private const string GridFont = "new System.Drawing.Font(\"Segoe UI\", 12F, System.Drawing.FontStyle.Bold)";

    private static string WithFont(string statements) => Form.Replace("FONT", statements);

    [Theory]
    [InlineData("new Font(\"Segoe UI\", 10.8F, FontStyle.Bold, GraphicsUnit.Point, 0)", 0, false)]
    [InlineData("new System.Drawing.Font(\"Tahoma\", 9F, System.Drawing.FontStyle.Regular, System.Drawing.GraphicsUnit.Point, ((byte)(204)))", 204, false)]
    [InlineData("new global::System.Drawing.Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point, (byte)128, true)", 128, true)]
    [InlineData("new Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point, 1, false)", 1, false)]
    public void Written_ReadsConstantGdiArguments(string value, int charSet, bool vertical)
    {
        var gdi = DesignerFontCharSet.Written(SyntaxFactory.ParseExpression(value));
        Assert.Equal(new DesignerFontCharSet.GdiArguments((byte)charSet, vertical), gdi);
    }

    [Theory]
    [InlineData("new Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point)")]          // no GDI arguments
    [InlineData("new Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point, charSet)")]  // not a constant
    [InlineData("new Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point, 256)")]      // not a byte
    [InlineData("new Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point, 0, vertical)")]
    [InlineData("new Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point, gdiCharSet: 0)")]
    [InlineData("new Demo.Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point, 0)")]   // another type
    [InlineData("this.otherFont")]
    public void Written_RefusesEveryOtherShape(string value)
    {
        Assert.Null(DesignerFontCharSet.Written(SyntaxFactory.ParseExpression(value)));
    }

    [Fact]
    public void Carry_KeepsTheReplacedFontsCharSet()
    {
        string? carried = DesignerFontCharSet.Carry(
            SyntaxFactory.ParseExpression("new Font(\"Segoe UI\", 10.8F, FontStyle.Bold, GraphicsUnit.Point, 0)"), GridFont, out string? refusal);

        Assert.Null(refusal);
        Assert.Equal("new System.Drawing.Font(\"Segoe UI\", 12F, System.Drawing.FontStyle.Bold, System.Drawing.GraphicsUnit.Point, 0)", carried);
    }

    [Fact]
    public void Carry_KeepsAVerticalFont()
    {
        string? carried = DesignerFontCharSet.Carry(SyntaxFactory.ParseExpression(
            "new System.Drawing.Font(\"Tahoma\", 9F, System.Drawing.FontStyle.Regular, System.Drawing.GraphicsUnit.Point, ((byte)(204)), true)"),
            GridFont, out _);

        Assert.Equal("new System.Drawing.Font(\"Segoe UI\", 12F, System.Drawing.FontStyle.Bold, System.Drawing.GraphicsUnit.Point, 204, true)", carried);
    }

    [Theory]
    [InlineData("new System.Drawing.Font(\"Tahoma\", 9F)")]                                                   // nothing to carry
    [InlineData("new Font(\"Tahoma\", 9F, FontStyle.Regular, GraphicsUnit.Point, 1)")]                         // the default
    [InlineData("this.otherFont")]                                                                              // not a construction
    public void Carry_LeavesTheGridValueAlone_WhenThereIsNothingToKeep(string replaced)
    {
        Assert.Equal(GridFont, DesignerFontCharSet.Carry(SyntaxFactory.ParseExpression(replaced), GridFont, out _));
    }

    [Fact]
    public void Carry_RefusesAFamilyGdiPlusWouldSubstitute()
    {
        string? carried = DesignerFontCharSet.Carry(
            SyntaxFactory.ParseExpression("new Font(\"Segoe UI\", 9F, FontStyle.Regular, GraphicsUnit.Point, 204)"),
            "new System.Drawing.Font(\"WFD Never Installed 523194FF\", 12F)", out string? refusal);

        Assert.Null(carried);
        Assert.NotNull(refusal);
    }

    [Fact]
    public void Literal_AFormThatAppliesResources_KeepsItsFontsReadOnly()
    {
        string src = WithFont("System.ComponentModel.ComponentResourceManager resources = new System.ComponentModel.ComponentResourceManager(typeof(Form1));\n"
            + "            this.button1.Font = new System.Drawing.Font(\"Tahoma\", 9F, System.Drawing.FontStyle.Regular, System.Drawing.GraphicsUnit.Point, ((byte)(204)));\n"
            + "            resources.ApplyResources(this.button1, \"button1\");");

        Assert.Empty(DesignerFontCharSet.Literal(src));
        Assert.NotEmpty(DesignerFontCharSet.Literal(WithFont(
            "this.button1.Font = new System.Drawing.Font(\"Tahoma\", 9F, System.Drawing.FontStyle.Regular, System.Drawing.GraphicsUnit.Point, ((byte)(204)));")));
    }

    [Fact]
    public void PropertyEdit_KeepsTheCharSetVisualStudioWrote()
    {
        string src = WithFont("this.button1.Font = new System.Drawing.Font(\"Tahoma\", 9F, System.Drawing.FontStyle.Regular, System.Drawing.GraphicsUnit.Point, ((byte)(204)));");

        var result = DesignerRenderer.ApplyPropertyEdit("Form1.Designer.cs", "button1", "Font", GridFont, src);

        Assert.True(result.Safe, result.Reason);
        Assert.Contains("this.button1.Font = new System.Drawing.Font(\"Segoe UI\", 12F, System.Drawing.FontStyle.Bold, System.Drawing.GraphicsUnit.Point, 204);", result.NewText);
    }

    [Theory]
    [InlineData("this.button1.Font = new System.Drawing.Font(\"Tahoma\", 9F, System.Drawing.FontStyle.Regular, System.Drawing.GraphicsUnit.Point, ((byte)(0)));", false)]
    [InlineData("this.button1.Font = new System.Drawing.Font(\"Tahoma\", 9F, System.Drawing.FontStyle.Regular, System.Drawing.GraphicsUnit.Point, ((byte)(204)));", false)]
    // The last write takes the charset from another font: nothing in its own construction to carry, so it stays read-only.
    [InlineData("this.button1.Font = new System.Drawing.Font(\"Tahoma\", 9F, System.Drawing.FontStyle.Regular, System.Drawing.GraphicsUnit.Point, ((byte)(204)));\n            this.button1.Font = new System.Drawing.Font(this.button1.Font, System.Drawing.FontStyle.Bold);", true)]
    public void Describe_AFontWithGdiArguments_IsEditableOnlyWhereTheEditCanKeepThem(string statements, bool readOnly)
    {
        string dir = Path.Combine(Path.GetTempPath(), "wfd-fontcharset-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            string file = Path.Combine(dir, "Form1.Designer.cs");
            string src = WithFont(statements);
            File.WriteAllText(file, src);

            var component = Sta.Invoke(() => DesignerRenderer.DescribeComponent(file, "button1", null, src));

            var font = Assert.Single(component!.Properties, p => p.Name == "Font");
            Assert.Equal(readOnly, font.ReadOnly);
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { /* best effort */ }
        }
    }
}
