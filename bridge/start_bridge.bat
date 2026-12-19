@echo off
setlocal
title NPG Helper - keep this window open
cd /d "%~dp0"
echo.
echo   NPG Helper is starting... please wait.
echo.

rem ---- find Python 3 ----
set "PYEXE="
set "PYARGS="
py -3 --version >nul 2>nul
if not errorlevel 1 (
  set "PYEXE=py"
  set "PYARGS=-3"
  goto havepy
)
python --version >nul 2>nul
if not errorlevel 1 (
  set "PYEXE=python"
  goto havepy
)
call :findinstalled
if defined PYEXE goto havepy

rem ---- no Python: install it (needs internet, takes a minute) ----
echo   Python is not installed yet. Installing it now - this takes a few minutes...
echo   If Windows asks for permission, click Yes.
echo.
winget --version >nul 2>nul
if errorlevel 1 goto nowinget
winget install -e --id Python.Python.3.12 --scope user --silent --accept-package-agreements --accept-source-agreements
call :findinstalled
if defined PYEXE goto havepy

:nowinget
echo.
echo   Could not install Python by itself.
echo   1. The Python website opens now. Click the big yellow Download button.
echo   2. Run the installer. TICK "Add python.exe to PATH" at the bottom, then Install Now.
echo   3. Double-click START-Windows.bat again.
echo.
start "" "https://www.python.org/downloads/"
pause
exit /b 1

:havepy
rem ---- install the two add-ons the helper needs (first time only) ----
"%PYEXE%" %PYARGS% -c "import websockets, pynput" >nul 2>nul
if not errorlevel 1 goto run
echo   Installing helper parts (first time only, needs internet)...
"%PYEXE%" %PYARGS% -m pip install --disable-pip-version-check -q --user websockets pynput
if errorlevel 1 "%PYEXE%" %PYARGS% -m pip install --disable-pip-version-check -q websockets pynput
"%PYEXE%" %PYARGS% -c "import websockets" >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Could not install the helper parts. Check the internet connection and try again.
  pause
  exit /b 1
)

:run
"%PYEXE%" %PYARGS% bridge.py %*
echo.
echo   The helper has stopped. You can close this window.
pause
exit /b 0

:findinstalled
for %%V in (313 312 311 310 39) do (
  if exist "%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe" (
    set "PYEXE=%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe"
    set "PYARGS="
    goto :eof
  )
)
goto :eof
