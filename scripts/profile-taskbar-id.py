"""Assign a distinct Windows taskbar identity to one portable Claude profile.

Optional local helper: requires pywin32 and psutil. It changes only window
properties, never Claude files or profile data.
"""

import os
import re
import sys
import time

import psutil
import pythoncom
import win32gui
import win32process
from win32com.propsys import propsys, pscon


def main(profile):
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9]{0,31}", profile):
        return 2
    app_id = f"Claude.Profile.{profile}"
    portable_root = os.path.normcase(
        os.path.join(os.environ["LOCALAPPDATA"], "ClaudePortable" + profile)
    )

    def update_window(hwnd, updated):
        if not win32gui.IsWindowVisible(hwnd):
            return
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        try:
            executable = os.path.normcase(psutil.Process(pid).exe())
        except (OSError, psutil.Error):
            return
        if not executable.startswith(portable_root + os.sep) or not executable.endswith("claude.exe"):
            return
        store = propsys.SHGetPropertyStoreForWindow(hwnd, propsys.IID_IPropertyStore)
        store.SetValue(
            pscon.PKEY_AppUserModel_ID,
            propsys.PROPVARIANTType(app_id, pythoncom.VT_ILLEGAL),
        )
        updated.add(hwnd)

    # Electron can create its window several seconds after the launcher returns.
    for _ in range(30):
        updated = set()
        win32gui.EnumWindows(update_window, updated)
        if updated:
            return 0
        time.sleep(1)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]) if len(sys.argv) == 2 else 2)
