using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using WinFormsDesigner.Engine;

namespace Engine.UnitTests;

/// <summary>
/// The DevExpress <c>GridView.Columns</c> editor works on source text alone: the owner, the array and each column are
/// recognised by their qualified DevExpress type names, so no DevExpress assembly is loaded. These cover the shape
/// Visual Studio's DevExpress designer writes for .NET Framework projects (<c>this.</c>, multi-line AddRange) and for
/// .NET 6+ projects (no <c>this.</c>, one-line AddRange), the fail-closed refusals, and the minimality gate.
/// </summary>
public sealed class VendorGridColumnEditorTests
{
    private const string Classic = """
        namespace Demo
        {
            partial class Form1
            {
                private System.ComponentModel.IContainer components = null;

                #region Windows Form Designer generated code

                private void InitializeComponent()
                {
                    this.gridControl1 = new DevExpress.XtraGrid.GridControl();
                    this.gridView1 = new DevExpress.XtraGrid.Views.Grid.GridView();
                    this.colName = new DevExpress.XtraGrid.Columns.GridColumn();
                    this.colAge = new DevExpress.XtraGrid.Columns.GridColumn();
                    this.colCity = new DevExpress.XtraGrid.Columns.GridColumn();
                    ((System.ComponentModel.ISupportInitialize)(this.gridControl1)).BeginInit();
                    ((System.ComponentModel.ISupportInitialize)(this.gridView1)).BeginInit();
                    this.SuspendLayout();
                    //
                    // gridControl1
                    //
                    this.gridControl1.Location = new System.Drawing.Point(12, 12);
                    this.gridControl1.MainView = this.gridView1;
                    this.gridControl1.Name = "gridControl1";
                    this.gridControl1.Size = new System.Drawing.Size(400, 200);
                    this.gridControl1.TabIndex = 0;
                    this.gridControl1.ViewCollection.AddRange(new DevExpress.XtraGrid.Views.Base.BaseView[] {
                    this.gridView1});
                    //
                    // gridView1
                    //
                    this.gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] {
                    this.colName,
                    this.colAge,
                    this.colCity});
                    this.gridView1.GridControl = this.gridControl1;
                    this.gridView1.Name = "gridView1";
                    //
                    // colName
                    //
                    this.colName.Caption = "Name";
                    this.colName.FieldName = "Name";
                    this.colName.Name = "colName";
                    this.colName.Visible = true;
                    this.colName.VisibleIndex = 0;
                    this.colName.Width = 120;
                    //
                    // colAge
                    //
                    this.colAge.Caption = "Age";
                    this.colAge.FieldName = "Age";
                    this.colAge.Name = "colAge";
                    //
                    // colCity
                    //
                    this.colCity.Caption = "City";
                    this.colCity.FieldName = "City";
                    this.colCity.Name = "colCity";
                    this.colCity.Visible = true;
                    this.colCity.VisibleIndex = 1;
                    //
                    // Form1
                    //
                    this.ClientSize = new System.Drawing.Size(424, 224);
                    this.Controls.Add(this.gridControl1);
                    this.Name = "Form1";
                    ((System.ComponentModel.ISupportInitialize)(this.gridControl1)).EndInit();
                    ((System.ComponentModel.ISupportInitialize)(this.gridView1)).EndInit();
                    this.ResumeLayout(false);
                }

                #endregion

                private DevExpress.XtraGrid.GridControl gridControl1;
                private DevExpress.XtraGrid.Views.Grid.GridView gridView1;
                private DevExpress.XtraGrid.Columns.GridColumn colName;
                private DevExpress.XtraGrid.Columns.GridColumn colAge;
                private DevExpress.XtraGrid.Columns.GridColumn colCity;
            }
        }
        """;

