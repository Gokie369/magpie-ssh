Option Explicit
' Stop the panel and all of its tunnels without showing a console window.
Dim shell, fso, dir, rc, localDir, logPath
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = dir
localDir = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\magpie-ssh-panel"
If Not fso.FolderExists(localDir) Then fso.CreateFolder localDir
logPath = localDir & "\panel-stop.log"
rc = shell.Run("cmd /c node.exe server.js --stop > """ & logPath & """ 2>&1", 0, True)
If rc <> 0 Then
  MsgBox "The panel is not running, or it could not be stopped." & vbCrLf & "See " & logPath & " for details.", 48, "magpie SSH Tunnel Panel"
End If
