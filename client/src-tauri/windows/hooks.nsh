; Running the installer over an existing install = quick in-place update:
; no "reinstall / uninstall" page, no uninstaller, login and settings kept, app restarted.
; Tauri includes this file before its own variables/defines exist, so the check relaunches
; the installer with Tauri's built-in update flags instead of touching its variables.
!define MUI_CUSTOMFUNCTION_GUIINIT AvatarLinkDetectUpdate

Function AvatarLinkDetectUpdate
  ; installMode is currentUser, so the previous install is registered under HKCU
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Avatar Link" "UninstallString"
  StrCmp $0 "" done
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/UPDATE" $2
  IfErrors 0 done ; already running as the update
  Exec '"$EXEPATH" /P /UPDATE'
  Quit
  done:
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  ${If} $UpdateMode = 1
    Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
  ${EndIf}
!macroend