    private const string Simplified = """
        namespace Demo;

        partial class Form1
        {
            private System.ComponentModel.IContainer components = null;

            private void InitializeComponent()
            {
                gridControl1 = new DevExpress.XtraGrid.GridControl();
                gridView1 = new DevExpress.XtraGrid.Views.Grid.GridView();
                colName = new DevExpress.XtraGrid.Columns.GridColumn();
                colAge = new DevExpress.XtraGrid.Columns.GridColumn();
                ((System.ComponentModel.ISupportInitialize)gridControl1).BeginInit();
                ((System.ComponentModel.ISupportInitialize)gridView1).BeginInit();
                SuspendLayout();
                //
                // gridControl1
                //
                gridControl1.Location = new Point(12, 12);
                gridControl1.MainView = gridView1;
                gridControl1.Name = "gridControl1";
                gridControl1.Size = new Size(400, 200);
                gridControl1.TabIndex = 0;
                gridControl1.ViewCollection.AddRange(new DevExpress.XtraGrid.Views.Base.BaseView[] { gridView1 });
                //
                // gridView1
                //
                gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] { colName, colAge });
                gridView1.GridControl = gridControl1;
                gridView1.Name = "gridView1";
                //
                // colName
                //
                colName.Caption = "Name";
                colName.FieldName = "Name";
                colName.Name = "colName";
                colName.Visible = true;
                colName.VisibleIndex = 0;
                colName.Width = 120;
                //
                // colAge
                //
                colAge.Caption = "Age";
                colAge.FieldName = "Age";
                colAge.Name = "colAge";
                //
                // Form1
                //
                AutoScaleDimensions = new SizeF(7F, 15F);
                AutoScaleMode = AutoScaleMode.Font;
                ClientSize = new Size(424, 224);
                Controls.Add(gridControl1);
                Name = "Form1";
                ((System.ComponentModel.ISupportInitialize)gridControl1).EndInit();
                ((System.ComponentModel.ISupportInitialize)gridView1).EndInit();
                ResumeLayout(false);
            }

            private DevExpress.XtraGrid.GridControl gridControl1;
            private DevExpress.XtraGrid.Views.Grid.GridView gridView1;
            private DevExpress.XtraGrid.Columns.GridColumn colName;
            private DevExpress.XtraGrid.Columns.GridColumn colAge;
        }
        """;

    private const string EmptyView = """
        namespace Demo
        {
            partial class Form1
            {
                private void InitializeComponent()
                {
                    this.gridControl1 = new DevExpress.XtraGrid.GridControl();
                    this.gridView1 = new DevExpress.XtraGrid.Views.Grid.GridView();
                    ((System.ComponentModel.ISupportInitialize)(this.gridControl1)).BeginInit();
                    ((System.ComponentModel.ISupportInitialize)(this.gridView1)).BeginInit();
                    this.SuspendLayout();
                    //
                    // gridControl1
                    //
                    this.gridControl1.MainView = this.gridView1;
                    this.gridControl1.Name = "gridControl1";
                    this.gridControl1.ViewCollection.AddRange(new DevExpress.XtraGrid.Views.Base.BaseView[] {
                    this.gridView1});
                    //
                    // gridView1
                    //
                    this.gridView1.GridControl = this.gridControl1;
                    this.gridView1.Name = "gridView1";
                    //
                    // Form1
                    //
                    this.Controls.Add(this.gridControl1);
                    this.Name = "Form1";
                    ((System.ComponentModel.ISupportInitialize)(this.gridControl1)).EndInit();
                    ((System.ComponentModel.ISupportInitialize)(this.gridView1)).EndInit();
                    this.ResumeLayout(false);
                }

                private DevExpress.XtraGrid.GridControl gridControl1;
                private DevExpress.XtraGrid.Views.Grid.GridView gridView1;
            }
        }
        """;

    private static readonly string[] ClassicIds = ["colName", "colAge", "colCity"];

    private static string Lf(string s) => s.Replace("\r\n", "\n");

    private static string Crlf(string s) => Lf(s).Replace("\n", "\r\n");

    private static VendorGridColumnItem Col(string id, string caption, string field, bool visible = true, int width = 0) =>
        new() { Id = id, Caption = caption, FieldName = field, Visible = visible, Width = width };

    private static VendorGridColumnItem[] ClassicAsListed() =>
    [
        Col("colName", "Name", "Name", width: 120),
        Col("colAge", "Age", "Age", visible: false),
        Col("colCity", "City", "City"),
    ];

    private static string Edit(string source, params VendorGridColumnItem[] desired)
    {
        var edit = DesignerVendorGridColumnEditor.SetColumns(source, "gridView1", desired);
        Assert.True(edit.Mode != EditMode.Failed, edit.Reason);
        Assert.True(DesignerVendorGridColumnEditor.OnlyColumnsChanged(source, edit.NewText, "gridView1"));
        Assert.DoesNotContain(CSharpSyntaxTree.ParseText(edit.NewText).GetDiagnostics(),
            d => d.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error);
        return edit.NewText;
    }

