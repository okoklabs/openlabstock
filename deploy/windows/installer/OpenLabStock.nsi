Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
SetDatablockOptimize on
ShowInstDetails hide
ShowUninstDetails hide
SetDateSave on
SetOverwrite on

!include "MUI2.nsh"
!ifndef ReleaseTag
  !error "ReleaseTag must be supplied by build.ps1"
!endif
!ifndef ArtifactSuffix
  !define ArtifactSuffix ""
!endif
!ifndef PayloadDir
  !error "PayloadDir must be supplied by build.ps1"
!endif
!ifndef OutputDir
  !error "OutputDir must be supplied by build.ps1"
!endif
!ifndef InstallerVersion
  !error "InstallerVersion must be supplied by build.ps1"
!endif

Name "OpenLabStock ${ReleaseTag}"
OutFile "${OutputDir}\OpenLabStock-Setup-windows-x64-${ReleaseTag}${ArtifactSuffix}.exe"
InstallDir "$LOCALAPPDATA\Programs\OpenLabStock"
VIProductVersion "${InstallerVersion}"
VIAddVersionKey /LANG=2052 "ProductName" "OpenLabStock"
VIAddVersionKey /LANG=2052 "ProductVersion" "${ReleaseTag}"
VIAddVersionKey /LANG=2052 "FileVersion" "${ReleaseTag}"
VIAddVersionKey /LANG=2052 "FileDescription" "OpenLabStock Windows Installer"
VIAddVersionKey /LANG=2052 "LegalCopyright" "OpenLabStock contributors"
; MUI sets the resource icons when it inserts its first page.
!define MUI_ICON "${PayloadDir}\OpenLabStock-v2.ico"
!define MUI_UNICON "${PayloadDir}\OpenLabStock-v2.ico"
LicenseData "${PayloadDir}\app\LICENSE"

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 OpenLabStock"
!define MUI_WELCOMEPAGE_TEXT "程序与账本分开保存。卸载后仍会保留账本和备份。$\r$\n$\r$\n升级或从便携版切换前，请在「系统设置 → 数据管理」下载备份，关闭旧版。$\r$\n$\r$\n已配对的登记机请先升级库存服务器。升级后使用实验室账号和网页个人码，原登记密码和本机旧码将停用。"
!define MUI_FINISHPAGE_TITLE "OpenLabStock 已安装"
!define MUI_FINISHPAGE_TEXT "从开始菜单打开 OpenLabStock，工作台会在浏览器中启动。$\r$\n$\r$\n首次使用请设置本机所有者密码。升级后，请先核对实验室名称和库存，再继续登记。"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!define MUI_FINISHPAGE_RUN_TEXT "立即打开 OpenLabStock"
!define MUI_FINISHPAGE_RUN_FUNCTION StartOpenLabStock
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${PayloadDir}\app\LICENSE"
!define MUI_DIRECTORYPAGE_TEXT_TOP "首次安装请选择空文件夹。升级时请保留原安装位置。请将个人文件和备份放在程序文件夹之外。"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Var StopScript
Var PowerShell
Var StopResult

Function .onInit
  SetShellVarContext current
  ReadRegStr $0 HKCU "Software\OpenLabStock" "InstallDir"
  StrCmp $0 "" fresh
  StrCpy $INSTDIR $0
  Return
  fresh:
    ; An earlier installation may have left documents or outdated assets.
    ; Offer a free default location without changing an explicit /D choice.
    StrCmp $INSTDIR "$LOCALAPPDATA\Programs\OpenLabStock" 0 ready
    StrCpy $1 1
  find_folder:
    IfFileExists "$INSTDIR\*.*" 0 ready
    IntOp $1 $1 + 1
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\OpenLabStock-$1"
    Goto find_folder
  ready:
FunctionEnd

; Never follow a directory junction or symbolic link in a packaged path.
!macro CheckInstallPath Target
  StrCpy $0 "${Target}"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r1'
  IntCmp $1 -1 +3
  IntOp $1 $1 & 0x400
  IntCmp $1 0 +1 unsafe_path unsafe_path
!macroend

!macro GuardInstallPaths
  !insertmacro CheckInstallPath "$INSTDIR"
  !insertmacro CheckInstallPath "$INSTDIR\Uninstall.exe"
  !include "${GuardList}"
  Goto paths_checked
  unsafe_path:
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "安装路径包含链接。为保护其他目录，操作已停止。请检查程序文件夹。" /SD IDOK
    Abort
  paths_checked:
!macroend

