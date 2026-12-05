using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace WinFormsDesigner.Engine
{
    /// <summary>One column of a DevExpress <c>GridView.Columns</c> collection, as the vendor grid-column editor sees
    /// it: the field id (empty for a NEW column) plus the modelled properties. The list order is the
    /// <c>Columns.AddRange</c> order and also the display order: a visible column's <c>VisibleIndex</c> is its place
    /// among the visible columns. A column carrying any property outside this set is refused rather than listed, so
    /// the editor never drops a value it does not round-trip.</summary>
    public sealed class VendorGridColumnItem
    {
        /// <summary>The column's field id (e.g. "colName"); empty/null for a column being ADDED (a fresh
        /// <c>gridColumnN</c> id is generated and a <c>GridColumn</c> is created). A non-empty id must name an
        /// existing column of the view.</summary>
        public string Id { get; set; } = "";
        /// <summary>Header text; empty leaves <c>Caption</c> unwritten (the grid then derives it from the field).</summary>
        public string Caption { get; set; } = "";
        /// <summary>Bound field name; empty leaves <c>FieldName</c> unwritten.</summary>
        public string FieldName { get; set; } = "";
        /// <summary>Shown in the view. A visible column writes <c>Visible = true</c> and its <c>VisibleIndex</c>; a
        /// hidden one writes neither.</summary>
        public bool Visible { get; set; } = true;
        /// <summary>Column width in pixels; 0 leaves <c>Width</c> unwritten (the grid's own default).</summary>
        public int Width { get; set; }
    }

    /// <summary>Read side of the GridView.Columns editor. <see cref="Ok"/> is false, with a reason naming the column
    /// and the property, when the collection holds anything the item model cannot carry back unchanged.</summary>
    public sealed class VendorGridColumnItemsResult
    {
        public bool Ok { get; init; }
        public List<VendorGridColumnItem> Columns { get; init; } = new();
        public string Reason { get; init; } = "";
    }

    /// <summary>
    /// Targeted edit of a DevExpress <c>GridView.Columns</c> collection — the vendor counterpart of
    /// <see cref="DesignerGridColumnEditor"/>, for the shape Visual Studio's DevExpress designer writes (the owner is
    /// the GridView field, not the GridControl):
    /// <code>
    ///   this.colName = new DevExpress.XtraGrid.Columns.GridColumn();
    ///   this.gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] {
    ///   this.colName});
    ///   this.colName.Caption = "Name";
    ///   this.colName.FieldName = "Name";
    ///   this.colName.Name = "colName";
    ///   this.colName.Visible = true;
    ///   this.colName.VisibleIndex = 0;
    /// </code>
    /// and the simplified style written for .NET 6+ projects (no <c>this.</c>), which a rewrite keeps. Nothing here
    /// loads DevExpress: the owner, the array and every column are recognised by their exact qualified type names, and
    /// anything else is refused. Unlike the DataGridView editor, statements are rewritten where they stand — kept
    /// constructions stay in the leading run, the <c>AddRange</c> stays in the view's block under its separator
    /// comment, and each column's properties stay in the column's own block — so an edit only touches the columns
    /// whose values or display place changed. Values are emitted through Roslyn literal syntax — nothing is
    /// interpolated.
    /// </summary>
    public static class DesignerVendorGridColumnEditor
    {
        private const string ColumnType = "DevExpress.XtraGrid.Columns.GridColumn";
        private const string ViewType = "DevExpress.XtraGrid.Views.Grid.GridView";
        private const string NewColumnBaseName = "gridColumn";

        private enum Role { Other, Construction, ColumnsCall, Property }

        // ---- read ----

        public static VendorGridColumnItemsResult ListColumns(string sourceText, string ownerId)
        {
            if (!IsIdentifier(ownerId)) return Refused("invalid owner id: " + ownerId);

            var init = FindInitializeComponent(CSharpSyntaxTree.ParseText(sourceText).GetRoot());
            if (init?.Body == null) return Refused("InitializeComponent not found");

            if (!TryColumnIds(init, ownerId, out var ids, out var reason)) return Refused(reason);
            if (!TryReadColumns(init, ownerId, ids, out var cols, out reason)) return Refused(reason);
            return new VendorGridColumnItemsResult { Ok = true, Columns = cols };
        }

        // ---- write ----

        public static EditResult SetColumns(string sourceText, string ownerId, IReadOnlyList<VendorGridColumnItem> desired)
        {
            if (!IsIdentifier(ownerId)) return Failed("invalid owner id: " + ownerId);
            desired ??= Array.Empty<VendorGridColumnItem>();

            var root = CSharpSyntaxTree.ParseText(sourceText).GetRoot();
            var cls = FindClass(root);
            var init = FormClassResolver.InitMethodOf(cls);
            if (cls == null || init?.Body == null) return Failed("InitializeComponent not found");

            if (!TryColumnIds(init, ownerId, out var currentIds, out var reason)) return Failed(reason);
            if (!TryReadColumns(init, ownerId, currentIds, out var currentCols, out reason)) return Failed(reason);

            var currentSet = new HashSet<string>(currentIds, StringComparer.Ordinal);
            var before = Placed(currentCols);

            // A new id must not collide with anything the form already names, in any of its partials.
            var formParts = FormClassResolver.PartialsOf(cls);
            var used = UsedNames(formParts);
            var finalIds = new List<string>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var normalized = new List<VendorGridColumnItem>();
            foreach (var d in desired)
            {
                if (d == null) return Failed("a column entry is missing");
                string id = d.Id ?? "";
                if (id.Length > 0)
                {
                    if (!currentSet.Contains(id)) return Failed("unknown column id: " + id);
                    if (!seen.Add(id)) return Failed("duplicate column id: " + id);
                }
                else
                {
                    id = UniqueName(NewColumnBaseName, used);
                    used.Add(id);
                    seen.Add(id);
                }
                if (d.Width < 0)
                    return Failed("column " + id + ".Width must not be negative: " + d.Width.ToString(CultureInfo.InvariantCulture));
                finalIds.Add(id);
                normalized.Add(new VendorGridColumnItem
                {
                    Id = id,
                    Caption = d.Caption ?? "",
                    FieldName = d.FieldName ?? "",
                    Visible = d.Visible,
                    Width = d.Width,
                });
            }

            var removed = new HashSet<string>(currentIds.Where(id => !seen.Contains(id)), StringComparer.Ordinal);
            // refuse removing a column referenced outside its own statements (sorting, summaries, a helper method).
            var currentColumnStmts = init.Body.Statements.Where(st => IsColumnRelated(st, ownerId, currentSet)).ToList();
            // Scan the form's WHOLE declaration, not just the partial holding InitializeComponent: a sibling partial
            // may reference the column, and the removal would then delete a field that is still in use.
            foreach (var rid in currentIds.Where(removed.Contains))
            {
                bool referencedOutside = formParts.SelectMany(p => p.DescendantNodes().OfType<IdentifierNameSyntax>())
                    .Any(idn => idn.Identifier.ValueText == rid && !currentColumnStmts.Any(cs => cs.Span.Contains(idn.Span)));
                if (referencedOutside) return Failed("column " + rid + " is referenced outside the collection; can't remove it here");
                // This edit rewrites exactly ONE declaration (cls). A field declared in another partial would survive
                // the removal of its construction and stay null forever; an editor only removes what it can remove
                // atomically.
                if (!DeclaresField(cls, rid)) return Failed("column " + rid + " is declared in another partial of the form; can't remove it here");
                // a column sharing a multi-variable declaration can't be removed cleanly — refuse rather than vestige.
                if (IsMultiVarDecl(cls, rid)) return Failed("column " + rid + " shares a field declaration; can't remove it here");
            }

            var after = Placed(normalized);
            // A kept column whose values and display place are unchanged keeps its statements byte for byte.
            var rewritten = new HashSet<string>(
                finalIds.Where(id => currentSet.Contains(id) && !SamePlacedColumn(before[id], after[id])), StringComparer.Ordinal);
            var added = finalIds.Where(id => !currentSet.Contains(id)).ToList();

            // Follow the file: Visual Studio writes `this.` for .NET Framework projects and omits it for .NET 6+.
            string q = UsesThisQualifier(init, ownerId) ? "this." : "";
            string nl = sourceText.Contains("\r\n") ? "\r\n" : "\n";
            string indent = BodyIndent(init);
            string arrType = ExistingArrayType(init, ownerId) ?? ColumnType;
            bool multiLine = ExistingCallIsMultiLine(init, ownerId) ?? q.Length > 0;
            // the same columns in the same order keep the collection statement byte for byte
            bool keepCall = init.Body.Statements.Count(st => IsColumnsCall(st, ownerId, out _, out _)) == 1
                && finalIds.SequenceEqual(currentIds, StringComparer.Ordinal);

            var stmts = new List<StatementSyntax>();
            var emitted = new HashSet<string>(StringComparer.Ordinal);
            int ownerCtorEnd = -1, ctorEnd = -1, groupEnd = -1, removedGroupAt = -1;
            bool callSeen = false;
            SyntaxTriviaList? carried = null;
            foreach (var st in init.Body.Statements)
            {
                switch (RoleOf(st, ownerId, currentSet, out var id))
                {
                    case Role.Construction:
                        if (!removed.Contains(id)) stmts.Add(st);
                        ctorEnd = stmts.Count;
                        break;
                    case Role.ColumnsCall:
                        // the collection is written as ONE AddRange where the first Add/AddRange stood
                        if (callSeen) break;
                        callSeen = true;
                        if (keepCall)
                            stmts.Add(st);
                        else if (finalIds.Count > 0)
                            stmts.Add(ColumnsCall(ownerId, arrType, finalIds, q, multiLine, indent, nl)
                                .WithLeadingTrivia(st.GetLeadingTrivia())
                                .WithTrailingTrivia(st.GetTrailingTrivia()));
                        else
                            carried = st.GetLeadingTrivia(); // the view's separator comment stays with the view's block
                        break;
                    case Role.Property:
                        if (removed.Contains(id)) { removedGroupAt = stmts.Count; break; }
                        if (!rewritten.Contains(id)) stmts.Add(st);
                        else if (emitted.Add(id))
                        {
                            // the column's block is regenerated where it starts, under the same separator comment
                            var block = PropertyBlock(after[id].Item, after[id].VisibleIndex, q, indent, nl);
                            block[0] = block[0].WithLeadingTrivia(st.GetLeadingTrivia());
                            stmts.AddRange(block);
                        }
                        groupEnd = stmts.Count;
                        break;
                    default:
                        var keptStmt = st;
                        if (carried is { } trivia && IsBlank(keptStmt.GetLeadingTrivia())) keptStmt = keptStmt.WithLeadingTrivia(trivia);
                        carried = null;
                        stmts.Add(keptStmt);
                        if (IsOwnerConstruction(keptStmt, ownerId)) ownerCtorEnd = stmts.Count;
                        break;
                }
            }
            if (ownerCtorEnd < 0) return Failed("no construction of " + ownerId + " to anchor the columns");

            // Insertions are anchored on the pass above; equal anchors keep constructions, then the collection, then
            // the property blocks.
            var inserts = new List<(int At, int Order, IReadOnlyList<StatementSyntax> Statements)>();
            if (added.Count > 0)
            {
                int at = ctorEnd >= 0 ? ctorEnd : ownerCtorEnd;
                inserts.Add((at, 0, added.Select(id => Stmt(q + id + " = new " + ColumnType + "();", indent, nl)).ToList()));
            }
            int callAt = -1;
            if (!callSeen && finalIds.Count > 0)
            {
                // The view had no columns: the collection opens the view's own block, as Visual Studio writes it,
                // taking over that block's separator comment.
                var call = ColumnsCall(ownerId, arrType, finalIds, q, multiLine, indent, nl);
                callAt = stmts.FindIndex(ownerCtorEnd, st => TargetsOwner(st, ownerId) && !IsOwnerConstruction(st, ownerId));
                if (callAt >= 0)
                {
                    if (!IsBlank(stmts[callAt].GetLeadingTrivia()))
                    {
                        call = call.WithLeadingTrivia(stmts[callAt].GetLeadingTrivia());
                        stmts[callAt] = stmts[callAt].WithLeadingTrivia(SyntaxFactory.Whitespace(indent));
                    }
                }
                else callAt = ownerCtorEnd;
                inserts.Add((callAt, 1, new[] { call }));
            }
            var fresh = finalIds.Where(id => !currentSet.Contains(id) || (rewritten.Contains(id) && !emitted.Contains(id))).ToList();
            if (fresh.Count > 0)
            {
                int at = groupEnd >= 0 ? groupEnd : removedGroupAt >= 0 ? removedGroupAt : stmts.FindLastIndex(st => TargetsOwner(st, ownerId)) + 1;
                at = Math.Max(Math.Max(at, callAt), ownerCtorEnd);
                string sep = SeparatorOf(init);
                var blocks = new List<StatementSyntax>();
                foreach (var id in fresh)
                {
                    var block = PropertyBlock(after[id].Item, after[id].VisibleIndex, q, indent, nl);
                    block[0] = block[0].WithLeadingTrivia(SyntaxFactory.ParseLeadingTrivia(
                        indent + sep + nl + indent + "// " + id + nl + indent + sep + nl + indent));
                    blocks.AddRange(block);
                }
                inserts.Add((at, 2, blocks));
            }
            foreach (var ins in inserts.OrderByDescending(i => i.At).ThenByDescending(i => i.Order))
                stmts.InsertRange(Math.Min(ins.At, stmts.Count), ins.Statements);

            var newInit = init.WithBody(init.Body.WithStatements(SyntaxFactory.List(stmts)));

            var newMembers = new List<MemberDeclarationSyntax>();
            int columnFieldEnd = -1, ownerFieldEnd = -1;
            foreach (var m in cls.Members)
            {
                if (ReferenceEquals(m, init)) { newMembers.Add(newInit); continue; }
                if (m is FieldDeclarationSyntax fd)
                {
                    var names = fd.Declaration.Variables.Select(v => v.Identifier.Text).ToList();
                    if (names.Count == 1 && removed.Contains(names[0])) { columnFieldEnd = newMembers.Count; continue; }
                    newMembers.Add(m);
                    if (names.Any(currentSet.Contains)) columnFieldEnd = newMembers.Count;
                    if (names.Contains(ownerId)) ownerFieldEnd = newMembers.Count;
                    continue;
                }
                newMembers.Add(m);
            }
            if (added.Count > 0)
            {
                // next to the view's other column fields, else next to the view's own field
                string fieldIndent = FieldIndentOf(cls);
                var decls = added.Select(id => ColumnFieldDecl(id, fieldIndent, nl)).ToList();
                int at = columnFieldEnd >= 0 ? columnFieldEnd
                    : ownerFieldEnd >= 0 ? ownerFieldEnd
                    : newMembers.FindLastIndex(m => m is FieldDeclarationSyntax) + 1;
                newMembers.InsertRange(Math.Min(Math.Max(at, 0), newMembers.Count), decls);
            }

            var newCls = cls.WithMembers(SyntaxFactory.List(newMembers));
            string newText = root.ReplaceNode(cls, newCls).ToFullString();

            // The rewritten collection must read back, through the same fail-closed reader, as exactly what was asked.
            var back = ListColumns(newText, ownerId);
            if (!back.Ok) return Failed("the rewritten columns do not read back: " + back.Reason);
            if (!SameItems(back.Columns, normalized)) return Failed("the rewritten columns do not read back as requested");
            return new EditResult { NewText = newText, Mode = EditMode.Replace };
        }

        public static bool OnlyColumnsChanged(string original, string edited, string ownerId)
        {
            if (!IsIdentifier(ownerId)) return false;
            var oRoot = CSharpSyntaxTree.ParseText(original).GetRoot();
            var eRoot = CSharpSyntaxTree.ParseText(edited).GetRoot();
            var oInit = FindInitializeComponent(oRoot);
            var eInit = FindInitializeComponent(eRoot);
            if (oInit?.Body == null || eInit?.Body == null) return false;

            if (!TryColumnIds(oInit, ownerId, out var oIds, out _)) return false;
            if (!TryColumnIds(eInit, ownerId, out var eIds, out _)) return false;
            var oSet = new HashSet<string>(oIds, StringComparer.Ordinal);
            var eSet = new HashSet<string>(eIds, StringComparer.Ordinal);
            var union = new HashSet<string>(oSet, StringComparer.Ordinal);
            union.UnionWith(eSet);

            // Every statement that is not a column statement survives unchanged and in its order.
            var (oNon, _) = SplitStatements(oInit, ownerId, union);
            var (eNon, eCols) = SplitStatements(eInit, ownerId, union);
            if (!oNon.SequenceEqual(eNon, StringComparer.Ordinal)) return false;
            foreach (var st in eCols)
                if (!IsSafeColumnStatement(st, ownerId, eSet)) return false;
            // ...and the edited collection reads back through the same fail-closed reader.
            if (!ListColumns(edited, ownerId).Ok) return false;

            var oClass = FindClassOf(oInit);
            var eClass = FindClassOf(eInit);
            if (oClass == null || eClass == null) return false;
            // Nothing outside the form's declaration changes: not a using, not a sibling partial, not another type.
            if (!string.Equals(original.Substring(0, oClass.FullSpan.Start), edited.Substring(0, eClass.FullSpan.Start), StringComparison.Ordinal)
                || !string.Equals(original.Substring(oClass.FullSpan.End), edited.Substring(eClass.FullSpan.End), StringComparison.Ordinal))
                return false;
            // Inside it, the class header, every other member and InitializeComponent's signature are unchanged.
            if (!OtherMembers(oClass, oInit, union).SequenceEqual(OtherMembers(eClass, eInit, union), StringComparer.Ordinal)) return false;

            var oDecls = ColumnFieldDecls(oClass, union);
            var eDecls = ColumnFieldDecls(eClass, union);
            if (oDecls == null || eDecls == null) return false;
            var originalNames = GatherFieldNames(oClass);
            foreach (var id in union)
            {
                oDecls.TryGetValue(id, out var od);
                eDecls.TryGetValue(id, out var ed);
                if (oSet.Contains(id) && eSet.Contains(id))
                {
                    // a kept column's declaration is untouched
                    if (!string.Equals(od?.ToString(), ed?.ToString(), StringComparison.Ordinal)) return false;
                }
                else if (oSet.Contains(id))
                {
                    if (ed != null) return false;
                }
                else if (ed == null || !IsNewColumnFieldDecl(ed) || originalNames.Contains(id)) return false;
            }

            foreach (var rid in oIds.Where(id => !eSet.Contains(id)))
                if (FormClassResolver.PartialsOf(eClass).Any(p => p.DescendantNodes().OfType<IdentifierNameSyntax>().Any(idn => idn.Identifier.ValueText == rid)))
                    return false;

            // Comments/directives must survive — EXCEPT VS component separators (`//`, `// <field>`, `// <class>`),
            // which are boilerplate that legitimately moves/vanishes with a column's block. Real developer notes
            // (multi-word, or a non-field identifier) are still protected.
            if (!MultisetEqual(CommentTrivia(oClass, StructuralNames(oClass)), CommentTrivia(eClass, StructuralNames(eClass)))) return false;
            return true;
        }

        // ---- column id + read helpers ----

        /// <summary>Ordered field ids of the owner's <c>Columns.Add/AddRange</c> elements. The owner must be
        /// constructed as a <c>GridView</c>, an <c>AddRange</c> array must be exactly a <c>GridColumn[]</c>, every
        /// element must be a plain field reference, and nothing else may reach the collection.</summary>
        private static bool TryColumnIds(MethodDeclarationSyntax init, string ownerId, out List<string> ids, out string reason)
        {
            ids = new List<string>();
            if (!IsGridViewOwner(init, ownerId, out reason)) return false;
            var calls = new List<InvocationExpressionSyntax>();
            foreach (var st in init.Body!.Statements)
            {
                if (!IsColumnsCall(st, ownerId, out var inv, out var method)) continue;
                var args = inv!.ArgumentList.Arguments;
                if (method == "Add")
                {
                    if (args.Count != 1 || !TryFieldRef(args[0].Expression, out var id))
                    { reason = "non-field element in " + ownerId + ".Columns"; return false; }
                    ids.Add(id!);
                }
                else
                {
                    if (args.Count != 1 || args[0].Expression is not ArrayCreationExpressionSyntax ac || ac.Initializer == null)
                    { reason = "unexpected " + ownerId + ".Columns.AddRange shape"; return false; }
                    if (!IsColumnArrayType(ac.Type))
                    { reason = ownerId + ".Columns.AddRange does not take a " + ColumnType + "[]"; return false; }
                    foreach (var el in ac.Initializer.Expressions)
                    {
                        if (!TryFieldRef(el, out var id))
                        { reason = "non-field element in " + ownerId + ".Columns"; return false; }
                        ids.Add(id!);
                    }
                }
                calls.Add(inv);
            }
            // Any other route into the collection (AddVisible, an indexer, Clear) changes it behind the item model.
            foreach (var ma in init.Body.DescendantNodes().OfType<MemberAccessExpressionSyntax>())
            {
                if (ma.Name.Identifier.Text != "Columns" || !IsOwnerRef(ma.Expression, ownerId)) continue;
                if (!calls.Any(c => c.Expression is MemberAccessExpressionSyntax call && ReferenceEquals(call.Expression, ma)))
                { reason = ownerId + ".Columns is used by a statement this editor does not model"; return false; }
            }
            if (ids.Count != ids.Distinct(StringComparer.Ordinal).Count()) { reason = "duplicate column id"; return false; }
            // A rewrite writes the collection as one call where the first stood; with other statements between several
            // calls, they would see a different collection than they do now.
            if (calls.Count > 1)
            {
                var statements = init.Body.Statements;
                var indexes = calls.Select(c => statements.IndexOf(s => s.Span.Contains(c.Span))).OrderBy(i => i).ToList();
                if (indexes[indexes.Count - 1] - indexes[0] != indexes.Count - 1)
                { reason = ownerId + ".Columns is filled by calls with other statements between them"; return false; }
            }
            return true;
        }

        /// <summary>The owner is the view itself: constructed in InitializeComponent as a plain
        /// <c>DevExpress.XtraGrid.Views.Grid.GridView</c> (no object initializer that could fill the collection).</summary>
        private static bool IsGridViewOwner(MethodDeclarationSyntax init, string ownerId, out string reason)
        {
            reason = "";
            bool constructed = false;
            foreach (var st in init.Body!.Statements)
            {
                if (st is not ExpressionStatementSyntax { Expression: AssignmentExpressionSyntax asn }) continue;
                var lhs = Flatten(asn.Left);
                if (lhs.Count != 1 || lhs[0] != ownerId) continue;
                if (!asn.IsKind(SyntaxKind.SimpleAssignmentExpression) || asn.Right is not ObjectCreationExpressionSyntax oce
                    || !IsExactType(oce.Type, ViewType) || oce.Initializer != null)
                { reason = ownerId + " is not constructed as a " + ViewType; return false; }
                constructed = true;
            }
            if (!constructed) reason = ownerId + " is not constructed as a " + ViewType + " in InitializeComponent";
            return constructed;
        }

        /// <summary>Every column read, then the two orders checked against each other: a visible column's
        /// <c>VisibleIndex</c> must be its place among the visible columns in collection order (otherwise the
        /// display order differs from the collection order, which the item model cannot express), and the statements
        /// must be laid out as constructions, then the collection, then the properties.</summary>
        private static bool TryReadColumns(MethodDeclarationSyntax init, string ownerId, List<string> ids,
            out List<VendorGridColumnItem> cols, out string reason)
        {
            cols = new List<VendorGridColumnItem>();
            int rank = 0;
            foreach (var id in ids)
            {
                if (!TryReadColumn(init, id, out var col, out var visibleIndex, out reason)) return false;
                if (col.Visible)
                {
                    if (visibleIndex != rank)
                    {
                        reason = "column " + id + ".VisibleIndex is " + visibleIndex!.Value.ToString(CultureInfo.InvariantCulture)
                            + " but the column is visible column " + rank.ToString(CultureInfo.InvariantCulture) + " in " + ownerId
                            + ".Columns order; the display order differs from the collection order — edit it in code";
                        return false;
                    }
                    rank++;
                }
                cols.Add(col);
            }
            return TryCheckLayout(init, ownerId, ids, out reason);
        }

        private static bool TryReadColumn(MethodDeclarationSyntax init, string id, out VendorGridColumnItem col,
            out int? visibleIndex, out string reason)
        {
            col = new VendorGridColumnItem();
            visibleIndex = null;
            reason = "";
            string caption = "", fieldName = "";
            int width = 0;
            bool visible = false, constructed = false;
            foreach (var st in init.Body!.Statements)
            {
                if (st is ExpressionStatementSyntax { Expression: AssignmentExpressionSyntax asn })
                {
                    var lhs = Flatten(asn.Left);
                    if (lhs.Count == 0 || lhs[0] != id) continue; // the column used as a value (a sort, a format rule)
                    if (!asn.IsKind(SyntaxKind.SimpleAssignmentExpression))
                    { reason = "column " + id + " has a compound assignment to " + string.Join(".", lhs); return false; }
                    if (lhs.Count == 1)
                    {
                        // construction: <id> = new DevExpress.XtraGrid.Columns.GridColumn();  (no args, no initializer)
                        if (asn.Right is not ObjectCreationExpressionSyntax oce || !IsExactType(oce.Type, ColumnType)
                            || (oce.ArgumentList?.Arguments.Count ?? 0) != 0 || oce.Initializer != null)
                        { reason = "column " + id + " is not constructed as new " + ColumnType + "()"; return false; }
                        if (constructed) { reason = "column " + id + " is constructed more than once"; return false; }
                        constructed = true;
                        continue;
                    }
                    if (lhs.Count > 2) { reason = "column " + id + " has unsupported property " + string.Join(".", lhs.Skip(1)); return false; }
                    switch (lhs[1])
                    {
                        case "Caption":
                            if (!TryStringLiteral(asn.Right, out var cv)) { reason = "column " + id + ".Caption is not a string literal"; return false; }
                            caption = cv!; break;
                        case "FieldName":
                            if (!TryStringLiteral(asn.Right, out var fv)) { reason = "column " + id + ".FieldName is not a string literal"; return false; }
                            fieldName = fv!; break;
                        case "Name":
                            // canonical Name must equal the field id (VS always emits this); anything else → read-only.
                            if (!TryStringLiteral(asn.Right, out var nv) || nv != id) { reason = "column " + id + ".Name is not the field id"; return false; }
                            break;
                        case "Visible":
                            if (!TryBoolLiteral(asn.Right, out var vv)) { reason = "column " + id + ".Visible is not a bool literal"; return false; }
                            // the designer writes Visible only for a shown column; the model has no "explicitly hidden"
                            if (!vv) { reason = "column " + id + ".Visible is set to false explicitly — edit it in code"; return false; }
                            visible = true; break;
                        case "VisibleIndex":
                            if (!TryIntLiteral(asn.Right, out var iv)) { reason = "column " + id + ".VisibleIndex is not an int literal"; return false; }
                            visibleIndex = iv; break;
                        case "Width":
                            // 0 means "not written" in the model, so an explicit non-positive width can't round-trip
                            if (!TryIntLiteral(asn.Right, out var wv) || wv <= 0) { reason = "column " + id + ".Width is not a positive int literal"; return false; }
                            width = wv; break;
                        default:
                            reason = "column " + id + " has unsupported property " + lhs[1]; return false;
                    }
                    continue;
                }
                if (st is ExpressionStatementSyntax { Expression: InvocationExpressionSyntax inv })
                {
                    // a localizable form takes Caption/Width/VisibleIndex from the .resx, which this model does not read
                    if (IsApplyResourcesOf(inv, id))
                    { reason = "column " + id + " takes its values from the form's resources (ApplyResources) — edit it in code"; return false; }
                    if (inv.Expression is MemberAccessExpressionSyntax ma)
                    {
                        var chain = Flatten(ma.Expression);
                        if (chain.Count >= 1 && chain[0] == id)
                        {
                            reason = chain.Count == 1
                                ? "column " + id + " has an unsupported call " + ma.Name.Identifier.Text
                                : "column " + id + " has unsupported property " + string.Join(".", chain.Skip(1));
                            return false;
                        }
                    }
                    continue;
                }
                // a local alias or a control-flow statement could set anything on the column
                if (Mentions(st, id)) { reason = "column " + id + " is used by a statement this editor does not model"; return false; }
            }
            // a column referenced in the collection but never `new`-constructed is malformed source; refuse rather
            // than synthesize a construction that could mismatch the field's declared type.
            if (!constructed) { reason = "column " + id + " has no construction"; return false; }
            if (visible && visibleIndex == null) { reason = "column " + id + ".Visible is set without VisibleIndex — edit it in code"; return false; }
            if (!visible && visibleIndex != null) { reason = "column " + id + ".VisibleIndex is set without Visible = true — edit it in code"; return false; }
            col = new VendorGridColumnItem { Id = id, Caption = caption, FieldName = fieldName, Visible = visible, Width = width };
            return true;
        }

        /// <summary>The order a rewrite in place relies on, and the one Visual Studio writes: every column is
        /// constructed before the collection is filled, and every column property is set after it.</summary>
        private static bool TryCheckLayout(MethodDeclarationSyntax init, string ownerId, List<string> ids, out string reason)
        {
            reason = "";
            var set = new HashSet<string>(ids, StringComparer.Ordinal);
            bool callSeen = false;
            foreach (var st in init.Body!.Statements)
            {
                switch (RoleOf(st, ownerId, set, out var id))
                {
                    case Role.ColumnsCall:
                        callSeen = true;
                        break;
                    case Role.Construction when callSeen:
                        reason = "column " + id + " is constructed after " + ownerId + ".Columns is filled — edit it in code";
                        return false;
                    case Role.Property when !callSeen:
                        reason = "column " + id + " is set before it is added to " + ownerId + ".Columns — edit it in code";
                        return false;
                }
            }
            return true;
        }

        // ---- write helpers ----

        private static Dictionary<string, (VendorGridColumnItem Item, int VisibleIndex)> Placed(List<VendorGridColumnItem> cols)
        {
            var map = new Dictionary<string, (VendorGridColumnItem, int)>(StringComparer.Ordinal);
            int rank = 0;
            foreach (var c in cols) map[c.Id] = (c, c.Visible ? rank++ : -1);
            return map;
        }

        private static bool SamePlacedColumn((VendorGridColumnItem Item, int VisibleIndex) a, (VendorGridColumnItem Item, int VisibleIndex) b) =>
            SameValues(a.Item, b.Item) && a.VisibleIndex == b.VisibleIndex;

        private static bool SameValues(VendorGridColumnItem a, VendorGridColumnItem b) =>
            string.Equals(a.Caption, b.Caption, StringComparison.Ordinal)
            && string.Equals(a.FieldName, b.FieldName, StringComparison.Ordinal)
            && a.Visible == b.Visible && a.Width == b.Width;

        private static bool SameItems(List<VendorGridColumnItem> a, List<VendorGridColumnItem> b) =>
            a.Count == b.Count && a.Zip(b).All(p => string.Equals(p.First.Id, p.Second.Id, StringComparison.Ordinal) && SameValues(p.First, p.Second));

        /// <summary>One column's properties in the order Visual Studio writes them. <c>Name</c> is always written,
        /// kept in sync with the field id; <c>Visible</c>/<c>VisibleIndex</c> only for a shown column.</summary>
        private static List<StatementSyntax> PropertyBlock(VendorGridColumnItem c, int visibleIndex, string q, string indent, string nl)
        {
            string target = q + c.Id + ".";
            var list = new List<StatementSyntax>();
            if (c.Caption.Length > 0)
                list.Add(Stmt(target + "Caption = " + SyntaxFactory.Literal(c.Caption) + ";", indent, nl));
            if (c.FieldName.Length > 0)
                list.Add(Stmt(target + "FieldName = " + SyntaxFactory.Literal(c.FieldName) + ";", indent, nl));
            list.Add(Stmt(target + "Name = " + SyntaxFactory.Literal(c.Id) + ";", indent, nl));
            if (c.Visible)
            {
                list.Add(Stmt(target + "Visible = true;", indent, nl));
                list.Add(Stmt(target + "VisibleIndex = " + SyntaxFactory.Literal(visibleIndex) + ";", indent, nl));
            }
            if (c.Width > 0)
                list.Add(Stmt(target + "Width = " + SyntaxFactory.Literal(c.Width) + ";", indent, nl));
            return list;
        }

        /// <summary>The collection, multi-line as the .NET Framework designer writes it or on one line as the .NET 6+
        /// designer does — whichever the file already uses.</summary>
        private static StatementSyntax ColumnsCall(string ownerId, string arrType, List<string> ids, string q,
            bool multiLine, string indent, string nl)
        {
            var sb = new StringBuilder();
            sb.Append(q).Append(ownerId).Append(".Columns.AddRange(new ").Append(arrType).Append("[] {");
            if (multiLine)
            {
                sb.Append(nl);
                for (int i = 0; i < ids.Count; i++)
                {
                    sb.Append(indent).Append(q).Append(ids[i]);
                    sb.Append(i < ids.Count - 1 ? "," + nl : "});");
                }
            }
            else
            {
                sb.Append(' ').Append(string.Join(", ", ids.Select(id => q + id))).Append(" });");
            }
            return Stmt(sb.ToString(), indent, nl);
        }

        private static StatementSyntax Stmt(string code, string indent, string nl) =>
            SyntaxFactory.ParseStatement(code)
                .WithLeadingTrivia(SyntaxFactory.Whitespace(indent))
                .WithTrailingTrivia(SyntaxFactory.EndOfLine(nl));

        private static FieldDeclarationSyntax ColumnFieldDecl(string id, string indent, string nl) =>
            (FieldDeclarationSyntax)SyntaxFactory.ParseMemberDeclaration("private " + ColumnType + " " + id + ";")!
                .WithLeadingTrivia(SyntaxFactory.Whitespace(indent))
                .WithTrailingTrivia(SyntaxFactory.EndOfLine(nl));

        /// <summary>The qualifier the file uses for the view: taken from the collection statement, else from the
        /// view's construction.</summary>
        private static bool UsesThisQualifier(MethodDeclarationSyntax init, string ownerId)
        {
            foreach (var st in init.Body!.Statements)
                if (IsColumnsCall(st, ownerId, out var inv, out _)
                    && inv!.Expression is MemberAccessExpressionSyntax { Expression: MemberAccessExpressionSyntax columns })
                    return IsThisQualified(columns.Expression);
            foreach (var st in init.Body.Statements)
                if (IsOwnerConstruction(st, ownerId) && st is ExpressionStatementSyntax { Expression: AssignmentExpressionSyntax asn })
                    return IsThisQualified(asn.Left);
            return true;
        }

        private static bool IsThisQualified(ExpressionSyntax e) => e is MemberAccessExpressionSyntax { Expression: ThisExpressionSyntax };

        /// <summary>The file's own empty separator line (Visual Studio writes <c>// </c>; a reformatted file may hold
        /// <c>//</c>), so a new column's block matches its neighbours.</summary>
        private static string SeparatorOf(MethodDeclarationSyntax init)
        {
            foreach (var tr in init.Body!.DescendantTrivia())
                if (tr.IsKind(SyntaxKind.SingleLineCommentTrivia) && tr.ToString().TrimEnd() == "//")
                    return tr.ToString();
            return "// ";
        }

        /// <summary>The element type spelling of the owner's existing <c>AddRange</c> array (e.g. with a
        /// <c>global::</c> prefix), so a rebuilt AddRange keeps the source's type syntax.</summary>
        private static string? ExistingArrayType(MethodDeclarationSyntax init, string ownerId)
        {
            foreach (var st in init.Body!.Statements)
            {
                if (IsColumnsCall(st, ownerId, out var inv, out var method) && method == "AddRange"
                    && inv!.ArgumentList.Arguments.Count == 1
                    && inv.ArgumentList.Arguments[0].Expression is ArrayCreationExpressionSyntax ac)
                    return ac.Type.ElementType.ToString();
            }
            return null;
        }

        private static bool? ExistingCallIsMultiLine(MethodDeclarationSyntax init, string ownerId)
        {
            foreach (var st in init.Body!.Statements)
            {
                if (IsColumnsCall(st, ownerId, out _, out var method) && method == "AddRange")
                {
                    var lines = st.GetLocation().GetLineSpan();
                    return lines.StartLinePosition.Line != lines.EndLinePosition.Line;
                }
            }
            return null;
        }

        // ---- classification ----

        private static Role RoleOf(StatementSyntax st, string ownerId, HashSet<string> columnIds, out string id)
        {
            id = "";
            if (IsColumnsCall(st, ownerId, out _, out _)) return Role.ColumnsCall;
            if (st is ExpressionStatementSyntax { Expression: AssignmentExpressionSyntax asn })
            {
                var lhs = Flatten(asn.Left);
                if (lhs.Count >= 1 && columnIds.Contains(lhs[0]))
                {
                    id = lhs[0];
                    return lhs.Count == 1 ? Role.Construction : Role.Property;
                }
            }
            return Role.Other;
        }

        private static bool IsColumnRelated(StatementSyntax st, string ownerId, HashSet<string> columnIds) =>
            RoleOf(st, ownerId, columnIds, out _) != Role.Other;

        private static bool IsColumnsCall(StatementSyntax st, string ownerId, out InvocationExpressionSyntax? inv, out string method)
        {
            inv = null; method = "";
            if (st is not ExpressionStatementSyntax es || es.Expression is not InvocationExpressionSyntax i) return false;
            if (i.Expression is not MemberAccessExpressionSyntax ma) return false;
            var m = ma.Name.Identifier.Text;
            if (m != "Add" && m != "AddRange") return false;
            var chain = Flatten(ma.Expression);
            if (chain.Count != 2 || chain[0] != ownerId || chain[1] != "Columns") return false;
            inv = i; method = m;
            return true;
        }

        private static bool IsOwnerRef(ExpressionSyntax expr, string ownerId)
        {
            var chain = Flatten(expr);
            return chain.Count == 1 && chain[0] == ownerId;
        }

        private static bool IsOwnerConstruction(StatementSyntax st, string ownerId)
        {
            if (st is not ExpressionStatementSyntax { Expression: AssignmentExpressionSyntax asn }) return false;
            var lhs = Flatten(asn.Left);
            return lhs.Count == 1 && lhs[0] == ownerId && asn.Right is ObjectCreationExpressionSyntax;
        }

        private static bool IsApplyResourcesOf(InvocationExpressionSyntax inv, string id) =>
            inv.Expression is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text == "ApplyResources"
            && inv.ArgumentList.Arguments.Count >= 1
            && TryFieldRef(inv.ArgumentList.Arguments[0].Expression, out var target) && target == id;

        private static bool Mentions(SyntaxNode node, string id) =>
            node.DescendantNodes().OfType<IdentifierNameSyntax>().Any(n => n.Identifier.ValueText == id);

        private static (List<string> nonColumn, List<StatementSyntax> column) SplitStatements(
            MethodDeclarationSyntax init, string ownerId, HashSet<string> columnIds)
        {
            var non = new List<string>();
            var col = new List<StatementSyntax>();
            foreach (var st in init.Body!.Statements)
            {
                if (IsColumnRelated(st, ownerId, columnIds)) col.Add(st);
                else non.Add(st.ToString());
            }
            return (non, col);
        }

        private static bool IsSafeColumnStatement(StatementSyntax st, string ownerId, HashSet<string> columnIds)
        {
            if (IsColumnsCall(st, ownerId, out var inv, out var method))
            {
                var args = inv!.ArgumentList.Arguments;
                if (method == "Add")
                    return args.Count == 1 && TryFieldRef(args[0].Expression, out var aid) && columnIds.Contains(aid!);
                if (args.Count != 1 || args[0].Expression is not ArrayCreationExpressionSyntax ac
                    || ac.Initializer == null || !IsColumnArrayType(ac.Type)) return false;
                foreach (var el in ac.Initializer.Expressions)
                    if (!TryFieldRef(el, out var id) || !columnIds.Contains(id!)) return false;
                return true;
            }
            if (st is not ExpressionStatementSyntax { Expression: AssignmentExpressionSyntax asn }
                || !asn.IsKind(SyntaxKind.SimpleAssignmentExpression)) return false;
            var lhs = Flatten(asn.Left);
            if (lhs.Count == 0 || !columnIds.Contains(lhs[0])) return false;
            if (lhs.Count == 1) // construction — a plain `new GridColumn()` (no arg, no initializer)
                return asn.Right is ObjectCreationExpressionSyntax oce && IsExactType(oce.Type, ColumnType)
                    && (oce.ArgumentList?.Arguments.Count ?? 0) == 0 && oce.Initializer == null;
            if (lhs.Count != 2) return false;
            return lhs[1] switch
            {
                "Caption" => TryStringLiteral(asn.Right, out _),
                "FieldName" => TryStringLiteral(asn.Right, out _),
                "Name" => TryStringLiteral(asn.Right, out var nv) && nv == lhs[0],
                "Visible" => TryBoolLiteral(asn.Right, out var vv) && vv,
                "VisibleIndex" => TryIntLiteral(asn.Right, out var iv) && iv >= 0,
                "Width" => TryIntLiteral(asn.Right, out var wv) && wv > 0,
                _ => false,
            };
        }

        /// <summary>The class header, then every member except the column field declarations, with
        /// InitializeComponent reduced to its signature and braces — what a columns edit must leave as it was.</summary>
        private static List<string> OtherMembers(ClassDeclarationSyntax cls, MethodDeclarationSyntax init, HashSet<string> columnIds)
        {
            var list = new List<string> { cls.WithMembers(default).ToFullString() };
            foreach (var m in cls.Members)
            {
                if (ReferenceEquals(m, init)) list.Add(init.WithBody(init.Body!.WithStatements(default)).ToFullString());
                else if (m is FieldDeclarationSyntax fd && fd.Declaration.Variables.Count == 1
                         && columnIds.Contains(fd.Declaration.Variables[0].Identifier.Text)) continue;
                else list.Add(m.ToFullString());
            }
            return list;
        }

        /// <summary>The single-variable field declaration of each column id, or null when an id is declared twice.</summary>
        private static Dictionary<string, FieldDeclarationSyntax>? ColumnFieldDecls(ClassDeclarationSyntax cls, HashSet<string> columnIds)
        {
            var map = new Dictionary<string, FieldDeclarationSyntax>(StringComparer.Ordinal);
            foreach (var fd in cls.Members.OfType<FieldDeclarationSyntax>())
            {
                if (fd.Declaration.Variables.Count != 1) continue;
                string name = fd.Declaration.Variables[0].Identifier.Text;
                if (!columnIds.Contains(name)) continue;
                if (!map.TryAdd(name, fd)) return null;
            }
            return map;
        }

        /// <summary>Exactly the declaration <see cref="SetColumns"/> writes for a new column.</summary>
        private static bool IsNewColumnFieldDecl(FieldDeclarationSyntax fd) =>
            fd.AttributeLists.Count == 0
            && fd.Modifiers.Count == 1 && fd.Modifiers[0].IsKind(SyntaxKind.PrivateKeyword)
            && fd.Declaration.Variables.Count == 1 && fd.Declaration.Variables[0].Initializer == null
            && fd.Declaration.Variables[0].ArgumentList == null
            && IsExactType(fd.Declaration.Type, ColumnType);

        private static bool IsColumnArrayType(ArrayTypeSyntax at) =>
            at.RankSpecifiers.Count == 1 && at.RankSpecifiers[0].Sizes.Count == 1
            && at.RankSpecifiers[0].Sizes[0] is OmittedArraySizeExpressionSyntax
            && IsExactType(at.ElementType, ColumnType);

        /// <summary>The type written as exactly <paramref name="qualifiedName"/>, optionally with <c>global::</c>.
        /// An unqualified or aliased name is not resolved here — it is refused.</summary>
        private static bool IsExactType(TypeSyntax type, string qualifiedName)
        {
            string s = new string(type.ToString().Where(c => !char.IsWhiteSpace(c)).ToArray());
            return s == qualifiedName || s == "global::" + qualifiedName;
        }

        // ---- value parsing ----

        private static bool TryFieldRef(ExpressionSyntax expr, out string? id)
        {
            var chain = Flatten(expr);
            if (chain.Count == 1 && IsIdentifier(chain[0])) { id = chain[0]; return true; }
            id = null; return false;
        }

        private static bool TryStringLiteral(ExpressionSyntax expr, out string? value)
        {
            if (expr is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.StringLiteralExpression))
            { value = lit.Token.ValueText; return true; }
            value = null; return false;
        }

        private static bool TryIntLiteral(ExpressionSyntax expr, out int value)
        {
            value = 0;
            bool neg = false;
            if (expr is PrefixUnaryExpressionSyntax pu && pu.IsKind(SyntaxKind.UnaryMinusExpression)) { neg = true; expr = pu.Operand; }
            if (expr is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.NumericLiteralExpression) && lit.Token.Value is int v)
            { value = neg ? -v : v; return true; }
            return false;
        }

        private static bool TryBoolLiteral(ExpressionSyntax expr, out bool value)
        {
            if (expr is LiteralExpressionSyntax lit)
            {
                if (lit.IsKind(SyntaxKind.TrueLiteralExpression)) { value = true; return true; }
                if (lit.IsKind(SyntaxKind.FalseLiteralExpression)) { value = false; return true; }
            }
            value = false; return false;
        }

        // ---- shared syntax helpers (kept local so the proven editors stay untouched) ----

        private static EditResult Failed(string reason) => new() { Mode = EditMode.Failed, Reason = reason };

        private static VendorGridColumnItemsResult Refused(string reason) => new() { Ok = false, Reason = reason };

        private static bool IsIdentifier(string s) => !string.IsNullOrEmpty(s) && SyntaxFacts.IsValidIdentifier(s);

        // THE form's InitializeComponent, via the one shared rule (see FormClassResolver).
        private static MethodDeclarationSyntax? FindInitializeComponent(SyntaxNode root) =>
            FormClassResolver.InitMethod(root);

        private static ClassDeclarationSyntax? FindClass(SyntaxNode root) => FormClassResolver.FormClass(root);

        private static ClassDeclarationSyntax? FindClassOf(SyntaxNode node) =>
            node.Ancestors().OfType<ClassDeclarationSyntax>().FirstOrDefault();

        // The form's component fields across ALL its partials (shared rule) — see DesignerControlEditor.GatherFieldNames.
        private static HashSet<string> GatherFieldNames(ClassDeclarationSyntax cls) => FormClassResolver.FieldNamesOf(cls);

        /// <summary>Every identifier the form's partials declare or use, so a generated column id shadows nothing.</summary>
        private static HashSet<string> UsedNames(IReadOnlyList<ClassDeclarationSyntax> formParts)
        {
            var used = new HashSet<string>(StringComparer.Ordinal);
            foreach (var part in formParts)
                foreach (var token in part.DescendantTokens())
                    if (token.IsKind(SyntaxKind.IdentifierToken)) used.Add(token.ValueText);
            return used;
        }

        /// <summary>True when <paramref name="id"/>'s field is declared in THIS declaration — the only one this edit
        /// rewrites. See the removal guard: a field in a sibling partial cannot be removed atomically.</summary>
        private static bool DeclaresField(ClassDeclarationSyntax cls, string id) =>
            cls.Members.OfType<FieldDeclarationSyntax>().Any(fd => fd.Declaration.Variables.Any(v => v.Identifier.Text == id));

        /// <summary>True when <paramref name="id"/> shares a multi-variable field declaration — such a decl can't be
        /// dropped on removal without losing its siblings.</summary>
        private static bool IsMultiVarDecl(ClassDeclarationSyntax cls, string id) =>
            cls.Members.OfType<FieldDeclarationSyntax>()
               .Any(fd => fd.Declaration.Variables.Count > 1 && fd.Declaration.Variables.Any(v => v.Identifier.Text == id));

        private static string UniqueName(string baseName, HashSet<string> used)
        {
            for (int i = 1; ; i++)
            {
                string cand = baseName + i.ToString(CultureInfo.InvariantCulture);
                if (!used.Contains(cand)) return cand;
            }
        }

        private static bool IsBlank(SyntaxTriviaList trivia) =>
            trivia.All(t => t.IsKind(SyntaxKind.WhitespaceTrivia) || t.IsKind(SyntaxKind.EndOfLineTrivia));

        private static string BodyIndent(MethodDeclarationSyntax init)
        {
            var first = init.Body!.Statements.FirstOrDefault();
            if (first != null) return LineIndent(first);
            return "            ";
        }

        private static string FieldIndentOf(ClassDeclarationSyntax cls)
        {
            var fd = cls.Members.OfType<FieldDeclarationSyntax>().FirstOrDefault();
            if (fd != null) return LineIndent(fd);
            return "        ";
        }

        private static string LineIndent(SyntaxNode node)
        {
            var text = node.SyntaxTree.GetText();
            string lineText = text.Lines.GetLineFromPosition(node.SpanStart).ToString();
            int n = lineText.Length - lineText.TrimStart().Length;
            return lineText.Substring(0, n);
        }

        private static bool TargetsOwner(StatementSyntax st, string owner)
        {
            if (st is not ExpressionStatementSyntax es) return false;
            ExpressionSyntax? lhs = es.Expression switch
            {
                AssignmentExpressionSyntax a => a.Left,
                InvocationExpressionSyntax inv when inv.Expression is MemberAccessExpressionSyntax ma => ma.Expression,
                _ => null,
            };
            if (lhs == null) return false;
            var chain = Flatten(lhs);
            return chain.Count >= 1 && chain[0] == owner;
        }

        /// <summary>Field variable names + the class name — the labels VS uses in its `//\n// &lt;name&gt;\n//` component
        /// separator comments, which the comment-loss gate treats as boilerplate rather than developer notes.</summary>
        private static HashSet<string> StructuralNames(ClassDeclarationSyntax cls)
        {
            var set = GatherFieldNames(cls);
            set.Add(cls.Identifier.Text);
            return set;
        }

        private static bool MultisetEqual(List<string> a, List<string> b)
        {
            if (a.Count != b.Count) return false;
            var ca = Counter(a);
            var cb = Counter(b);
            if (ca.Count != cb.Count) return false;
            foreach (var kv in ca)
                if (!cb.TryGetValue(kv.Key, out var n) || n != kv.Value) return false;
            return true;
        }

        private static Dictionary<string, int> Counter(IEnumerable<string> items)
        {
            var d = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (var i in items) d[i] = d.TryGetValue(i, out var c) ? c + 1 : 1;
            return d;
        }

        private static List<string> CommentTrivia(SyntaxNode node, HashSet<string> structural)
        {
            var list = new List<string>();
            foreach (var tr in node.DescendantTrivia(descendIntoTrivia: true))
            {
                if (tr.IsKind(SyntaxKind.SingleLineCommentTrivia))
                {
                    if (IsStructuralSeparator(tr.ToString(), structural)) continue; // VS boilerplate — ignore
                    list.Add(tr.ToString().Trim());
                }
                else if (tr.IsKind(SyntaxKind.MultiLineCommentTrivia)
                    || tr.IsKind(SyntaxKind.SingleLineDocumentationCommentTrivia)
                    || tr.IsKind(SyntaxKind.MultiLineDocumentationCommentTrivia) || tr.IsDirective)
                    list.Add(tr.ToString().Trim());
            }
            return list;
        }

        /// <summary>True for a VS component-separator line: a <c>//</c> comment whose body is empty or is a single
        /// identifier that names a field / the class. A developer note (multiple words, or an unknown identifier) is
        /// NOT a separator and stays protected.</summary>
        private static bool IsStructuralSeparator(string commentText, HashSet<string> structural)
        {
            string body = commentText.TrimStart('/').Trim();
            if (body.Length == 0) return true;
            return SyntaxFacts.IsValidIdentifier(body) && structural.Contains(body);
        }

        private static List<string> Flatten(ExpressionSyntax expr)
        {
            var names = new List<string>();
            void Walk(ExpressionSyntax e)
            {
                switch (e)
                {
                    case MemberAccessExpressionSyntax m: Walk(m.Expression); names.Add(m.Name.Identifier.ValueText); break;
                    case ThisExpressionSyntax: break;
                    case IdentifierNameSyntax id: names.Add(id.Identifier.ValueText); break;
                    case ParenthesizedExpressionSyntax p: Walk(p.Expression); break;
                    default: names.Add("?" + e.Kind()); break;
                }
            }
            Walk(expr);
            return names;
        }
    }
}