    private static string Refusal(string source, params VendorGridColumnItem[] desired)
    {
        var edit = DesignerVendorGridColumnEditor.SetColumns(source, "gridView1", desired);
        Assert.Equal(EditMode.Failed, edit.Mode);
        return edit.Reason;
    }

    // ---- read ----

    [Fact]
    public void ListsTheClassicStyleInCollectionOrder()
    {
        var result = DesignerVendorGridColumnEditor.ListColumns(Lf(Classic), "gridView1");

        Assert.True(result.Ok, result.Reason);
        Assert.Equal(ClassicIds, result.Columns.Select(c => c.Id));
        var name = result.Columns[0];
        Assert.Equal(("Name", "Name", true, 120), (name.Caption, name.FieldName, name.Visible, name.Width));
        var age = result.Columns[1];
        Assert.Equal(("Age", "Age", false, 0), (age.Caption, age.FieldName, age.Visible, age.Width));
        var city = result.Columns[2];
        Assert.Equal(("City", "City", true, 0), (city.Caption, city.FieldName, city.Visible, city.Width));
    }

    [Fact]
    public void ListsTheSimplifiedStyle()
    {
        var result = DesignerVendorGridColumnEditor.ListColumns(Lf(Simplified), "gridView1");

        Assert.True(result.Ok, result.Reason);
        Assert.Equal(new[] { "colName", "colAge" }, result.Columns.Select(c => c.Id));
        Assert.True(result.Columns[0].Visible);
        Assert.Equal(120, result.Columns[0].Width);
        Assert.False(result.Columns[1].Visible);
    }

    [Fact]
    public void AcceptsGlobalQualifiedTypesAndKeepsTheirSpelling()
    {
        string global = Lf(Classic).Replace("new DevExpress.XtraGrid.", "new global::DevExpress.XtraGrid.");
        Assert.True(DesignerVendorGridColumnEditor.ListColumns(global, "gridView1").Ok);

        string edited = Edit(global, [.. ClassicAsListed(), Col("", "Email", "Email")]);

        Assert.Contains("this.gridView1.Columns.AddRange(new global::DevExpress.XtraGrid.Columns.GridColumn[] {", edited);
        Assert.Contains("this.colName = new global::DevExpress.XtraGrid.Columns.GridColumn();", edited);
        Assert.Contains("this.gridColumn1 = new DevExpress.XtraGrid.Columns.GridColumn();", edited);
    }

    [Theory]
    [InlineData("this.colAge.OptionsColumn.AllowEdit = false;", "OptionsColumn.AllowEdit")]
    [InlineData("this.colAge.DisplayFormat.FormatString = \"N0\";", "DisplayFormat.FormatString")]
    [InlineData("this.colAge.UnboundType = DevExpress.Data.UnboundColumnType.Integer;", "UnboundType")]
    [InlineData("this.colAge.ColumnEdit = this.repositoryItemSpinEdit1;", "ColumnEdit")]
    [InlineData("this.colAge.AppearanceCell.Options.UseTextOptions = true;", "AppearanceCell.Options.UseTextOptions")]
    [InlineData("this.colAge.Summary.AddRange(new DevExpress.XtraGrid.GridSummaryItem[] { });", "Summary")]
    public void RefusesAColumnWithAnUnmodelledPropertyAndNamesIt(string statement, string property)
    {
        string source = Lf(Classic).Replace(
            "this.colAge.Name = \"colAge\";",
            "this.colAge.Name = \"colAge\";\n            " + statement);

        var result = DesignerVendorGridColumnEditor.ListColumns(source, "gridView1");

        Assert.False(result.Ok);
        Assert.Contains("colAge", result.Reason);
        Assert.Contains(property, result.Reason);
        Assert.Contains(property, Refusal(source, ClassicAsListed()));
    }

