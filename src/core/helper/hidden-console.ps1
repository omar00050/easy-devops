# Easy DevOps hidden-console step runner (1.4.16; PM2 mode 1.4.18).
# Reads one JSON step description from stdin (file, args, cwd, env), then starts
# it with CreateProcessW using CREATE_NEW_CONSOLE + STARTF_USESHOWWINDOW SW_HIDE
# and stdin from NUL, so the step and all its children inherit a real hidden
# console. stdout/stderr are inherited from this process (the helper's pipes).
# The environment block travels on stdin, never in argv, and is never logged.
#
# PM2 mode (`breakaway: true`, 1.4.18): the pm2 CLI may start the PM2 daemon,
# which lives on. It must not hold the helper's pipes (the helper would wait for
# end-of-output forever), so the CLI gets two temporary files as stdout/stderr
# and inherits ONLY those and NUL (PROC_THREAD_ATTRIBUTE_HANDLE_LIST). After the
# CLI exits, the files are copied to this process's stdout/stderr; they are
# deleted when the last handle closes. CREATE_BREAKAWAY_FROM_JOB is requested so
# the daemon does not belong to the helper task's job; if Windows refuses
# (error 5), it runs without it and prints EZ_BREAKAWAY=denied on stderr.
$ErrorActionPreference = 'Stop'
try {
  $raw = [Console]::In.ReadToEnd()
  $cfg = $raw | ConvertFrom-Json
  $file = [string]$cfg.file
  $argList = @()
  if ($cfg.args) { $argList = @($cfg.args | ForEach-Object { [string]$_ }) }
  $cwd = [string]$cfg.cwd
  $breakaway = $false
  if ($cfg.breakaway) { $breakaway = [bool]$cfg.breakaway }
  $envVars = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
  if ($cfg.env) {
    foreach ($p in $cfg.env.PSObject.Properties) {
      $envVars[[string]$p.Name] = [string]$p.Value
    }
  }
  if (-not ('EzHiddenConsole.Runner2' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace EzHiddenConsole {
  public static class Runner2 {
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
    struct STARTUPINFOEX {
      public STARTUPINFO StartupInfo;
      public IntPtr lpAttributeList;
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
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CreateProcessW")]
    static extern bool CreateProcessExW(string lpApplicationName, StringBuilder lpCommandLine,
      IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles,
      uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
      ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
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
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount,
      int dwFlags, ref IntPtr lpSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute,
      IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    const uint CREATE_NEW_CONSOLE = 0x00000010;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);
    static readonly IntPtr INVALID_HANDLE = new IntPtr(-1);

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

    static StringBuilder CommandLine(string file, string[] args) {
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
      return cmd;
    }

    static byte[] EnvironmentBlock(Dictionary<string, string> env) {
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
      return Encoding.Unicode.GetBytes(block.ToString());
    }

    static IntPtr OpenNul() {
      SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
      sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
      sa.bInheritHandle = true;
      IntPtr nul = CreateFileW("NUL", 0x80000000, 3, ref sa, 3, 0x80, IntPtr.Zero);
      if (nul == INVALID_HANDLE) throw new Win32Exception(Marshal.GetLastWin32Error(), "cannot open NUL for the step stdin");
      return nul;
    }

    // An inheritable temp file, deleted when its last handle closes.
    static IntPtr OpenCapture() {
      SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
      sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
      sa.bInheritHandle = true;
      string path = Path.Combine(Path.GetTempPath(), "ez-pm2-" + Guid.NewGuid().ToString("N") + ".out");
      // GENERIC_READ|GENERIC_WRITE, share read|write|delete, CREATE_NEW,
      // FILE_ATTRIBUTE_TEMPORARY|FILE_FLAG_DELETE_ON_CLOSE
      IntPtr h = CreateFileW(path, 0xC0000000, 7, ref sa, 1, 0x00000100 | 0x04000000, IntPtr.Zero);
      if (h == INVALID_HANDLE) throw new Win32Exception(Marshal.GetLastWin32Error(), "cannot create the PM2 output file");
      return h;
    }

    // Raw bytes, never re-encoded: the CLI wrote UTF-8 and the helper reads UTF-8.
    static void CopyCapture(IntPtr h, Stream target) {
      using (var fs = new FileStream(new SafeFileHandle(h, false), FileAccess.Read)) {
        fs.Seek(0, SeekOrigin.Begin);
        byte[] buffer = new byte[65536];
        int n;
        while ((n = fs.Read(buffer, 0, buffer.Length)) > 0) target.Write(buffer, 0, n);
      }
      target.Flush();
    }

    static int WaitExit(PROCESS_INFORMATION pi) {
      try {
        WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
        uint code;
        if (!GetExitCodeProcess(pi.hProcess, out code)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return unchecked((int)code);
      } finally {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
      }
    }

    // The 1.4.16 step path, unchanged.
    public static int Run(string file, string[] args, string cwd, Dictionary<string, string> env) {
      if (String.IsNullOrEmpty(file)) throw new ArgumentException("file is required");
      StringBuilder cmd = CommandLine(file, args);
      byte[] bytes = EnvironmentBlock(env);
      IntPtr envPtr = Marshal.AllocHGlobal(bytes.Length);
      try {
        Marshal.Copy(bytes, 0, envPtr, bytes.Length);
        IntPtr outHandle = GetStdHandle(-11);
        IntPtr errHandle = GetStdHandle(-12);
        IntPtr nul = OpenNul();
        try {
          STARTUPINFO si = new STARTUPINFO();
          si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
          si.dwFlags = 0x1 | 0x100; // STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES
          si.wShowWindow = 0;       // SW_HIDE
          si.hStdInput = nul;
          si.hStdOutput = outHandle;
          si.hStdError = errHandle;
          PROCESS_INFORMATION pi;
          uint flags = CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT;
          if (!CreateProcessW(file, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, cwd, ref si, out pi)) {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess failed for " + file);
          }
          return WaitExit(pi);
        } finally {
          CloseHandle(nul);
        }
      } finally {
        Marshal.FreeHGlobal(envPtr);
      }
    }

    // PM2 mode: isolated handles, output through temp files, breakaway when allowed.
    public static int RunIsolated(string file, string[] args, string cwd, Dictionary<string, string> env) {
      if (String.IsNullOrEmpty(file)) throw new ArgumentException("file is required");
      StringBuilder cmd = CommandLine(file, args);
      byte[] bytes = EnvironmentBlock(env);
      IntPtr envPtr = Marshal.AllocHGlobal(bytes.Length);
      IntPtr nul = IntPtr.Zero, outFile = IntPtr.Zero, errFile = IntPtr.Zero;
      IntPtr attrList = IntPtr.Zero, handleArray = IntPtr.Zero;
      bool attrInit = false;
      try {
        Marshal.Copy(bytes, 0, envPtr, bytes.Length);
        nul = OpenNul();
        outFile = OpenCapture();
        errFile = OpenCapture();

        handleArray = Marshal.AllocHGlobal(IntPtr.Size * 3);
        Marshal.WriteIntPtr(handleArray, 0, nul);
        Marshal.WriteIntPtr(handleArray, IntPtr.Size, outFile);
        Marshal.WriteIntPtr(handleArray, IntPtr.Size * 2, errFile);

        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        attrList = Marshal.AllocHGlobal(size);
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed");
        attrInit = true;
        if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleArray,
            new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute failed");
        }

        STARTUPINFOEX si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        si.StartupInfo.dwFlags = 0x1 | 0x100; // STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES
        si.StartupInfo.wShowWindow = 0;       // SW_HIDE
        si.StartupInfo.hStdInput = nul;
        si.StartupInfo.hStdOutput = outFile;
        si.StartupInfo.hStdError = errFile;
        si.lpAttributeList = attrList;

        PROCESS_INFORMATION pi;
        uint flags = CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_BREAKAWAY_FROM_JOB;
        bool denied = false;
        if (!CreateProcessExW(file, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, cwd, ref si, out pi)) {
          int firstError = Marshal.GetLastWin32Error();
          if (firstError != 5) throw new Win32Exception(firstError, "CreateProcess failed for " + file);
          // The job does not allow breakaway: run without it.
          denied = true;
          flags &= ~CREATE_BREAKAWAY_FROM_JOB;
          if (!CreateProcessExW(file, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, cwd, ref si, out pi)) {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess failed for " + file);
          }
        }
        int code = WaitExit(pi);
        using (Stream stdout = Console.OpenStandardOutput())
        using (Stream stderr = Console.OpenStandardError()) {
          if (denied) {
            byte[] marker = Encoding.ASCII.GetBytes("EZ_BREAKAWAY=denied\n");
            stderr.Write(marker, 0, marker.Length);
          }
          CopyCapture(outFile, stdout);
          CopyCapture(errFile, stderr);
        }
        return code;
      } finally {
        if (attrInit) DeleteProcThreadAttributeList(attrList);
        if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
        if (handleArray != IntPtr.Zero) Marshal.FreeHGlobal(handleArray);
        if (errFile != IntPtr.Zero && errFile != INVALID_HANDLE) CloseHandle(errFile);
        if (outFile != IntPtr.Zero && outFile != INVALID_HANDLE) CloseHandle(outFile);
        if (nul != IntPtr.Zero && nul != INVALID_HANDLE) CloseHandle(nul);
        Marshal.FreeHGlobal(envPtr);
      }
    }
  }
}
'@
  }
  if ($breakaway) {
    $code = [EzHiddenConsole.Runner2]::RunIsolated($file, [string[]]$argList, $cwd, $envVars)
  } else {
    $code = [EzHiddenConsole.Runner2]::Run($file, [string[]]$argList, $cwd, $envVars)
  }
  exit $code
} catch {
  [Console]::Error.WriteLine('ez hidden-console: ' + $_.Exception.Message)
  exit 1
}
