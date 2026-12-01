' Hidden launcher: runs the py-service with no console window, used by the startup shortcut.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

d = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FolderExists(d & "\logs") Then fso.CreateFolder d & "\logs"

sh.CurrentDirectory = d
sh.Environment("Process")("PYTHONIOENCODING") = "utf-8"
sh.Run "cmd /c uv run uvicorn app:app --port 8001 --host 127.0.0.1 >> logs\uvicorn.log 2>&1", 0, False