    [Theory]
    [InlineData("this.colAge.Name = \"colAge\";", "this.colAge.Name = \"colAge\";\n            this.colAge.Visible = false;", "colAge.Visible")]
    [InlineData("this.colCity.VisibleIndex = 1;", "this.colCity.VisibleIndex = 0;", "colCity.VisibleIndex")]
    [InlineData("this.colCity.VisibleIndex = 1;", "", "colCity.Visible")]
    [InlineData("this.colName.Width = 120;", "this.colName.Width = 0;", "colName.Width")]
    [InlineData("this.colName.Caption = \"Name\";", "this.colName.Caption = resources.GetString(\"colName.Caption\");", "colName.Caption")]
    [InlineData("this.colAge.Name = \"colAge\";", "this.colAge.Name = \"colAge\";\n            resources.ApplyResources(this.colAge, \"colAge\");", "colAge")]
    [InlineData("this.colName.Name = \"colName\";", "this.colName.Name = \"name\";", "colName.Name")]
    public void RefusesShapesTheItemModelCannotCarryBack(string find, string replace, string named)
    {
        string source = Lf(Classic).Replace(find, replace);

        var result = DesignerVendorGridColumnEditor.ListColumns(source, "gridView1");

        Assert.False(result.Ok);
        Assert.Contains(named, result.Reason);
    }

    // ---- owner ----

    [Fact]
    public void RefusesAnOwnerThatIsNotAGridViewWithAGridColumnArray()
    {
        string classic = Lf(Classic);
        // the GridControl owns views, not columns
        Assert.False(DesignerVendorGridColumnEditor.ListColumns(classic, "gridControl1").Ok);
        Assert.Equal(EditMode.Failed, DesignerVendorGridColumnEditor.SetColumns(classic, "gridControl1", ClassicAsListed()).Mode);
        // a banded view's columns are another type
        string banded = classic.Replace(
            "new DevExpress.XtraGrid.Columns.GridColumn[] {",
            "new DevExpress.XtraGrid.Views.BandedGrid.BandedGridColumn[] {");
        Assert.Contains("GridColumn[]", DesignerVendorGridColumnEditor.ListColumns(banded, "gridView1").Reason);
        // a view built as something else
        string other = classic.Replace(
            "this.gridView1 = new DevExpress.XtraGrid.Views.Grid.GridView();",
            "this.gridView1 = new DevExpress.XtraGrid.Views.Card.CardView();");
        Assert.False(DesignerVendorGridColumnEditor.ListColumns(other, "gridView1").Ok);
        // an unqualified type name is not resolved here
        string unqualified = classic.Replace(
            "this.colAge = new DevExpress.XtraGrid.Columns.GridColumn();",
            "this.colAge = new GridColumn();");
        Assert.False(DesignerVendorGridColumnEditor.ListColumns(unqualified, "gridView1").Ok);

        const string dataGridView = """
            namespace Demo
            {
                partial class GridForm
                {
                    private System.Windows.Forms.DataGridView grid;
                    private System.Windows.Forms.DataGridViewTextBoxColumn amountColumn;

                    private void InitializeComponent()
                    {
                        this.grid = new System.Windows.Forms.DataGridView();
                        this.amountColumn = new System.Windows.Forms.DataGridViewTextBoxColumn();
                        this.grid.Columns.AddRange(new System.Windows.Forms.DataGridViewColumn[] {
                            this.amountColumn});
                        this.amountColumn.HeaderText = "Amount";
                        this.amountColumn.Name = "amountColumn";
                    }
                }
            }
            """;
        Assert.False(DesignerVendorGridColumnEditor.ListColumns(dataGridView, "grid").Ok);
        Assert.Equal(EditMode.Failed, DesignerVendorGridColumnEditor.SetColumns(dataGridView, "grid", [Col("amountColumn", "Amount", "")]).Mode);
    }

    [Fact]
    public void RefusesAnotherRouteIntoTheCollection()
    {
        string source = Lf(Classic).Replace(
            "this.gridView1.GridControl = this.gridControl1;",
            "this.gridView1.GridControl = this.gridControl1;\n            this.gridView1.Columns.AddVisible(\"Email\");");

        var result = DesignerVendorGridColumnEditor.ListColumns(source, "gridView1");

        Assert.False(result.Ok);
        Assert.Contains("gridView1.Columns", result.Reason);
    }

    // ---- write ----

    [Fact]
    public void AnUnchangedListLeavesTheFileByteForByte()
    {
        string source = Lf(Classic);
        Assert.Equal(source, Edit(source, ClassicAsListed()));
    }

    [Fact]
    public void RenamesCaptionAndFieldNameOnTheirOwnLines()
    {
        string source = Lf(Classic);
        var desired = ClassicAsListed();
        desired[0].Caption = "Full name";
        desired[0].FieldName = "FullName";

        string edited = Edit(source, desired);

        var before = source.Split('\n');
        var after = edited.Split('\n');
        Assert.Equal(before.Length, after.Length);
        var changed = before.Zip(after).Where(p => p.First != p.Second).ToList();
        Assert.Equal(2, changed.Count);
        Assert.Equal("            this.colName.Caption = \"Full name\";", changed[0].Second);
        Assert.Equal("            this.colName.FieldName = \"FullName\";", changed[1].Second);
    }

