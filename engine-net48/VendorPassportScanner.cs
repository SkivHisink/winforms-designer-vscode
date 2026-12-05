using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;

namespace WinFormsDesigner.Engine.Net48
{
    /// <summary>
    /// The facts a vendor certification passport records about a suite's assemblies, read in a short-lived AppDomain the
    /// caller unloads: identity, file version, SHA-256 and architecture of every assembly, and for its public component
    /// types the editors, designers and license providers their metadata names. Attributes are read as metadata
    /// (<see cref="CustomAttributeData"/>) and no type is constructed, so a vendor type initializer, license check or
    /// designer never runs here.
    /// </summary>
    public sealed class VendorPassportScanner : MarshalByRefObject
    {
        private string _directory = "";

#pragma warning disable CS0672 // net48 MarshalByRefObject lifetime hook is intentionally used
        public override object InitializeLifetimeService() => null!;
#pragma warning restore CS0672

        /// <summary>Scan the assemblies in <paramref name="directory"/> whose file name starts with
        /// <paramref name="prefix"/>, or, when <paramref name="names"/> is given, exactly those simple names (a missing
        /// one is a row with an error).</summary>
        public VendorPassportScan Scan(string directory, string prefix, string[]? names = null)
        {
            var result = new VendorPassportScan { Directory = directory, Prefix = prefix };
            if (string.IsNullOrWhiteSpace(directory) || !System.IO.Directory.Exists(directory))
            {
                result.Error = "directory not found";
                return result;
            }
            _directory = Path.GetFullPath(directory);
            var files = names != null && names.Length > 0
                ? names.Select(name => Path.Combine(_directory, name + ".dll")).Distinct(StringComparer.OrdinalIgnoreCase).ToArray()
                : System.IO.Directory.GetFiles(_directory, "*.dll")
                    .Where(file => Path.GetFileName(file).StartsWith(prefix ?? "", StringComparison.OrdinalIgnoreCase))
                    .ToArray();
            files = files.OrderBy(file => Path.GetFileName(file), StringComparer.OrdinalIgnoreCase).ToArray();

            var editors = new Dictionary<string, VendorPassportUse>(StringComparer.Ordinal);
            var designers = new Dictionary<string, VendorPassportUse>(StringComparer.Ordinal);
            var licenses = new Dictionary<string, VendorPassportUse>(StringComparer.Ordinal);
            var assemblies = new List<VendorPassportAssembly>();

            ResolveEventHandler resolver = (_, args) => ResolveSibling(args.Name);
            AppDomain.CurrentDomain.AssemblyResolve += resolver;
            try
            {
                foreach (string file in files)
                {
                    var row = new VendorPassportAssembly { File = Path.GetFileName(file) };
                    assemblies.Add(row);
                    if (!File.Exists(file)) { row.Error = "not found"; continue; }
                    try
                    {
                        row.Sha256 = Sha256(file);
                        row.FileVersion = FileVersionInfo.GetVersionInfo(file).FileVersion ?? "";
                        var name = AssemblyName.GetAssemblyName(file);
                        row.Name = name.Name ?? "";
                        row.Version = name.Version?.ToString() ?? "";
                        row.PublicKeyToken = string.Concat((name.GetPublicKeyToken() ?? Array.Empty<byte>()).Select(b => b.ToString("x2")));
                        row.ProcessorArchitecture = name.ProcessorArchitecture.ToString();
                    }
                    catch (BadImageFormatException) { row.Error = "not a .NET assembly"; continue; }
                    catch (Exception ex) { row.Error = ex.GetType().Name; continue; }

                    // A mixed-mode (C++/CLI) image runs native initialization when it is loaded for execution, which a
                    // metadata scan must never do: it is named, not loaded.
                    if (!IsILOnly(file)) { row.Error = "mixed-mode assembly: not loaded"; continue; }
                    Type[] types;
                    try
                    {
                        var assembly = Assembly.LoadFrom(file);
                        // The loader can answer with another file of the same identity: the global assembly cache, where an
                        // installed suite is registered, or a file loaded earlier. Its metadata describes this file only if
                        // it holds the same bytes.
                        if (!string.Equals(Path.GetFullPath(assembly.Location), Path.GetFullPath(file), StringComparison.OrdinalIgnoreCase)
                            && Sha256(assembly.Location) != row.Sha256)
                        { row.Error = "another file of the same identity, with other bytes, was read instead"; continue; }
                        row.References = assembly.GetReferencedAssemblies().Select(reference => reference.Name ?? "")
                            .Where(reference => reference.Length > 0).OrderBy(reference => reference, StringComparer.Ordinal).ToArray();
                        try { types = assembly.GetTypes(); }
                        catch (ReflectionTypeLoadException ex)
                        {
                            types = ex.Types.Where(type => type != null).ToArray()!;
                            row.Error = "some types could not be loaded";
                        }
                    }
                    catch (Exception ex) { row.Error = ex.GetType().Name; continue; }

                    foreach (var type in types)
                    {
                        try
                        {
                            if (type == null || !type.IsPublic || !type.IsClass || !typeof(IComponent).IsAssignableFrom(type)) continue;
                            row.ComponentTypes++;
                            foreach (var attribute in type.GetCustomAttributesData())
                            {
                                string attributeName = attribute.AttributeType.FullName ?? "";
                                if (attributeName == typeof(EditorAttribute).FullName) Count(editors, attribute, row.Name);
                                else if (attributeName == typeof(DesignerAttribute).FullName) Count(designers, attribute, row.Name);
                                else if (attributeName == typeof(LicenseProviderAttribute).FullName)
                                {
                                    row.LicensedComponentTypes++;
                                    Count(licenses, attribute, row.Name);
                                }
                            }
                            foreach (var property in type.GetProperties(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                                foreach (var attribute in property.GetCustomAttributesData())
                                    if (attribute.AttributeType.FullName == typeof(EditorAttribute).FullName) Count(editors, attribute, row.Name);
                        }
                        catch { row.UnreadableTypes++; } // counted, so a passport says it is incomplete
                    }
                }
            }
            finally
            {
                AppDomain.CurrentDomain.AssemblyResolve -= resolver;
            }

            result.Assemblies = assemblies.ToArray();
            result.Editors = Sorted(editors);
            result.Designers = Sorted(designers);
            result.LicenseProviders = Sorted(licenses);
            return result;
        }

        /// <summary>The attribute's named type (its first argument, a Type or a type name) and the base it declares (its
        /// second), assembly-version parts dropped.</summary>
        private static void Count(Dictionary<string, VendorPassportUse> into, CustomAttributeData attribute, string declaringAssembly)
        {
            if (attribute.ConstructorArguments.Count == 0) return;
            string type = TypeName(attribute.ConstructorArguments[0].Value);
            if (type.Length == 0) return;
            string baseType = attribute.ConstructorArguments.Count > 1 ? TypeName(attribute.ConstructorArguments[1].Value) : "";
            string key = type + "|" + baseType;
            if (!into.TryGetValue(key, out var use)) into[key] = use = new VendorPassportUse { Type = type, BaseType = baseType };
            use.Uses++;
            if (!use.DeclaredIn.Contains(declaringAssembly)) use.DeclaredIn = use.DeclaredIn.Concat(new[] { declaringAssembly }).ToArray();
        }

        private static string TypeName(object? value)
        {
            string text = value is Type type ? type.FullName + ", " + type.Assembly.GetName().Name : value as string ?? "";
            var parts = text.Split(',').Select(part => part.Trim()).Where(part => part.Length > 0).ToArray();
            if (parts.Length == 0) return "";
            return parts.Length == 1 ? parts[0] : parts[0] + ", " + parts[1];
        }

        private static VendorPassportUse[] Sorted(Dictionary<string, VendorPassportUse> uses) =>
            uses.Values.OrderBy(use => use.Type, StringComparer.Ordinal).ThenBy(use => use.BaseType, StringComparer.Ordinal)
                .Select(use => { use.DeclaredIn = use.DeclaredIn.OrderBy(name => name, StringComparer.Ordinal).ToArray(); return use; })
                .ToArray();

        private Assembly? ResolveSibling(string displayName)
        {
            try
            {
                string candidate = Path.Combine(_directory, new AssemblyName(displayName).Name + ".dll");
                return File.Exists(candidate) && IsILOnly(candidate) ? Assembly.LoadFrom(candidate) : null;
            }
            catch { return null; }
        }

        /// <summary>Whether the file is an IL-only .NET image (COMIMAGE_FLAGS_ILONLY in its CLR header), read from the PE
        /// headers without loading it.</summary>
        internal static bool IsILOnly(string file)
        {
            try
            {
                using var stream = File.OpenRead(file);
                using var reader = new BinaryReader(stream);
                if (stream.Length < 0x40 || reader.ReadUInt16() != 0x5A4D) return false;
                stream.Position = 0x3C;
                long pe = reader.ReadInt32();
                stream.Position = pe;
                if (reader.ReadUInt32() != 0x00004550) return false;
                stream.Position = pe + 6;
                int sections = reader.ReadUInt16();
                stream.Position = pe + 20;
                int optionalSize = reader.ReadUInt16();
                long optional = pe + 24;
                stream.Position = optional;
                int directories = reader.ReadUInt16() == 0x20B ? 112 : 96; // PE32+ : PE32
                stream.Position = optional + directories + 14 * 8; // the CLR runtime header directory
                uint clrRva = reader.ReadUInt32();
                if (clrRva == 0) return false;
                for (int i = 0; i < sections; i++)
                {
                    stream.Position = optional + optionalSize + i * 40 + 8;
                    uint virtualSize = reader.ReadUInt32(), virtualAddress = reader.ReadUInt32();
                    uint rawSize = reader.ReadUInt32(), rawPointer = reader.ReadUInt32();
                    if (clrRva < virtualAddress || clrRva >= virtualAddress + Math.Max(virtualSize, rawSize)) continue;
                    stream.Position = rawPointer + (clrRva - virtualAddress) + 16; // IMAGE_COR20_HEADER.Flags
                    return (reader.ReadUInt32() & 0x1) != 0;
                }
                return false;
            }
            catch { return false; }
        }

        private static string Sha256(string file)
        {
            using var sha = SHA256.Create();
            using var stream = File.OpenRead(file);
            return string.Concat(sha.ComputeHash(stream).Select(b => b.ToString("x2")));
        }
    }

    [Serializable]
    public sealed class VendorPassportScan
    {
        public string Directory { get; set; } = "";
        public string Prefix { get; set; } = "";
        public string? Error { get; set; }
        public VendorPassportAssembly[] Assemblies { get; set; } = Array.Empty<VendorPassportAssembly>();
        public VendorPassportUse[] Editors { get; set; } = Array.Empty<VendorPassportUse>();
        public VendorPassportUse[] Designers { get; set; } = Array.Empty<VendorPassportUse>();
        public VendorPassportUse[] LicenseProviders { get; set; } = Array.Empty<VendorPassportUse>();
    }

    [Serializable]
    public sealed class VendorPassportAssembly
    {
        public string File { get; set; } = "";
        public string Name { get; set; } = "";
        public string Version { get; set; } = "";
        public string FileVersion { get; set; } = "";
        public string PublicKeyToken { get; set; } = "";
        public string ProcessorArchitecture { get; set; } = "";
        public string Sha256 { get; set; } = "";
        public string[] References { get; set; } = Array.Empty<string>();
        public int ComponentTypes { get; set; }
        public int LicensedComponentTypes { get; set; }
        /// <summary>Public types whose metadata could not be read (a dependency an attribute names is missing).</summary>
        public int UnreadableTypes { get; set; }
        public string? Error { get; set; }
    }

    [Serializable]
    public sealed class VendorPassportUse
    {
        public string Type { get; set; } = "";
        public string BaseType { get; set; } = "";
        public int Uses { get; set; }
        public string[] DeclaredIn { get; set; } = Array.Empty<string>();
    }
}
