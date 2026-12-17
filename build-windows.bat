@echo off
rem Rebuild the exe on Windows (also stamps the icon). Needs Node.js installed.
call npm install
call npm run pack-win
echo.
echo Done. Open dist\MerchantHub-win32-x64\MerchantHub.exe
pause