    [Fact]
    public void ReorderRewritesTheAddRangeOrderAndVisibleIndexOnly()
    {
        string source = Lf(Classic);
        var listed = ClassicAsListed();

        string edited = Edit(source, listed[2], listed[1], listed[0]);

        Assert.Contains("""
            this.gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] {
            this.colCity,
            this.colAge,
            this.colName});
            """.Replace("\r\n", "\n"), Unindent(edited));
        Assert.Contains("this.colCity.VisibleIndex = 0;", edited);
        Assert.Contains("this.colName.VisibleIndex = 1;", edited);
        // each column's block stays where it was, under its own separator
        AssertOrder(edited, "// colName", "this.colName.Caption", "// colAge", "this.colAge.Caption", "// colCity", "this.colCity.Caption");
        AssertOrder(edited, "// gridView1", "this.gridView1.Columns.AddRange");
        AssertOutsideColumnsUnchanged(source, edited, ClassicIds);

        var back = DesignerVendorGridColumnEditor.ListColumns(edited, "gridView1");
        Assert.Equal(new[] { "colCity", "colAge", "colName" }, back.Columns.Select(c => c.Id));
    }

    [Fact]
    public void HidingAColumnRemovesItsVisibleLinesAndRenumbersTheRest()
    {
        string source = Lf(Classic);
        var desired = ClassicAsListed();
        desired[0].Visible = false;

        string edited = Edit(source, desired);

        Assert.DoesNotContain("this.colName.Visible", edited);
        Assert.Contains("this.colName.Width = 120;", edited);
        Assert.Contains("this.colCity.VisibleIndex = 0;", edited);
        Assert.DoesNotContain("this.colCity.VisibleIndex = 1;", edited);
        AssertOutsideColumnsUnchanged(source, edited, ClassicIds);

        var back = DesignerVendorGridColumnEditor.ListColumns(edited, "gridView1");
        Assert.False(back.Columns[0].Visible);
        Assert.True(back.Columns[2].Visible);
    }

    [Fact]
    public void AddsAColumnWithFieldConstructionCollectionEntryAndBlock()
    {
        string source = Lf(Classic);

        string edited = Edit(source, [.. ClassicAsListed(), Col("", "Email", "Email", width: 160)]);

        AssertOrder(edited,
            "private DevExpress.XtraGrid.Columns.GridColumn colCity;",
            "private DevExpress.XtraGrid.Columns.GridColumn gridColumn1;");
        AssertOrder(edited,
            "this.colCity = new DevExpress.XtraGrid.Columns.GridColumn();",
            "this.gridColumn1 = new DevExpress.XtraGrid.Columns.GridColumn();",
            "((System.ComponentModel.ISupportInitialize)(this.gridControl1)).BeginInit();");
        Assert.Contains("this.colCity,\nthis.gridColumn1});", Unindent(edited));
        Assert.Contains("""
            //
            // gridColumn1
            //
            this.gridColumn1.Caption = "Email";
            this.gridColumn1.FieldName = "Email";
            this.gridColumn1.Name = "gridColumn1";
            this.gridColumn1.Visible = true;
            this.gridColumn1.VisibleIndex = 2;
            this.gridColumn1.Width = 160;
            //
            // Form1
            """.Replace("\r\n", "\n"), Unindent(edited).Replace("// \n", "//\n"));
        AssertOutsideColumnsUnchanged(source, edited, [.. ClassicIds, "gridColumn1"]);

        var back = DesignerVendorGridColumnEditor.ListColumns(edited, "gridView1");
        Assert.True(back.Ok, back.Reason);
        Assert.Equal("gridColumn1", back.Columns[3].Id);
    }

