@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ========================================
echo  Portal 自动登录 - 初始化钉钉登录态
echo ========================================
echo.
node setup.js
echo.
pause
