# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (c) 2026 ZCQ_12088016606

# FocusRig - clean-room implementation.
# Based only on docs/.../01-...frozen spec, sections 3.1 and 4.1.
#
# Collector: compiles the C# pointer probe, writes the camtrace v2 header, then
# samples the pointer and input state on a fixed cadence until the host
# terminates this process. Only read-only Win32 queries are used; the recording
# pipeline is never touched.
#
# ASCII-only on purpose: Windows PowerShell 5.1 reads this file as ANSI.
#
# License: GPL-3.0-or-later (same as the project).

param(
    [Parameter(Mandatory = $true)][string]$TraceFile,
    [Parameter(Mandatory = $true)][string]$HelperFile
)

$ErrorActionPreference = 'Stop'

# Frozen values from spec section 10 (the collector is launched with only
# -TraceFile / -HelperFile, so its cadence constants live here).
$PollIntervalMs = 20
$FlushIntervalMs = 120
$FlushBufferChars = 8192

$helperMessage = ''
$probe = $null
try {
    Add-Type -Path $HelperFile -ErrorAction Stop
    $probe = New-Object FocusRig.Capture.FocusRigPointerProbe
} catch {
    $helperMessage = $_.Exception.Message
    # The prime path above is the specification's Add-Type compile. Some
    # restricted hosts forbid the security-descriptor creation that the
    # CodeDom temp-file layer needs, and assembly loading from a path may be
    # rejected as well; in that case compile the same C# source with the .NET
    # Framework compiler and load the produced bytes directly. The header is
    # still written only after the helper compiled; if both paths fail the
    # collector writes HELPER_FAIL and exits.
    try {
        $compilerRoot = [System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
        $compilerPath = [System.IO.Path]::Combine($compilerRoot, 'csc.exe')
        if (-not [System.IO.File]::Exists($compilerPath)) {
            throw ('csc.exe not found under ' + $compilerRoot)
        }
        $assemblyPath = [System.IO.Path]::ChangeExtension($HelperFile, '.dll')
        $compilerOutput = & $compilerPath /nologo /target:library "/out:$assemblyPath" $HelperFile 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw ('csc exited with ' + $LASTEXITCODE + ': ' + ($compilerOutput -join ' | '))
        }
        $helperAssembly = [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($assemblyPath))
        $probeType = $helperAssembly.GetType('FocusRig.Capture.FocusRigPointerProbe', $true)
        $probe = [System.Activator]::CreateInstance($probeType)
        [Console]::Error.WriteLine('[collector] helper compiled through the csc fallback path')
        try {
            [System.IO.File]::Delete($assemblyPath)
        } catch {
            # Deleting the temporary assembly is best effort only.
        }
    } catch {
        $helperMessage = $helperMessage + ' / fallback: ' + $_.Exception.Message
    }
}
if ($probe -eq $null) {
    [Console]::Out.WriteLine('HELPER_FAIL')
    [Console]::Error.WriteLine('[collector] C# helper compile failed: ' + $helperMessage)
    exit 2
}

$invariant = [System.Globalization.CultureInfo]::InvariantCulture

# Normalize one pixel coordinate into [0, 1]; non-finite values become 0.
function Convert-PointerCoordinate([int]$pixels, [int]$extent) {
    if ($extent -le 0) {
        return 0.0
    }
    $ratio = [double]$pixels / [double]$extent
    if ([double]::IsNaN($ratio) -or [double]::IsInfinity($ratio)) {
        return 0.0
    }
    if ($ratio -lt 0.0) {
        return 0.0
    }
    if ($ratio -gt 1.0) {
        return 1.0
    }
    return $ratio
}

# Read the main screen extent once and cache it; on failure use 1 x 1 (spec 4.1).
$screenWidth = 1
$screenHeight = 1
if ($probe.ReadScreenSize()) {
    $screenWidth = $probe.ScreenWidth
    $screenHeight = $probe.ScreenHeight
}

