# Creates Desktop\Catch Comics Command Centre V2.lnk with its own icon.
# Leaves the original "Catch Comics Command Centre" shortcut untouched.
$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Cmd  = Join-Path $PSScriptRoot 'open-command-centre-v2.cmd'
$Icon = Join-Path $PSScriptRoot 'command-centre-v2.ico'
$Lnk  = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Catch Comics Command Centre V2.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($Lnk)
$s.TargetPath = $Cmd; $s.WorkingDirectory = $RepoRoot; $s.WindowStyle = 1
$s.Description = 'Run health + smoke checks and open the redesigned Command Centre (V2)'
$s.IconLocation = "$Icon,0"; $s.Save()
Write-Host "Created $Lnk"
