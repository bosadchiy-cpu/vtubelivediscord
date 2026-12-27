; (UTF-8 with BOM, otherwise makensis garbles the Russian text)
; Running the installer over an existing install = quick in-place update:
; no "reinstall / uninstall" page, no uninstaller, login and settings kept, app restarted.
; Tauri includes this file before its own variables/defines exist, so the check relaunches
; the installer with Tauri's built-in update flags instead of touching its variables.
!define MUI_CUSTOMFUNCTION_GUIINIT DetectUpdate

; Before 1.7.0 the program was called "Avatar Link". Tauri names the folder, registry keys and shortcuts
; after the product, so the two hooks below take over such a copy instead of leaving it next to the new one.
!define OLDNAME "Avatar Link"
!define OLDUNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${OLDNAME}"
Var OldDir ; folder of the "Avatar Link" copy, empty if there is none

Function DetectUpdate
  ; installMode is currentUser, so the previous install is registered under HKCU
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Vtubster" "UninstallString"
  ReadRegStr $1 HKCU "${OLDUNINSTKEY}" "UninstallString"
  StrCpy $0 $0 -1 1 ; strip the quotes
  StrCpy $1 $1 -1 1
  ; an entry without its uninstaller is a broken install: show the normal wizard, where the folder can be changed,
  ; without the entry, or Tauri's page would first run the missing uninstaller
  IfFileExists $0 +2
  IfFileExists $1 0 broken
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/UPDATE" $2
  IfErrors 0 done ; already running as the update
  Exec '"$EXEPATH" /P /UPDATE /R' ; /R = start the app when done
  Quit
  broken:
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Vtubster" "UninstallString"
  done:
FunctionEnd

; A file that cannot be written stops the install: no "Ignore" button, which left an installed entry without the program.
AllowSkipFiles off

; Before anything is copied: can the folder be written, can the program file be replaced?
; Runs when the folder page is left ("Cancel" stays on that page) and again in the install section, for updates.
; It lives in this macro because Tauri's defines and variables exist only from here on.
!macroundef MUI_PAGE_DIRECTORY
!macro MUI_PAGE_DIRECTORY
  Function CheckTarget
    StrCpy $CmdLineInstallDir $INSTDIR ; a folder chosen on the page wins over the folder of an old copy
    retry:
    StrCpy $2 0
    check:
    StrCpy $0 ""
    CreateDirectory $INSTDIR
    ClearErrors
    FileOpen $1 "$INSTDIR\write-test.tmp" w
    ${If} ${Errors}
      StrCpy $0 "Нет прав на запись в папку:$\n$INSTDIR$\n$\n"
      ${If} $PassiveMode = 1
        StrCpy $0 "$0Удалите программу через «Параметры» → «Приложения» (галочку «Удалить данные приложения» не ставьте), затем скачайте установщик заново и запустите его: он предложит подходящую папку."
      ${Else}
        StrCpy $0 "$0Нажмите «Отмена» и выберите другую папку. Эта подходит всегда:$\n$LOCALAPPDATA\${PRODUCTNAME}"
      ${EndIf}
    ${Else}
      FileClose $1
      Delete "$INSTDIR\write-test.tmp"
      ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
        SetFileAttributes "$INSTDIR\${MAINBINARYNAME}.exe" NORMAL ; a read-only file is no obstacle
        ClearErrors
        FileOpen $1 "$INSTDIR\${MAINBINARYNAME}.exe" a
        ${If} ${Errors}
          !insertmacro RestartManager_StartSession $RestartManagerSession
          !insertmacro RestartManager_RegisterFile $RestartManagerSession "$INSTDIR\${MAINBINARYNAME}.exe"
          System::Call 'RSTRTMGR::RmGetList(p $RestartManagerSession, *i .r1, *i .r1, p 0, *i .r3) i .r0'
          !insertmacro RestartManager_EndSession $RestartManagerSession
          IntOp $3 $3 & ${RmRebootReasonPermissionDenied}
          ${If} $0 = ${ERROR_MORE_DATA}
          ${AndIf} $3 = 0
            Return ; a running program that can be closed: Tauri's CheckIfAppIsRunning does it
          ${EndIf}
          IntOp $2 $2 + 1
          ${If} $2 < 6 ; a program that is just closing or a short virus scan
            Sleep 500
            Goto check
          ${EndIf}
          StrCpy $0 "Не удаётся заменить файл программы:$\n$INSTDIR\${MAINBINARYNAME}.exe$\n$\nСкорее всего, ${PRODUCTNAME} (раньше ${OLDNAME}) ещё работает. Щёлкните правой кнопкой по значку программы возле часов, выберите «Выход» и нажмите «Повтор».$\n$\nЕсли программа закрыта, файл может держать антивирус: подождите минуту и нажмите «Повтор». Не помогло: перезагрузите компьютер и запустите установщик ещё раз."
        ${Else}
          FileClose $1
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ${IfThen} $0 == "" ${|} Return ${|}
    ${If} ${Silent}
      !insertmacro WriteErrorToConsole "$0$\n"
    ${Else}
      StrCpy $1 -1 ; wait for the user
      ${IfThen} $PassiveMode = 1 ${|} StrCpy $1 120000 ${|} ; an update nobody watches gives up after 2 minutes
      ; 0x10035 = MB_RETRYCANCEL | MB_ICONEXCLAMATION | MB_SETFOREGROUND, result 4 = IDRETRY
      System::Call 'user32::MessageBoxTimeoutW(p $HWNDPARENT, w r0, w "${PRODUCTNAME}", i 0x10035, i 0, i r1) i .r0'
      ${IfThen} $0 = 4 ${|} Goto retry ${|}
    ${EndIf}
    ${If} $PassiveMode = 1
    ${OrIf} ${Silent}
      SetErrorLevel 2 ; the installed version stays as it was
      Quit
    ${EndIf}
    Abort
  FunctionEnd
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckTarget
  !insertmacro MUI_PAGE_INIT
  !insertmacro MUI_PAGEDECLARATION_DIRECTORY