    [Fact]
    public void AddsTheFirstColumnToAnEmptyViewInsideTheViewsBlock()
    {
        string empty = Lf(EmptyView);
        var listed = DesignerVendorGridColumnEditor.ListColumns(empty, "gridView1");
        Assert.True(listed.Ok, listed.Reason);
        Assert.Empty(listed.Columns);

        string edited = Edit(empty, Col("", "Name", "Name"));

        AssertOrder(edited,
            "this.gridView1 = new DevExpress.XtraGrid.Views.Grid.GridView();",
            "this.gridColumn1 = new DevExpress.XtraGrid.Columns.GridColumn();",
            "// gridView1",
            "this.gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] {",
            "this.gridView1.GridControl = this.gridControl1;",
            "this.gridView1.Name = \"gridView1\";",
            "// gridColumn1",
            "this.gridColumn1.VisibleIndex = 0;",
            "// Form1");
        AssertOrder(edited,
            "private DevExpress.XtraGrid.Views.Grid.GridView gridView1;",
            "private DevExpress.XtraGrid.Columns.GridColumn gridColumn1;");
    }

    [Fact]
    public void RemovesAColumnCompletely()
    {
        string source = Lf(Classic);
        var listed = ClassicAsListed();

        string edited = Edit(source, listed[0], listed[2]);

        Assert.DoesNotContain("colAge", edited);
        Assert.Contains("this.colName,\nthis.colCity});", Unindent(edited));
        // colAge was hidden, so nothing else renumbers
        Assert.Contains("this.colCity.VisibleIndex = 1;", edited);
        AssertOutsideColumnsUnchanged(source, edited, ClassicIds);
    }

    [Fact]
    public void RemovingEveryColumnKeepsTheViewsBlockHeader()
    {
        string source = Lf(Classic);

        string edited = Edit(source);

        Assert.DoesNotContain("Columns.AddRange", edited);
        foreach (var id in ClassicIds) Assert.DoesNotContain(id, edited);
        AssertOrder(edited, "// gridView1", "this.gridView1.GridControl = this.gridControl1;");
        AssertOutsideColumnsUnchanged(source, edited, ClassicIds);
    }

    [Fact]
    public void RefusesToRemoveAColumnReferencedElsewhereInTheForm()
    {
        string sorted = Lf(Classic).Replace(
            "this.gridView1.GridControl = this.gridControl1;",
            "this.gridView1.GridControl = this.gridControl1;\n            this.gridView1.SortInfo.AddRange(new DevExpress.XtraGrid.Columns.GridColumnSortInfo[] {\n            new DevExpress.XtraGrid.Columns.GridColumnSortInfo(this.colAge, DevExpress.Data.ColumnSortOrder.Ascending)});");
        // a column used as a value elsewhere is still listed and editable...
        Assert.True(DesignerVendorGridColumnEditor.ListColumns(sorted, "gridView1").Ok);
        var listed = ClassicAsListed();
        listed[1].Caption = "Years";
        Edit(sorted, listed);
        // ...but not removable
        Assert.Contains("referenced outside", Refusal(sorted, listed[0], listed[2]));

        string helper = Lf(Classic).TrimEnd().TrimEnd('}') + """
                partial class Form1
                {
                    private void Prepare() { this.colAge.BestFit(); }
                }
            }
            """.Replace("\r\n", "\n");
        Assert.Contains("referenced outside", Refusal(helper, listed[0], listed[2]));

        // `@colAge` is the same identifier as `colAge`.
        string escaped = sorted.Replace("GridColumnSortInfo(this.colAge,", "GridColumnSortInfo(this.@colAge,");
        Assert.Contains("referenced outside", Refusal(escaped, listed[0], listed[2]));
    }

    [Fact]
    public void RefusesSeveralCallsWithOtherStatementsBetweenThem()
    {
        // Rewriting writes one call where the first stood; the statement between the calls would then see both columns.
        string split = Lf(Classic).Replace(
            "this.gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] {\n            this.colName,\n            this.colAge,\n            this.colCity});",
            "this.gridView1.Columns.Add(this.colName);\n            this.gridView1.Name = \"gridView1\";\n            this.gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] {\n            this.colAge,\n            this.colCity});");
        Assert.NotEqual(Lf(Classic), split);
        var listed = DesignerVendorGridColumnEditor.ListColumns(split, "gridView1");
        Assert.False(listed.Ok);
        Assert.Contains("other statements between them", listed.Reason);
    }

