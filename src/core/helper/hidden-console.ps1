# Easy DevOps hidden-console step runner (1.4.16).
# Reads one JSON step description from stdin (file, args, cwd, env), then starts
# it with CreateProcessW using CREATE_NEW_CONSOLE + STARTF_USESHOWWINDOW SW_HIDE
# and stdin from NUL, so the step and all its children inherit a real hidden
# console. stdout/stderr are inherited from this process (the helper's pipes).
# The environment block travels on stdin, never in argv, and is never logged.
$ErrorActionPreference = 'Stop'
try {
  $raw = [Console]::In.ReadToEnd()
  $cfg = $raw | ConvertFrom-Json
  $file = [string]$cfg.file
  $argList = @()
  if ($cfg.args) { $argList = @($cfg.args | ForEach-Object { [string]$_ }) }
  $cwd = [string]$cfg.cwd
  $envVars = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
  if ($cfg.env) {
    foreach ($p in $cfg.env.PSObject.Properties) {
      $envVars[[string]$p.Name] = [string]$p.Value
    }
  }
  if (-not ('EzHiddenConsole.Runner' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace EzHiddenConsole {
  public static class Runner {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
      public int cb;
      public IntPtr lpReserved;
      public IntPtr lpDesktop;
      public IntPtr lpTitle;
      public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
      public short wShowWindow;
      public short cbReserved2;
      public IntPtr lpReserved2;
      public IntPtr hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
      public IntPtr hProcess;
      public IntPtr hThread;
      public int dwProcessId;
      public int dwThreadId;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES {
      public int nLength;
      public IntPtr lpSecurityDescriptor;
      [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine,
      IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles,
      uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
      ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode,
      ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition,
      uint dwFlagsAndAttributes, IntPtr hTemplateFile);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int nStdHandle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    static string Quote(string arg) {
      if (arg.Length == 0) return "\"\"";
      bool need = false;
      for (int i = 0; i < arg.Length; i++) {
        char c = arg[i];
        if (c == ' ' || c == '\t' || c == '"') { need = true; break; }
      }
      if (!need) return arg;
      StringBuilder sb = new StringBuilder();
      sb.Append('"');
      int backslashes = 0;
      for (int i = 0; i < arg.Length; i++) {
        char c = arg[i];
        if (c == '\\') { backslashes++; continue; }
        if (c == '"') {
          sb.Append('\\', backslashes * 2 + 1);
          sb.Append('"');
          backslashes = 0;
          continue;
        }
        if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
        sb.Append(c);
      }
      sb.Append('\\', backslashes * 2);
      sb.Append('"');
      return sb.ToString();
    }

    public static int Run(string file, string[] args, string cwd, Dictionary<string, string> env) {
      if (String.IsNullOrEmpty(file)) throw new ArgumentException("file is required");
      StringBuilder cmd = new StringBuilder();
      cmd.Append(Quote(file));
      if (args != null) {
        for (int i = 0; i < args.Length; i++) {
          string a = args[i] ?? "";
          for (int j = 0; j < a.Length; j++) if (a[j] == '\0') throw new ArgumentException("argument contains NUL");
          cmd.Append(' ');
          cmd.Append(Quote(a));
        }
      }

      var names = new List<string>(env.Keys);
      names.Sort(StringComparer.OrdinalIgnoreCase);
      StringBuilder block = new StringBuilder();
      foreach (string name in names) {
        if (String.IsNullOrEmpty(name) || name.IndexOf('=') >= 0 || name.IndexOf('\0') >= 0) throw new ArgumentException("invalid environment name");
        string value = env[name] ?? "";
        if (value.IndexOf('\0') >= 0) throw new ArgumentException("invalid environment value");
        block.Append(name).Append('=').Append(value).Append('\0');
      }
      block.Append('\0');
      byte[] bytes = Encoding.Unicode.GetBytes(block.ToString());
      IntPtr envPtr = Marshal.AllocHGlobal(bytes.Length);
      try {
        Marshal.Copy(bytes, 0, envPtr, bytes.Length);
        IntPtr outHandle = GetStdHandle(-11);
        IntPtr errHandle = GetStdHandle(-12);
        SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
        sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.bInheritHandle = true;
        IntPtr nul = CreateFileW("NUL", 0x80000000, 3, ref sa, 3, 0x80, IntPtr.Zero);
        if (nul == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error(), "cannot open NUL for the step stdin");
        try {
          STARTUPINFO si = new STARTUPINFO();
          si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
          si.dwFlags = 0x1 | 0x100; // STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES
          si.wShowWindow = 0;       // SW_HIDE
          si.hStdInput = nul;
          si.hStdOutput = outHandle;
          si.hStdError = errHandle;
          PROCESS_INFORMATION pi;
          uint flags = 0x00000010 | 0x00000400; // CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT
          if (!CreateProcessW(file, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, cwd, ref si, out pi)) {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess failed for " + file);
          }
          try {
            WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
            uint code;
            if (!GetExitCodeProcess(pi.hProcess, out code)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return unchecked((int)code);
          } finally {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
          }
        } finally {
          CloseHandle(nul);
        }
      } finally {
        Marshal.FreeHGlobal(envPtr);
      }
    }
  }
}
'@
  }
  $code = [EzHiddenConsole.Runner]::Run($file, [string[]]$argList, $cwd, $envVars)
  exit $code
} catch {
  [Console]::Error.WriteLine('ez hidden-console: ' + $_.Exception.Message)
  exit 1
}
