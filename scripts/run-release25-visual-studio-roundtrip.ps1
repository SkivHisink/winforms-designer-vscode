# Release 2.4.0, R25-07: the Visual Studio leg of the DevExpress round trip.
#
# Takes a project the VS Code designer saved, opens it in an installed Visual Studio through DTE, builds it, loads
# VendorForm in the Windows Forms designer, runs the designer's own Select All + Align Lefts (so Visual Studio
# serializes the form again), saves, and builds again. Writes manifest.json with the hashes before and after, the
# designer and build outcomes, the control positions Visual Studio wrote, and a screenshot of the designer.
# Driven by scripts/run-release25-vendor-host-tests.mjs --visual-studio; it opens a Visual Studio window.
param(
  [Parameter(Mandatory = $true)] [string] $ProjectDirectory,
  [Parameter(Mandatory = $true)] [string] $EvidenceDirectory,
  [ValidatePattern('^VisualStudio\.DTE\.\d+\.0$')] [string] $DteProgId = 'VisualStudio.DTE.18.0'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class Release25VisualStudioNative
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
}

[ComImport, Guid("00000016-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IRelease25OleMessageFilter
{
    [PreserveSig] int HandleInComingCall(int callType, IntPtr taskCaller, int tickCount, IntPtr interfaceInfo);
    [PreserveSig] int RetryRejectedCall(IntPtr taskCallee, int tickCount, int rejectType);
    [PreserveSig] int MessagePending(IntPtr taskCallee, int tickCount, int pendingType);
}

public sealed class Release25OleMessageFilter : IRelease25OleMessageFilter
{
    private static IRelease25OleMessageFilter previous;

    [DllImport("ole32.dll")]
    private static extern int CoRegisterMessageFilter(IRelease25OleMessageFilter newFilter, out IRelease25OleMessageFilter oldFilter);

    public static void Register()
    {
        IRelease25OleMessageFilter oldFilter;
        int result = CoRegisterMessageFilter(new Release25OleMessageFilter(), out oldFilter);
        if (result != 0) Marshal.ThrowExceptionForHR(result);
        previous = oldFilter;
    }

    public static void Revoke()
    {
        IRelease25OleMessageFilter ignored;
        CoRegisterMessageFilter(previous, out ignored);
        previous = null;
    }

    public int HandleInComingCall(int callType, IntPtr taskCaller, int tickCount, IntPtr interfaceInfo) { return 0; }
    public int RetryRejectedCall(IntPtr taskCallee, int tickCount, int rejectType) { return rejectType == 2 ? 250 : -1; }
    public int MessagePending(IntPtr taskCallee, int tickCount, int pendingType) { return 2; }
}
'@

function Get-Sha256([string] $Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }

function Get-Hashes([string] $Directory) {
  $hashes = [ordered]@{}
  foreach ($name in @('DxVendor.csproj', 'VendorForm.cs', 'VendorForm.Designer.cs', 'VendorForm.resx')) {
    $file = Join-Path $Directory $name
    if (Test-Path -LiteralPath $file -PathType Leaf) { $hashes[$name] = Get-Sha256 $file }
  }
  return $hashes
}

function Get-Lefts([string] $DesignerFile) {
  $text = [System.IO.File]::ReadAllText($DesignerFile)
  $lefts = [ordered]@{}
  foreach ($id in @('labelTitle', 'xtraTabControl1', 'simpleButtonOk')) {
    $match = [regex]::Match($text, "this\.$id\.Location = new System\.Drawing\.Point\((-?\d+), (-?\d+)\);")
    $lefts[$id] = if ($match.Success) { [int]$match.Groups[1].Value } else { $null }
  }
  return $lefts
}

function Wait-Command($Dte, [string] $Name, [int] $Seconds) {
  $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
  while ([DateTime]::UtcNow -lt $deadline) {
    try { if ([bool]$Dte.Commands.Item($Name).IsAvailable) { return $true } } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# Activate the document window that hosts the design surface. VS 18's out-of-process DTE leaves window captions
# empty, so the window is recognised by behaviour: Lock Controls is a command of the Windows Forms designer only.
function Enter-DesignWindow($Dte, $Item) {
  # Designer commands route through the focused frame, so the IDE itself must be the active application.
  try { $null = $Dte.MainWindow.Activate() } catch { }
  try { [void][Release25VisualStudioNative]::SetForegroundWindow([IntPtr]([int64]$Dte.MainWindow.HWnd)) } catch { }
  $candidates = @()
  try { $candidates += @($Item.Document.Windows) } catch { }
  try { $candidates += @($Dte.Windows | Where-Object { try { [string]$_.Kind -eq 'Document' } catch { $false } }) } catch { }
  foreach ($candidate in $candidates) {
    try { $null = $candidate.Activate() } catch { continue }
    if (Wait-Command $Dte 'Format.LockControls' 3) { return $true }
  }
  return $false
}

# Select every top-level control on the design surface and wait for Align Lefts to be offered.
function Select-AllOnDesignSurface($Dte) {
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try { $null = $Dte.ExecuteCommand('Edit.SelectAll') } catch { }
    if (Wait-Command $Dte 'Format.AlignLefts' 6) { return $attempt }
  }
  return 0
}

function Invoke-Build($Dte) {
  $Dte.Solution.SolutionBuild.Build($true)
  return [int]$Dte.Solution.SolutionBuild.LastBuildInfo
}

function Save-Screenshot($Dte, [string] $SolutionName, [string] $Destination) {
  # Best effort: a locked or non-interactive desktop has nothing to capture, and the verdict never depends on pixels.
  try { return Save-ScreenshotCore $Dte $SolutionName $Destination } catch { return $null }
}

function Save-ScreenshotCore($Dte, [string] $SolutionName, [string] $Destination) {
  $hwnd = [IntPtr]::Zero
  try { $hwnd = [IntPtr]([int64]$Dte.MainWindow.HWnd) } catch { }
  if ($hwnd -eq [IntPtr]::Zero) {
    $process = @(Get-Process devenv -ErrorAction SilentlyContinue | Where-Object {
        $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like "*$SolutionName*"
      } | Sort-Object StartTime -Descending | Select-Object -First 1)
    if ($process.Count -eq 1) { $hwnd = $process[0].MainWindowHandle }
  }
  if ($hwnd -eq [IntPtr]::Zero) { return $null }
  [void][Release25VisualStudioNative]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 700
  $rect = New-Object Release25VisualStudioNative+RECT
  if (-not [Release25VisualStudioNative]::GetWindowRect($hwnd, [ref]$rect)) { return $null }
  $width = $rect.Right - $rect.Left; $height = $rect.Bottom - $rect.Top
  if ($width -le 0 -or $height -le 0) { return $null }
  $bitmap = New-Object System.Drawing.Bitmap $width, $height
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $printed = $false
    try {
      $hdc = $graphics.GetHdc()
      try { $printed = [Release25VisualStudioNative]::PrintWindow($hwnd, $hdc, 2) } finally { $graphics.ReleaseHdc($hdc) }
    } finally { $graphics.Dispose() }
    if (-not $printed) { return $null }
    $bitmap.Save($Destination, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally { $bitmap.Dispose() }
  return [System.IO.Path]::GetFileName($Destination)
}

$project = (Resolve-Path -LiteralPath $ProjectDirectory).Path
$csproj = Join-Path $project 'DxVendor.csproj'
$form = Join-Path $project 'VendorForm.cs'
$designer = Join-Path $project 'VendorForm.Designer.cs'
foreach ($required in @($csproj, $form, $designer)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Missing round-trip input: $required" }
}
New-Item -ItemType Directory -Path $EvidenceDirectory -Force | Out-Null
$solutionDirectory = Join-Path (Split-Path -Parent $project) 'VisualStudioSolution'
New-Item -ItemType Directory -Path $solutionDirectory -Force | Out-Null
$solutionName = 'Release25VendorRoundTrip'

$manifest = [ordered]@{
  schemaVersion = 1
  scenarioId = 'R25-07-visual-studio-leg'
  status = 'FAIL'
  dteProgId = $DteProgId
  before = Get-Hashes $project
  leftsBefore = Get-Lefts $designer
}
$designerBefore = [System.IO.File]::ReadAllText($designer)

$dte = $null
try {
  [Release25OleMessageFilter]::Register()
  $dte = New-Object -ComObject $DteProgId
  $dte.UserControl = $false
  $dte.SuppressUI = $true
  $dte.MainWindow.Visible = $true
  $manifest.visualStudio = [ordered]@{ version = [string]$dte.Version; edition = [string]$dte.Edition }
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
  if (Test-Path -LiteralPath $vswhere) {
    $major = ([string]$dte.Version).Split('.')[0]
    $instance = @(& $vswhere -all -prerelease -format json -utf8 | Out-String | ConvertFrom-Json) | Where-Object {
      ([string]$_.installationVersion).StartsWith("$major.")
    } | Select-Object -First 1
    if ($null -ne $instance) {
      $manifest.visualStudio.displayName = [string]$instance.displayName
      $manifest.visualStudio.installationVersion = [string]$instance.installationVersion
    }
  }

  $solution = $null
  $deadline = [DateTime]::UtcNow.AddSeconds(60)
  while ($null -eq $solution -and [DateTime]::UtcNow -lt $deadline) {
    try { $solution = $dte.Solution } catch { $solution = $null }
    if ($null -eq $solution) { Start-Sleep -Milliseconds 250 }
  }
  if ($null -eq $solution) { throw 'Visual Studio did not initialize its Solution service within 60 seconds.' }
  $solution.Create($solutionDirectory, $solutionName)
  [void]$solution.AddFromFile($csproj, $false)
  $solution.SaveAs((Join-Path $solutionDirectory "$solutionName.sln"))
  Start-Sleep -Seconds 4

  $manifest.buildBeforeDesigner = Invoke-Build $dte
  if ($manifest.buildBeforeDesigner -ne 0) { throw "Visual Studio could not build the VS Code source: $($manifest.buildBeforeDesigner) project(s) failed." }
  $dte.SuppressUI = $false

  $item = $dte.Solution.FindProjectItem($form)
  if ($null -eq $item) { throw "Visual Studio did not resolve $form" }
  $window = $item.Open('{00000000-0000-0000-0000-000000000000}')
  $window.Visible = $true
  $null = $window.Activate()
  Start-Sleep -Seconds 2
  try { $null = $dte.ExecuteCommand('View.ViewDesigner') } catch { }
  # The designer is loaded when its own selection commands are enabled; an error page or code view never enables
  # Align Lefts after Select All.
  $manifest.selectAllAvailable = Wait-Command $dte 'Edit.SelectAll' 90
  Start-Sleep -Seconds 5
  try { $manifest.designerCaption = [string]$dte.ActiveWindow.Caption } catch { $manifest.designerCaption = '' }
  $manifest.screenshotLoaded = Save-Screenshot $dte $solutionName (Join-Path $EvidenceDirectory 'visual-studio-designer.png')
  if (-not $manifest.selectAllAvailable) { throw 'The Visual Studio designer did not enable Edit.SelectAll.' }
  $manifest.designWindowFound = Enter-DesignWindow $dte $item
  if (-not $manifest.designWindowFound) {
    # No window offered the designer's own commands. Either the design surface never got keyboard focus (Windows keeps
    # the foreground with the application the user is working in) or the designer did not load; the screenshot shows
    # which. Neither is a pass, and the leg does not guess between them.
    $manifest.status = 'GATED'
    $screenshot = if ($manifest.screenshotLoaded) { " (see $($manifest.screenshotLoaded))" } else { ' (no screenshot could be taken)' }
    $manifest.gatedReason = "No Visual Studio window offered the Windows Forms designer commands: the designer did not load, or Visual Studio could not take keyboard focus$screenshot. Run attended, from a foreground console with the desktop visible."
    return
  }
  $manifest.selectAllAttempts = Select-AllOnDesignSurface $dte
  $manifest.alignLeftsAvailable = $manifest.selectAllAttempts -gt 0
  if ($manifest.alignLeftsAvailable) {
    $manifest.visualStudioEdit = 'Format.AlignLefts'
    $null = $dte.ExecuteCommand('Format.AlignLefts')
  } else {
    # Select All also selects the grid's view and columns, which are components, and Visual Studio then withholds the
    # alignment commands. Select the first control in tab order instead and move it with the designer's arrow-key
    # command; both commands exist only on a loaded design surface.
    $null = Enter-DesignWindow $dte $item
    $null = $dte.ExecuteCommand('Edit.SelectNextControl')
    Start-Sleep -Seconds 1
    $manifest.moveControlAvailable = Wait-Command $dte 'Edit.MoveControlRight' 10
    if (-not $manifest.moveControlAvailable) { throw 'The Visual Studio designer offered neither Align Lefts nor Move Control.' }
    $manifest.visualStudioEdit = 'Edit.MoveControlRight'
    for ($step = 0; $step -lt 8; $step++) { $null = $dte.ExecuteCommand('Edit.MoveControlRight') }
  }
  Start-Sleep -Seconds 4
  $null = $dte.ExecuteCommand('File.SaveAll')
  Start-Sleep -Seconds 3
  $manifest.screenshotAligned = Save-Screenshot $dte $solutionName (Join-Path $EvidenceDirectory 'visual-studio-aligned.png')

  $manifest.buildAfterDesigner = Invoke-Build $dte
  $manifest.after = Get-Hashes $project
  $manifest.leftsAfter = Get-Lefts $designer
  $designerAfter = [System.IO.File]::ReadAllText($designer)
  $manifest.designerRewritten = $designerAfter -ne $designerBefore
  $lefts = @($manifest.leftsAfter.Values)
  $moved = @($manifest.leftsAfter.Keys | Where-Object { $manifest.leftsAfter[$_] -ne $manifest.leftsBefore[$_] })
  $manifest.movedControls = $moved
  $manifest.positionsAsCommanded = if ($manifest.visualStudioEdit -eq 'Format.AlignLefts') {
    @($lefts | Where-Object { $null -eq $_ }).Count -eq 0 -and @($lefts | Select-Object -Unique).Count -eq 1
  } else {
    $moved.Count -eq 1 -and $manifest.leftsAfter[$moved[0]] -gt $manifest.leftsBefore[$moved[0]]
  }
  $manifest.designerLines = [ordered]@{
    before = ($designerBefore -split "`r?`n").Count
    after = ($designerAfter -split "`r?`n").Count
  }
  # The designer commands are enabled only on a loaded design surface, so the designer verdict is the command and the
  # source Visual Studio wrote; the window caption is recorded but VS 18's out-of-process DTE may leave it empty.
  $manifest.status = if ($manifest.designerRewritten -and $manifest.positionsAsCommanded -and
    $manifest.buildAfterDesigner -eq 0) { 'PASS' } else { 'FAIL' }
} catch {
  $manifest.error = $_.Exception.Message
  throw
} finally {
  if ($null -ne $dte) {
    try { $dte.Solution.Close($false) } catch { }
    try { $dte.Quit() } catch { }
    [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($dte)
  }
  [Release25OleMessageFilter]::Revoke()
  $manifest.completedAt = (Get-Date).ToUniversalTime().ToString('o')
  $json = $manifest | ConvertTo-Json -Depth 8
  [System.IO.File]::WriteAllText((Join-Path $EvidenceDirectory 'manifest.json'), $json + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
}
if ($manifest.status -ne 'PASS') { exit 1 }