    [Fact]
    public void RefusesToRemoveAColumnSharingAFieldDeclarationOrDeclaredInAnotherPartial()
    {
        var listed = ClassicAsListed();
        string shared = Lf(Classic)
            .Replace("        private DevExpress.XtraGrid.Columns.GridColumn colAge;\n", "")
            .Replace("private DevExpress.XtraGrid.Columns.GridColumn colCity;", "private DevExpress.XtraGrid.Columns.GridColumn colAge, colCity;");
        Assert.True(DesignerVendorGridColumnEditor.ListColumns(shared, "gridView1").Ok);
        Assert.Contains("shares a field declaration", Refusal(shared, listed[0], listed[2]));

        string sibling = Lf(Classic).Replace("        private DevExpress.XtraGrid.Columns.GridColumn colAge;\n", "")
            .TrimEnd().TrimEnd('}') + """
                partial class Form1
                {
                    private DevExpress.XtraGrid.Columns.GridColumn colAge;
                }
            }
            """.Replace("\r\n", "\n");
        Assert.True(DesignerVendorGridColumnEditor.ListColumns(sibling, "gridView1").Ok);
        Assert.Contains("another partial", Refusal(sibling, listed[0], listed[2]));
    }

    [Fact]
    public void RefusesUnknownDuplicateAndNegativeWidthEntries()
    {
        string source = Lf(Classic);
        var listed = ClassicAsListed();
        Assert.Contains("unknown column id", Refusal(source, [.. listed, Col("colMissing", "x", "x")]));
        Assert.Contains("duplicate column id", Refusal(source, [.. listed, listed[0]]));
        Assert.Contains("negative", Refusal(source, Col("colName", "Name", "Name", width: -5), listed[1], listed[2]));
    }

    [Fact]
    public void EmitsCaptionsAsLiteralsNotSource()
    {
        string source = Lf(Classic);
        var desired = ClassicAsListed();
        desired[0].Caption = "Say \"hi\"\"; System.IO.File.Delete(\"x\"); //";

        string edited = Edit(source, desired);

        Assert.Contains("""this.colName.Caption = "Say \"hi\"\"; System.IO.File.Delete(\"x\"); //";""", edited);
        var back = DesignerVendorGridColumnEditor.ListColumns(edited, "gridView1");
        Assert.Equal(desired[0].Caption, back.Columns[0].Caption);
        Assert.Equal(StatementCount(source), StatementCount(edited));
    }

    // ---- simplified style ----

    [Fact]
    public void KeepsTheSimplifiedStyleWhenEditingAndAdding()
    {
        string source = Lf(Simplified);

        string edited = Edit(source, Col("colName", "Full name", "Name", width: 120), Col("colAge", "Age", "Age", visible: false), Col("", "Email", "Email"));

        Assert.DoesNotContain("this.", edited);
        Assert.Contains("        colName.Caption = \"Full name\";", edited);
        Assert.Contains("        gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] { colName, colAge, gridColumn1 });", edited);
        Assert.Contains("        gridColumn1 = new DevExpress.XtraGrid.Columns.GridColumn();", edited);
        Assert.Contains("        gridColumn1.VisibleIndex = 1;", edited);
        Assert.Contains("    private DevExpress.XtraGrid.Columns.GridColumn gridColumn1;", edited);
        AssertOrder(edited, "// colAge", "colAge.Name", "// gridColumn1", "gridColumn1.Caption", "// Form1");
        AssertOutsideColumnsUnchanged(source, edited, ["colName", "colAge", "gridColumn1"]);
    }

    // ---- gate ----

    [Fact]
    public void TheMinimalityGateRejectsATamperedEdit()
    {
        string source = Lf(Classic);
        var desired = ClassicAsListed();
        desired[1].Caption = "Years";
        string edited = Edit(source, desired);

        Assert.False(Gate(source, edited.Replace("this.gridView1.Name = \"gridView1\";", "this.gridView1.Name = \"view\";")));
        Assert.False(Gate(source, edited.Replace("this.colAge.Caption = \"Years\";", "this.colAge.Caption = \"Years\";\n            this.colAge.OptionsColumn.AllowEdit = false;")));
        Assert.False(Gate(source, edited.Replace("this.colAge.Caption = \"Years\";", "this.colAge.Caption = \"Years\";\n            this.colAge.Width = 0;")));
        Assert.False(Gate(source, "using System;\n" + edited));
        Assert.False(Gate(source, edited.Replace("private System.ComponentModel.IContainer components = null;", "private System.ComponentModel.IContainer components;")));
        Assert.False(Gate(source, edited.Replace("private DevExpress.XtraGrid.Columns.GridColumn colAge;", "public DevExpress.XtraGrid.Columns.GridColumn colAge;")));
        Assert.False(Gate(source, edited.Replace("this.ClientSize = new System.Drawing.Size(424, 224);\n", "")));
        Assert.False(Gate(source, edited.Replace("            // Form1\n", "            // set up the form\n")));
        // a column dropped from the collection while its statements stay behind
        Assert.False(Gate(source, edited.Replace("this.colAge,\n", "")));
        Assert.True(Gate(source, edited));

        static bool Gate(string original, string tampered) =>
            DesignerVendorGridColumnEditor.OnlyColumnsChanged(original, tampered, "gridView1");
    }