$originUnixMs = [System.DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$headerText = '{"format":"focus-rig-trace","revision":2,"originUnixMs":' + $originUnixMs + ',"viewport":{"width":' + $screenWidth + ',"height":' + $screenHeight + '}}'

$writer = $null
$stream = $null
$buffer = New-Object System.Text.StringBuilder
$clock = $null
$lastFlushMs = 0.0
$tickCount = 0
$previousPrimary = $false
$previousSecondary = $false
$previousMiddle = $false
$previousMark = $false
$exitCode = 0

try {
    $stream = [System.IO.File]::Open($TraceFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $writer = New-Object System.IO.StreamWriter($stream, $utf8NoBom)

    # The header is written only after the C# helper compiled successfully.
    $writer.Write($headerText)
    $writer.Write("`n")
    $writer.Flush()

    $clock = [System.Diagnostics.Stopwatch]::StartNew()

    while ($true) {
        $stampText = [int][Math]::Floor($clock.Elapsed.TotalMilliseconds)
        $stampText = $stampText.ToString($invariant)

        $pixelX = 0
        $pixelY = 0
        $cursorOk = $probe.ReadCursor()
        if ($cursorOk) {
            $pixelX = $probe.CursorPixelsX
            $pixelY = $probe.CursorPixelsY
        }
        $textX = (Convert-PointerCoordinate $pixelX $screenWidth).ToString('0.######', $invariant)
        $textY = (Convert-PointerCoordinate $pixelY $screenHeight).ToString('0.######', $invariant)

        # One pointer sample per poll, even while the pointer rests (spec 4.1).
        [void]$buffer.Append('{"kind":"pointer","t":')
        [void]$buffer.Append($stampText)
        [void]$buffer.Append(',"x":')
        [void]$buffer.Append($textX)
        [void]$buffer.Append(',"y":')
        [void]$buffer.Append($textY)
        [void]$buffer.Append('}')
        [void]$buffer.Append("`n")

        # Button/key edges only; both the down and the up edge are recorded.
        $probe.ReadEdges()
        if ($probe.PrimaryHeld -ne $previousPrimary) {
            if ($probe.PrimaryHeld) { $phaseText = 'down' } else { $phaseText = 'up' }
            [void]$buffer.Append('{"kind":"button","t":')
            [void]$buffer.Append($stampText)
            [void]$buffer.Append(',"x":')
            [void]$buffer.Append($textX)
            [void]$buffer.Append(',"y":')
            [void]$buffer.Append($textY)
            [void]$buffer.Append(',"button":"primary","phase":"')
            [void]$buffer.Append($phaseText)
            [void]$buffer.Append('"}')
            [void]$buffer.Append("`n")
            $previousPrimary = $probe.PrimaryHeld
        }
        if ($probe.SecondaryHeld -ne $previousSecondary) {
            if ($probe.SecondaryHeld) { $phaseText = 'down' } else { $phaseText = 'up' }
            [void]$buffer.Append('{"kind":"button","t":')
            [void]$buffer.Append($stampText)
            [void]$buffer.Append(',"x":')
            [void]$buffer.Append($textX)
            [void]$buffer.Append(',"y":')
            [void]$buffer.Append($textY)
            [void]$buffer.Append(',"button":"secondary","phase":"')
            [void]$buffer.Append($phaseText)
            [void]$buffer.Append('"}')
            [void]$buffer.Append("`n")
            $previousSecondary = $probe.SecondaryHeld
        }
        if ($probe.MiddleHeld -ne $previousMiddle) {
            if ($probe.MiddleHeld) { $phaseText = 'down' } else { $phaseText = 'up' }
            [void]$buffer.Append('{"kind":"button","t":')
            [void]$buffer.Append($stampText)
            [void]$buffer.Append(',"x":')
            [void]$buffer.Append($textX)
            [void]$buffer.Append(',"y":')
            [void]$buffer.Append($textY)
            [void]$buffer.Append(',"button":"middle","phase":"')
            [void]$buffer.Append($phaseText)
            [void]$buffer.Append('"}')
            [void]$buffer.Append("`n")
            $previousMiddle = $probe.MiddleHeld
        }
        if ($probe.MarkHeld -ne $previousMark) {
            if ($probe.MarkHeld) { $phaseText = 'down' } else { $phaseText = 'up' }
            [void]$buffer.Append('{"kind":"key","t":')
            [void]$buffer.Append($stampText)
            [void]$buffer.Append(',"x":')
            [void]$buffer.Append($textX)
            [void]$buffer.Append(',"y":')
            [void]$buffer.Append($textY)
            [void]$buffer.Append(',"key":"KeyW","phase":"')
            [void]$buffer.Append($phaseText)
            [void]$buffer.Append('"}')
            [void]$buffer.Append("`n")
            $previousMark = $probe.MarkHeld
        }

        $elapsedMs = $clock.Elapsed.TotalMilliseconds
        if ($buffer.Length -ge $FlushBufferChars -or ($elapsedMs - $lastFlushMs) -ge $FlushIntervalMs) {
            if ($buffer.Length -gt 0) {
                $writer.Write($buffer.ToString())
                $writer.Flush()
                [void]$buffer.Clear()
            }
            $lastFlushMs = $elapsedMs
        }

        # Fixed-cadence scheduling against the high resolution clock.
        $tickCount += 1
        $targetMs = $tickCount * $PollIntervalMs
        $remaining = $targetMs - $clock.Elapsed.TotalMilliseconds
        if ($remaining -ge 1.0) {
            [System.Threading.Thread]::Sleep([int][Math]::Floor($remaining))
        }
    }
} catch {
    [Console]::Error.WriteLine('[collector] sampling loop failed: ' + $_.Exception.Message)
    $exitCode = 1
} finally {
    try {
        if ($writer -ne $null) {
            if ($buffer.Length -gt 0) {
                $writer.Write($buffer.ToString())
                [void]$buffer.Clear()
            }
            $writer.Flush()
        }
    } catch {
        [Console]::Error.WriteLine('[collector] final flush failed: ' + $_.Exception.Message)
    }
    try {
        if ($writer -ne $null) {
            $writer.Dispose()
        }
    } catch {
    }
    try {
        if ($stream -ne $null) {
            $stream.Dispose()
        }
    } catch {
    }
}

exit $exitCode