!macroend

; Install into the folder of the old copy: pinned shortcuts and firewall rules keep pointing at the program.
!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $OldDir HKCU "${OLDUNINSTKEY}" "UninstallString"
  StrCpy $OldDir $OldDir -1 1 ; strip the quotes
  ${GetParent} $OldDir $OldDir
  ReadRegStr $0 HKCU "${UNINSTKEY}" "UninstallString"
  ${If} $OldDir != ""
  ${AndIf} "$0$CmdLineInstallDir" == "" ; an installed Vtubster and /D= keep their own folder
    SetOutPath $TEMP
    RMDir $INSTDIR ; the default folder Tauri has just created, goes only if empty
    StrCpy $INSTDIR $OldDir
    SetOutPath $INSTDIR
  ${EndIf}
  Call CheckTarget
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Call CheckTarget ; the closed program or a virus scanner may hold the file a little longer
!macroend

!macro RenameOldShortcut dir
  !insertmacro IsShortcutTarget "${dir}\${OLDNAME}.lnk" "$OldDir\${MAINBINARYNAME}.exe"
  Pop $0
  ${If} $0 = 1
    Rename "${dir}\${OLDNAME}.lnk" "${dir}\${PRODUCTNAME}.lnk"
    Delete "${dir}\${OLDNAME}.lnk" ; still there only if the new one already existed
    !insertmacro SetShortcutTarget "${dir}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $OldDir != ""
    !insertmacro RenameOldShortcut "$SMPROGRAMS"
    !insertmacro RenameOldShortcut "$DESKTOP"
    ${If} $OldDir != $INSTDIR
      !insertmacro CheckIfAppIsRunning "$OldDir\${MAINBINARYNAME}.exe" "${OLDNAME}"
      Delete "$OldDir\${MAINBINARYNAME}.exe"
      Delete "$OldDir\uninstall.exe"
      RMDir "$OldDir"
    ${EndIf}
    DeleteRegKey HKCU "${OLDUNINSTKEY}"
    DeleteRegKey HKCU "${MANUKEY}\${OLDNAME}"
  ${EndIf}
!macroend
