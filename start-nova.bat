@echo off
rem Starts Nova and her permanent address (https://nova.dolendesign.com). Close both windows to stop.
cd /d "%~dp0"
start "Nova server" cmd /k node server.js
start "Nova tunnel" cmd /k cloudflared tunnel --config "%USERPROFILE%\.cloudflared\nova-phone.yml" run
