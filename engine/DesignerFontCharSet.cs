using System.Collections.Generic;
using System.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace WinFormsDesigner.Engine
{
    /// <summary>
    /// A font's GDI arguments (GdiCharSet, GdiVerticalFont) through a grid edit. The grid edits a font through
    /// FontConverter's string, which has no place for them, so a font carrying them was read-only. Visual Studio writes
    /// them for ordinary fonts (<c>new Font("Segoe UI", 9F, FontStyle.Regular, GraphicsUnit.Point, 0)</c>), which made
    /// most of its fonts read-only. Where the source writes them as constants in the font's own construction, an edit
    /// carries them into the new construction; a font written any other way stays read-only.
    /// </summary>
    public static class DesignerFontCharSet
    {
        public readonly record struct GdiArguments(byte CharSet, bool Vertical);

        /// <summary>The GDI arguments a font construction writes as constants:
        /// <c>new Font(name, size, style, unit, charSet)</c>, optionally with <c>gdiVerticalFont</c> after it, the type
        /// spelled <c>Font</c>, <c>System.Drawing.Font</c> or <c>global::System.Drawing.Font</c> (Font is sealed: a value
        /// a Font property holds is exactly that type). Null for any other shape.</summary>
        internal static GdiArguments? Written(ExpressionSyntax value)
        {
            if (Unparenthesized(value) is not ObjectCreationExpressionSyntax { Initializer: null, ArgumentList: { } list } creation
                || !IsFontType(creation.Type)) return null;
            var args = list.Arguments;
            if (args.Count is not (5 or 6) || args.Any(a => a.NameColon != null || !a.RefKindKeyword.IsKind(SyntaxKind.None)))
                return null;
            if (ByteConstant(args[4].Expression) is not byte charSet) return null;
            bool vertical = false;
            if (args.Count == 6)
            {
                var flag = Unparenthesized(args[5].Expression);
                if (flag.IsKind(SyntaxKind.TrueLiteralExpression)) vertical = true;
                else if (!flag.IsKind(SyntaxKind.FalseLiteralExpression)) return null;
            }
            return new GdiArguments(charSet, vertical);
        }

        /// <summary>For each target that a plain top-level statement of InitializeComponent last sets to a font
        /// construction with constant GDI arguments: those arguments, keyed by (owner, property), the owner "this" for
        /// the form. A target whose last write has another shape has no entry, and a form that applies resources has
        /// none at all: its font edits go to the .resx, whose font text has no charset either.</summary>
        internal static Dictionary<(string Owner, string Property), GdiArguments> Literal(string source)
        {
            var found = new Dictionary<(string, string), GdiArguments>();
            try
            {
                var root = CSharpSyntaxTree.ParseText(source).GetRoot();
                var init = FormClassResolver.InitMethod(root);
                // anywhere in the file: a helper InitializeComponent calls can apply the resources too
                if (root.DescendantNodes().OfType<InvocationExpressionSyntax>().Any(invocation =>
                        invocation.Expression is MemberAccessExpressionSyntax { Name.Identifier.ValueText: "ApplyResources" }))
                    return found;
                foreach (var statement in init?.Body?.Statements ?? default)
                {
                    if (statement is not ExpressionStatementSyntax { Expression: AssignmentExpressionSyntax assignment }
                        || !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression)) continue;
                    var chain = DesignerPropertyEditor.FlattenValues(assignment.Left);
                    if (chain.Count is not (1 or 2) || DesignerPropertyEditor.IsUnanalyzable(chain)) continue;
                    var key = chain.Count == 1 ? ("this", chain[0]) : (chain[0], chain[1]);
                    if (Written(assignment.Right) is { } gdi) found[key] = gdi;
                    else found.Remove(key);
                }
            }
            catch { found.Clear(); }
            return found;
        }

        /// <summary>The value a grid edit writes in place of <paramref name="replaced"/>: when that construction writes
        /// non-default GDI arguments and <paramref name="newValueExpr"/> is a font construction without them, the new
        /// construction with the same arguments. Otherwise <paramref name="newValueExpr"/> unchanged. Null (with
        /// <paramref name="refusal"/>) when the arguments would be lost.</summary>
        internal static string? Carry(ExpressionSyntax replaced, string newValueExpr, out string? refusal)
        {
            refusal = null;
            if (Written(replaced) is not { } gdi || (gdi.CharSet == 1 && !gdi.Vertical)) return newValueExpr;
            if (Unparenthesized(SyntaxFactory.ParseExpression(newValueExpr)) is not ObjectCreationExpressionSyntax
                { ArgumentList.Arguments.Count: <= 4 } creation || !IsFontType(creation.Type)) return newValueExpr;
            var carried = DesignerValueConverter.WithGdiArguments(newValueExpr, gdi.CharSet, gdi.Vertical);
            if (carried == null) refusal = "the font's GDI character set could not be kept";
            return carried;
        }

        private static bool IsFontType(TypeSyntax type) =>
            new string(type.ToString().Where(c => !char.IsWhiteSpace(c)).ToArray())
                is "Font" or "System.Drawing.Font" or "global::System.Drawing.Font";

        private static byte? ByteConstant(ExpressionSyntax value)
        {
            value = Unparenthesized(value);
            if (value is CastExpressionSyntax { Type: PredefinedTypeSyntax cast } conversion && cast.Keyword.IsKind(SyntaxKind.ByteKeyword))
                value = Unparenthesized(conversion.Expression);
            return value is LiteralExpressionSyntax literal && literal.IsKind(SyntaxKind.NumericLiteralExpression)
                && literal.Token.Value is int number && number is >= 0 and <= 255 ? (byte)number : null;
        }

        private static ExpressionSyntax Unparenthesized(ExpressionSyntax value)
        {
            while (value is ParenthesizedExpressionSyntax inner) value = inner.Expression;
            return value;
        }
    }
}
