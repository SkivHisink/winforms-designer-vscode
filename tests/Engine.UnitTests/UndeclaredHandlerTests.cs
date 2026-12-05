using WinFormsDesigner.Engine;

namespace Engine.UnitTests;

/// <summary>
/// Before generated source is saved: every method it newly subscribes to an event (against the file on disk) must be
/// declared on the form class in the code that will be on disk with it. Read with the compiler's parser, so a method of
/// another class, code under an inactive #if, or comment-like text inside a string does not count.
/// </summary>
public sealed class UndeclaredHandlerTests
{
    private const string DesignerOnDisk = """
        namespace App
        {
            partial class Form1
            {
                private System.Windows.Forms.Button btnÉ;
                private void InitializeComponent()
                {
                    this.btnÉ = new System.Windows.Forms.Button();
                    this.btnÉ.Text = "/* not a comment */";
                    this.Load += new System.EventHandler(this.Form1_Load);
                }
            }
        }
        """;

    private static string Wired(string extra) =>
        DesignerOnDisk.Replace("this.Load += new System.EventHandler(this.Form1_Load);",
            "this.Load += new System.EventHandler(this.Form1_Load);\n                    " + extra);

    private const string Code = """
        namespace App
        {
            public partial class Form1 : System.Windows.Forms.Form
            {
                public Form1() { InitializeComponent(); }
                private void Form1_Load(object sender, System.EventArgs e) { }
                METHODS
            }
            internal static class Helper
            {
                public static void Elsewhere(object sender, System.EventArgs e) { }
            }
        }
        """;

    private static string CodeWith(string methods) => Code.Replace("METHODS", methods);

    [Fact]
    public void ANewSubscriptionTheCodeDeclares_IsNotReported()
    {
        string designer = Wired("this.btnÉ.Click += new System.EventHandler(this.btnÉ_Click);");
        Assert.Empty(DesignerEventEditor.UndeclaredNewHandlers(designer, DesignerOnDisk,
            new[] { CodeWith("private void btnÉ_Click(object sender, System.EventArgs e) { MessageBox.Show(\"/*\"); }") })!);
    }

    [Theory]
    [InlineData("this.btnÉ.Click += new System.EventHandler(this.btnÉ_Click);", "btnÉ_Click")]
    [InlineData("this.btnÉ.Click += btnÉ_Click;", "btnÉ_Click")]
    [InlineData("this.Custom += new System.Action<int, string>(this.OnCustom);", "OnCustom")]
    [InlineData("this.btnÉ.Click += this.Elsewhere;", "Elsewhere")] // declared only on another class
    public void ANewSubscriptionNoCodeDeclares_IsReported(string subscription, string method)
    {
        Assert.Equal(new[] { method }, DesignerEventEditor.UndeclaredNewHandlers(Wired(subscription), DesignerOnDisk,
            new[] { CodeWith("#if false\n        private void btnÉ_Click(object sender, System.EventArgs e) { }\n        private void OnCustom(int a, string b) { }\n#endif") }));
    }

    [Fact]
    public void AHandlerDeclaredInAnotherPartial_Counts()
    {
        string designer = Wired("this.btnÉ.Click += new System.EventHandler(this.btnÉ_Click);");
        string events = "namespace App { partial class Form1 { private void btnÉ_Click(object sender, System.EventArgs e) { } } }";
        Assert.Empty(DesignerEventEditor.UndeclaredNewHandlers(designer, DesignerOnDisk, new[] { CodeWith(""), events })!);
    }

    [Fact]
    public void ASubscriptionTheFileOnDiskAlreadyHas_IsNotTheDesignersDoing()
    {
        // Form1_Load is subscribed on disk too; the code no longer declaring it is the user's own change.
        Assert.Empty(DesignerEventEditor.UndeclaredNewHandlers(DesignerOnDisk, DesignerOnDisk, new[] { "namespace App { partial class Form1 { } }" })!);
        Assert.Equal(new[] { "Form1_Load" }, DesignerEventEditor.UndeclaredNewHandlers(DesignerOnDisk, null, new[] { "namespace App { partial class Form1 { } }" }));
    }

    [Fact]
    public void ASecondEventWiredToAMethodTheDiskAlreadySubscribes_IsChecked()
    {
        // Form1_Load is subscribed on disk; wiring Click to it as well is a new subscription, and the code that no
        // longer declares Form1_Load must refuse it. The same subscription spelled with or without `this.` is not new.
        var code = new[] { "namespace App { partial class Form1 { } }" };
        Assert.Equal(new[] { "Form1_Load" }, DesignerEventEditor.UndeclaredNewHandlers(
            Wired("this.btnÉ.Click += new System.EventHandler(this.Form1_Load);"), DesignerOnDisk, code));
        Assert.Empty(DesignerEventEditor.UndeclaredNewHandlers(
            DesignerOnDisk.Replace("this.Load += new System.EventHandler(this.Form1_Load);", "Load += Form1_Load;"), DesignerOnDisk, code)!);
    }

    [Fact]
    public void ALambdaSubscribesNoMethod()
    {
        Assert.Empty(DesignerEventEditor.UndeclaredNewHandlers(Wired("this.btnÉ.Click += (s, e) => { };"), DesignerOnDisk, new[] { CodeWith("") })!);
    }
}
