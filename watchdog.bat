@echo off
rem Runs every 5 minutes (Windows Task Scheduler "Nova watchdog"): restarts Nova's server or tunnel if either is down.
cd /d "%~dp0"
netstat -ano | find ":8080 " | find "LISTENING" >nul || (
  echo %date% %time% server was down, restarted>>watchdog.log
  start "Nova server" cmd /k node server.js
)
tasklist /fi "imagename eq cloudflared.exe" | find /i "cloudflared.exe" >nul || (
  echo %date% %time% tunnel was down, restarted>>watchdog.log
  start "Nova tunnel" cmd /k cloudflared tunnel --config "%USERPROFILE%\.cloudflared\nova-phone.yml" run
)
