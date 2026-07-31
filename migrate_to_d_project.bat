@echo off
echo =========================================
echo  AI Vault 迁移到 D:\project\ai-vault
echo =========================================

set SRC=%~dp0
set DEST=D:\project\ai-vault

echo 正在创建目标目录 %DEST% ...
if not exist "%DEST%" mkdir "%DEST%"
if not exist "%DEST%\public" mkdir "%DEST%\public"

echo 正在复制文件到 %DEST% ...
copy /Y "%SRC%server.js" "%DEST%\"
copy /Y "%SRC%package.json" "%DEST%\"
copy /Y "%SRC%data.json" "%DEST%\"
copy /Y "%SRC%public\index.html" "%DEST%\public\"

echo.
echo =========================================
echo 迁移成功完成！项目现位于: D:\project\ai-vault
echo =========================================
pause