    [Fact]
    public void TheRendererWrapperGatesTheEditFromTheBuffer()
    {
        string source = Lf(Classic);
        var desired = ClassicAsListed();
        desired[2].Width = 90;

        var result = DesignerRenderer.ApplyVendorGridColumnsEdit("Form1.Designer.cs", "gridView1", desired, source);

        Assert.True(result.Safe, result.Reason);
        Assert.Contains("this.colCity.Width = 90;", result.NewText);

        var refused = DesignerRenderer.ApplyVendorGridColumnsEdit("Form1.Designer.cs", "gridControl1", desired, source);
        Assert.False(refused.Safe);
        Assert.Null(refused.NewText);
    }

    // ---- line endings ----

    [Fact]
    public void PreservesCrlfAndLf()
    {
        string crlf = Crlf(Classic);
        var desired = ClassicAsListed();
        desired[1].Visible = true;

        string editedCrlf = Edit(crlf, [.. desired, Col("", "Email", "Email")]);
        Assert.Empty(Regex.Matches(editedCrlf, "(?<!\r)\n"));
        Assert.Contains("this.colAge.VisibleIndex = 1;\r\n", editedCrlf);

        string editedLf = Edit(Lf(Classic), [.. desired, Col("", "Email", "Email")]);
        Assert.DoesNotContain("\r", editedLf);
        Assert.Equal(editedLf, Lf(editedCrlf));
    }

    // ---- helpers ----

    /// <summary>The edit leaves everything that is not a column statement as it was: the InitializeComponent
    /// statements that don't touch a column are the same multiset, and every source line that names no column (and is
    /// not a bare separator line) is unchanged and in order.</summary>
    private static void AssertOutsideColumnsUnchanged(string original, string edited, IReadOnlyCollection<string> columnIds)
    {
        Assert.Equal(
            NonColumnStatements(original, columnIds).OrderBy(s => s, StringComparer.Ordinal),
            NonColumnStatements(edited, columnIds).OrderBy(s => s, StringComparer.Ordinal));
        Assert.Equal(OutsideLines(original, columnIds), OutsideLines(edited, columnIds));
    }

    private static List<string> NonColumnStatements(string text, IReadOnlyCollection<string> columnIds)
    {
        var init = CSharpSyntaxTree.ParseText(text).GetRoot().DescendantNodes().OfType<MethodDeclarationSyntax>()
            .Single(m => m.Identifier.Text == "InitializeComponent");
        return init.Body!.Statements
            .Where(st => !st.DescendantNodes().OfType<IdentifierNameSyntax>().Any(n => columnIds.Contains(n.Identifier.Text))
                         && !st.ToString().Contains(".Columns.", StringComparison.Ordinal))
            .Select(st => st.ToString())
            .ToList();
    }

    private static List<string> OutsideLines(string text, IReadOnlyCollection<string> columnIds) =>
        text.Split('\n')
            .Where(l => !columnIds.Any(id => l.Contains(id, StringComparison.Ordinal))
                        && !l.Contains(".Columns.AddRange", StringComparison.Ordinal)
                        && l.Trim() != "//")
            .ToList();

    private static int StatementCount(string text) =>
        CSharpSyntaxTree.ParseText(text).GetRoot().DescendantNodes().OfType<MethodDeclarationSyntax>()
            .Single(m => m.Identifier.Text == "InitializeComponent").Body!.Statements.Count;

    private static string Unindent(string text) =>
        string.Join("\n", Lf(text).Split('\n').Select(l => l.TrimStart()));

    private static void AssertOrder(string text, params string[] parts)
    {
        int at = -1;
        foreach (var part in parts)
        {
            int next = text.IndexOf(part, at + 1, StringComparison.Ordinal);
            Assert.True(next > at, "expected '" + part + "' after position " + at);
            at = next;
        }
    }
}
