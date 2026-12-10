Option Explicit
Dim shell, fso, folder, powershell, script, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
script = folder & "\Start OpenLabStock.ps1"
command = """" & powershell & """ -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & script & """"
shell.Run command, 0, False