Function ReplaceExistingInstall
  !insertmacro GuardInstallPaths
  ; Only a registered installation may be updated in a non-empty folder.
  FindFirst $0 $1 "$INSTDIR\*"
  check_entry:
    StrCmp $1 "" empty
    StrCmp $1 "." next_entry
    StrCmp $1 ".." next_entry
    FindClose $0
    Goto existing
  next_entry:
    FindNext $0 $1
    Goto check_entry
  empty:
    FindClose $0
    ClearErrors
    Return
  existing:
    ReadRegStr $0 HKCU "Software\OpenLabStock" "InstallDir"
    StrCmp $0 "$INSTDIR" 0 occupied
    IfFileExists "$INSTDIR\Uninstall.exe" 0 occupied
    IfFileExists "$INSTDIR\launcher.mjs" 0 occupied
    IfFileExists "$INSTDIR\runtime\node.exe" 0 occupied
    IfFileExists "$INSTDIR\app\package.json" 0 occupied
    IfFileExists "$INSTDIR\Stop OpenLabStock.ps1" 0 occupied
    ; Older uninstallers recursively erase the whole folder. Stop the service
    ; instead, then overwrite only the files shipped in this build.
    Call StopCurrentInstall
    Return
  occupied:
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "这个文件夹已有其他文件。请选择空文件夹，或选择原来安装 OpenLabStock 的文件夹。" /SD IDOK
    Abort
FunctionEnd

Function StartOpenLabStock
  ; A silent install has no visible finish-page choice and must not open a browser.
  IfSilent start_done
  ExecShell "open" "$INSTDIR\Start OpenLabStock.vbs"
  start_done:
FunctionEnd

Section "OpenLabStock" MainSection
  SectionIn RO
  SetShellVarContext current
  Call ReplaceExistingInstall
  SetOutPath "$INSTDIR"
  File /r "${PayloadDir}\*"
  WriteRegStr HKCU "Software\OpenLabStock" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "DisplayName" "OpenLabStock"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "DisplayVersion" "${ReleaseTag}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "Publisher" "OpenLabStock contributors"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "NoRepair" 1

  CreateDirectory "$SMPROGRAMS\OpenLabStock"
  CreateShortCut "$SMPROGRAMS\OpenLabStock\OpenLabStock.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\Start OpenLabStock.vbs"' "$INSTDIR\OpenLabStock-v2.ico"
  CreateShortCut "$SMPROGRAMS\OpenLabStock\Stop OpenLabStock.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\Stop OpenLabStock.vbs"' "$INSTDIR\OpenLabStock-v2.ico"
  CreateShortCut "$SMPROGRAMS\OpenLabStock\Backup OpenLabStock.lnk" "$INSTDIR\Backup OpenLabStock.cmd" "" "$INSTDIR\OpenLabStock-v2.ico"
  CreateShortCut "$SMPROGRAMS\OpenLabStock\重置本机管理员密码.lnk" "$SYSDIR\cmd.exe" '/d /c ""$INSTDIR\Reset Password.cmd""' "$INSTDIR\OpenLabStock-v2.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "DisplayIcon" '"$INSTDIR\OpenLabStock-v2.ico",0'
  WriteUninstaller "$INSTDIR\Uninstall.exe"
SectionEnd

Section "创建桌面快捷方式" DesktopShortcut
  SetShellVarContext current
  CreateShortCut "$DESKTOP\OpenLabStock.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\Start OpenLabStock.vbs"' "$INSTDIR\OpenLabStock-v2.ico"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ReadRegStr $0 HKCU "Software\OpenLabStock" "InstallDir"
  StrCmp $0 "$INSTDIR" registered
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "此文件夹与当前安装位置不符。请从 Windows 设置中卸载 OpenLabStock。" /SD IDOK
    Abort
  registered:
  !insertmacro GuardInstallPaths
  Call un.StopCurrentInstall
  Delete "$DESKTOP\OpenLabStock.lnk"
  Delete "$SMPROGRAMS\OpenLabStock\OpenLabStock.lnk"
  Delete "$SMPROGRAMS\OpenLabStock\Stop OpenLabStock.lnk"
  Delete "$SMPROGRAMS\OpenLabStock\Backup OpenLabStock.lnk"
  Delete "$SMPROGRAMS\OpenLabStock\重置本机管理员密码.lnk"
  RMDir "$SMPROGRAMS\OpenLabStock"
  DeleteRegKey HKCU "Software\OpenLabStock"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock"
  !include "${RemoveList}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  ; Never remove $LOCALAPPDATA\OpenLabStock\Warehouse: it contains user data.
SectionEnd

!macro StopInstalledService Prefix
Function ${Prefix}StopCurrentInstall
  StrCpy $StopScript "$INSTDIR\Stop OpenLabStock.ps1"
  IfFileExists "$StopScript" 0 done
  StrCpy $PowerShell "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ClearErrors
  ExecWait '"$PowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$StopScript" -Quiet' $StopResult
  IfErrors stop_failed
  IntCmp $StopResult 0 done
  stop_failed:
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "工作台仍在运行，操作已停止。请先从开始菜单运行 Stop OpenLabStock。" /SD IDOK
    Abort
  done:
FunctionEnd
!macroend
!insertmacro StopInstalledService ""
!insertmacro StopInstalledService "un."
