# Asks the Claude Desktop that uses a profile folder to quit, the way Windows does when it shuts down.
# Claude ends by itself, but does not save what it was about to write: call this when it has been quiet for a while.
# Nothing is forced; exit code 2 means it is still running.
param(
  [Parameter(Mandatory)][string]$Profile,
  [int]$TimeoutSeconds = 40
)
$ErrorActionPreference = 'Stop'
$lock = Join-Path $Profile 'lockfile' # held open by the main process of exactly this profile
if (-not (Test-Path -LiteralPath $lock)) { exit 0 }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class DesktopWindow {
  [StructLayout(LayoutKind.Sequential)] struct UniqueProcess { public int Id; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct ProcessInfo {
    public UniqueProcess Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string AppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string ServiceName;
    public int Type; public uint Status; public uint SessionId; [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint session, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint session, uint files, string[] names, uint apps, IntPtr ids, uint services, string[] serviceNames);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] ProcessInfo[] list, ref uint reasons);
  delegate bool WindowCallback(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);

  // The processes that hold a file open, from the Windows Restart Manager.
  public static int[] Users(string file) {
    uint session; int error = RmStartSession(out session, 0, new StringBuilder(33));
    if (error != 0) throw new System.ComponentModel.Win32Exception(error);
    try {
      error = RmRegisterResources(session, 1, new[] { file }, 0, IntPtr.Zero, 0, null);
      if (error != 0) throw new System.ComponentModel.Win32Exception(error);
      uint needed, count = 8, reasons = 0; var list = new ProcessInfo[8];
      error = RmGetList(session, out needed, ref count, list, ref reasons);
      if (error != 0) throw new System.ComponentModel.Win32Exception(error);
      var ids = new int[count];
      for (int i = 0; i < count; i++) ids[i] = list[i].Process.Id;
      return ids;
    } finally { RmEndSession(session); }
  }

  const uint QueryEndSession = 0x11, EndSession = 0x16, AbortIfHung = 2;
  static readonly IntPtr CloseApp = new IntPtr(1);
  // Hidden windows too: a Claude that was closed to the tray only has those.
  public static int AskToQuit(int process) {
    var windows = new List<IntPtr>();
    EnumWindows((window, data) => {
      int owner; GetWindowThreadProcessId(window, out owner);
      var name = new StringBuilder(64); GetClassName(window, name, 64);
      if (owner == process && name.ToString().StartsWith("Chrome_WidgetWin")) windows.Add(window);
      return true;
    }, IntPtr.Zero);
    IntPtr answer;
    foreach (var window in windows) SendMessageTimeout(window, QueryEndSession, IntPtr.Zero, CloseApp, AbortIfHung, 5000, out answer);
    foreach (var window in windows) SendMessageTimeout(window, EndSession, new IntPtr(1), CloseApp, AbortIfHung, 5000, out answer);
    return windows.Count;
  }
}
'@

$owners = [DesktopWindow]::Users($lock)
if (-not $owners.Count) { exit 0 }
foreach ($id in $owners) {
  $count = [DesktopWindow]::AskToQuit($id)
  Write-Output "Asked Claude Desktop (process $id, $count windows) to quit."
}
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while (Test-Path -LiteralPath $lock) {
  if ((Get-Date) -gt $deadline) { [Console]::Error.WriteLine('Claude Desktop is still running.'); exit 2 }
  Start-Sleep -Milliseconds 250
}
