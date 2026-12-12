# Adds (or with -Remove, removes) a shortcut in your Startup folder that runs the bridge hidden
# when you sign in to Windows. Output goes to bridge.log in this folder.
#   powershell -ExecutionPolicy Bypass -File autostart.ps1
#   powershell -ExecutionPolicy Bypass -File autostart.ps1 -Remove
param([switch]$Remove)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'Rejected Draft Remote.lnk'

if ($Remove) {
    if (Test-Path $link) { Remove-Item $link; "Removed $link" } else { 'No autostart shortcut found.' }
    return
}

$node = (Get-Command node -ErrorAction Stop).Source
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($link)
$s.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$s.Arguments = "-NoProfile -WindowStyle Hidden -Command `"& '$node' server.mjs *>> bridge.log`""
$s.WorkingDirectory = $here
$s.WindowStyle = 7   # minimized; -WindowStyle Hidden then hides it
$s.Description = 'Rejected Draft Remote bridge'
$s.Save()
"Created $link"
