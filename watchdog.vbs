' Runs watchdog.bat without flashing a window.
CreateObject("WScript.Shell").Run """" & Replace(WScript.ScriptFullName, ".vbs", ".bat") & """", 0, False
