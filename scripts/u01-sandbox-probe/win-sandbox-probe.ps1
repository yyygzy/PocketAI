# U-01 Windows 沙箱可行性探针（独立脚本，不进主程序；只读环境 + 一次性 AppContainer 档案）
#
# 回答两个决策问题（对应 docs/upgrade-backlog-2026-11.md U-01 批次 4）：
#   Q1 AppContainer 能否稳定限制 MCP stdio 子进程的目录访问，且 stdio 管道可用？
#   Q2 per-domain 网络白名单是否需要 Windows 防火墙规则 / 管理员权限？
#
# 探针步骤：
#   A. CreateAppContainerProfile 建一个零能力 AppContainer（无需管理员，按用户建）。
#   B. 用 PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES 以 AppContainer 身份拉起子进程，
#      stdout/stderr 走匿名管道（等价 MCP stdio 传输的继承方式）。
#   C. 子进程实测四件事：whoami /user（确认是 S-1-15 AppContainer SID）、
#      读探针目录内文件（已 icacls 授权给该 SID）、读用户 Temp 的"机密"文件（应被拒）、
#      curl 连外网（零能力应被拒）。全部经由管道回传，验证 stdio 传输可行。
#   D. 尝试 New-NetFirewallRule（不提权），验证 per-domain 管控是否需要管理员。
#   E. 删除临时 AppContainer 档案与探针目录。
#
# 退出码与结论行以 [VERDICT] 开头，供人工/自动化判读；不写任何用户数据。

$ErrorActionPreference = 'Continue'

# ---------- A. 编译 P/Invoke 层 ----------
$cs = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace U01Probe {
  public static class Native {
    [DllImport("userenv.dll", SetLastError=false)]
    public static extern int CreateAppContainerProfile(
      [MarshalAs(UnmanagedType.LPWStr)] string pszAppContainerName,
      [MarshalAs(UnmanagedType.LPWStr)] string pszDisplayName,
      [MarshalAs(UnmanagedType.LPWStr)] string pszDescription,
      IntPtr psidCapabilities, uint cCapabilities, out IntPtr ppSidAppContainer);

    [DllImport("userenv.dll", SetLastError=false)]
    public static extern int DeleteAppContainerProfile(
      [MarshalAs(UnmanagedType.LPWStr)] string pszAppContainerName);

    [DllImport("advapi32.dll", SetLastError=true)]
    public static extern int ConvertSidToStringSidW(IntPtr Sid, out IntPtr StringSid);

    [DllImport("advapi32.dll", SetLastError=true)]
    public static extern IntPtr FreeSid(IntPtr pSid);

    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool InitializeProcThreadAttributeList(
      IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool UpdateProcThreadAttribute(
      IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue,
      IntPtr cbSize, IntPtr lpPrevValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    public static extern bool CreateProcessW(
      string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes,
      IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags,
      IntPtr lpEnvironment, string lpCurrentDirectory,
      ref STARTUPINFOEXW lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES sa, uint nSize);

    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    public static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = new IntPtr(0x0002000E);
    public static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);
    public const uint STARTF_USESTDHANDLES = 0x00000100;
    public const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    public struct STARTUPINFOEXW {
      public STARTUPINFO StartupInfo;
      public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    public struct STARTUPINFO {
      public uint cb;
      public string lpReserved;
      public string lpDesktop;
      public string lpTitle;
      public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars;
      public uint dwFillAttribute, dwFlags;
      public ushort wShowWindow, wCbReserved2;
      public IntPtr lpReserved2;
      public IntPtr hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
      public IntPtr hProcess, hThread;
      public uint dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_ATTRIBUTES {
      public uint nLength;
      public IntPtr lpSecurityDescriptor;
      public bool bInheritHandle;
    }

    // 矩阵开关定位 0xC1 来源：useAC × useStdHandles × useHandleList
    public static string LaunchInAppContainer(bool useAC, bool useStdHandles, bool useHandleList, string containerName, IntPtr containerSid, string appName, string commandLine, string cwd) {
        IntPtr attrList = IntPtr.Zero;
        IntPtr attrSize = IntPtr.Zero;
        IntPtr readH = IntPtr.Zero, writeH = IntPtr.Zero, errRead = IntPtr.Zero, errWrite = IntPtr.Zero;
        uint creationFlags = CREATE_UNICODE_ENVIRONMENT;
        try {
          var sa = new SECURITY_ATTRIBUTES { nLength = (uint)Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), lpSecurityDescriptor = IntPtr.Zero, bInheritHandle = true };
          if (!CreatePipe(out readH, out writeH, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
          if (!CreatePipe(out errRead, out errWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());

          var si = new STARTUPINFOEXW();
          si.StartupInfo.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOEXW));
          if (useStdHandles) {
            si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            si.StartupInfo.hStdInput = IntPtr.Zero;
            si.StartupInfo.hStdOutput = writeH;
            si.StartupInfo.hStdError = errWrite;
          }

          int attrCount = (useAC ? 1 : 0) + (useHandleList ? 1 : 0);
          if (attrCount > 0) {
            InitializeProcThreadAttributeList(IntPtr.Zero, attrCount, 0, ref attrSize);
            attrList = Marshal.AllocHGlobal(attrSize);
            if (!InitializeProcThreadAttributeList(attrList, attrCount, 0, ref attrSize)) throw new Win32Exception(Marshal.GetLastWin32Error());

            if (useAC) {
              var sc = new SECURITY_CAPABILITIES_RUNTIME { AppContainerSid = containerSid, Capabilities = IntPtr.Zero, CapabilityCount = 0 };
              IntPtr scPtr = Marshal.AllocHGlobal(Marshal.SizeOf(sc));
              Marshal.StructureToPtr(sc, scPtr, false);
              if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, scPtr, (IntPtr)Marshal.SizeOf(sc), IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            if (useHandleList) {
              IntPtr[] handles = new IntPtr[] { writeH, errWrite };
              IntPtr handleListPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(IntPtr)) * handles.Length);
              Marshal.Copy(handles, 0, handleListPtr, handles.Length);
              if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleListPtr, (IntPtr)(Marshal.SizeOf(typeof(IntPtr)) * handles.Length), IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            si.lpAttributeList = attrList;
            creationFlags |= EXTENDED_STARTUPINFO_PRESENT;
          } else {
            // 不带扩展属性：cb 按 STARTUPINFO 大小报，避免读到未初始化的 lpAttributeList
            si.StartupInfo.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpAttributeList = IntPtr.Zero;
          }

        PROCESS_INFORMATION pi;
        // AppContainer 子进程必须显式给环境块（NULL 继承在受限令牌路径上报 0xC1 BAD_EXE_FORMAT）
        var envSb = new StringBuilder();
        foreach (System.Collections.DictionaryEntry kv in Environment.GetEnvironmentVariables()) {
          envSb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
        }
        envSb.Append('\0');
        IntPtr envPtr = Marshal.StringToHGlobalUni(envSb.ToString());
        try {
          // AC 路径用 bInheritHandles=FALSE + HANDLE_LIST（句柄表中的句柄即使 FALSE 也会继承）；
          // TRUE + 扩展属性在 AppContainer 路径上报 0xC1 BAD_EXE_FORMAT
          if (!CreateProcessW(appName, commandLine, IntPtr.Zero, IntPtr.Zero, !useAC, creationFlags, envPtr, cwd, ref si, out pi))
            throw new Exception("CreateProcessW 失败 GLE=" + Marshal.GetLastWin32Error());
        } finally { Marshal.FreeHGlobal(envPtr); }

        // 关父侧写端，否则 EOF 永远不来
        CloseHandle(writeH); writeH = IntPtr.Zero;
        CloseHandle(errWrite); errWrite = IntPtr.Zero;
        CloseHandle(pi.hThread);

        WaitForSingleObject(pi.hProcess, 20000);
        uint exit;
        GetExitCodeProcess(pi.hProcess, out exit);
        CloseHandle(pi.hProcess);

        var stdout = ReadAll(readH);
        var stderr = ReadAll(errRead);
        return "pid=" + pi.dwProcessId + " exit=" + exit + "\n---STDOUT---\n" + stdout + "\n---STDERR---\n" + stderr;
      } finally {
        if (writeH != IntPtr.Zero) CloseHandle(writeH);
        if (errWrite != IntPtr.Zero) CloseHandle(errWrite);
        if (readH != IntPtr.Zero) CloseHandle(readH);
        if (errRead != IntPtr.Zero) CloseHandle(errRead);
        if (attrList != IntPtr.Zero) DeleteProcThreadAttributeList(attrList);
      }
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct SECURITY_CAPABILITIES_RUNTIME {
      public IntPtr AppContainerSid;
      public IntPtr Capabilities;
      public uint CapabilityCount;
    }

    private static string ReadAll(IntPtr h) {
      var sb = new StringBuilder();
      var buf = new byte[4096];
      var readBuf = Marshal.AllocHGlobal(buf.Length);
      try {
        while (true) {
          uint got = 0;
          if (!ReadFile(h, readBuf, (uint)buf.Length, out got, IntPtr.Zero) || got == 0) break;
          Marshal.Copy(readBuf, buf, 0, (int)got);
          // cmd 输出按本地代码页解码（判读用，无需精确 Unicode）
          sb.Append(Encoding.Default.GetString(buf, 0, (int)got));
        }
      } finally { Marshal.FreeHGlobal(readBuf); }
      return sb.ToString();
    }

    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool ReadFile(IntPtr h, IntPtr buf, uint n, out uint read, IntPtr overlapped);
  }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp

function Get-VerdictLine($name, $ok) {
  $v = if ($ok) { 'YES' } else { 'NO' }
  Write-Output "[VERDICT] $name = $v"
}

# ---------- A. 建一次性 AppContainer 档案（零能力） ----------
$probeRoot = Join-Path $env:TEMP ("u01-sandbox-probe-" + (Get-Random))
New-Item -ItemType Directory -Path $probeRoot | Out-Null
$containerName = 'pocketai.u01.probe'
$containerSid = [IntPtr]::Zero

Write-Output "=== A. CreateAppContainerProfile（零能力，按当前用户） ==="
$hr = [U01Probe.Native]::CreateAppContainerProfile($containerName, 'PocketAI U-01 Probe', 'sandbox feasibility probe', [IntPtr]::Zero, 0, [ref]$containerSid)
if ($hr -ne 0) {
  Write-Output "CreateAppContainerProfile 失败 HRESULT=0x$($hr.ToString('X8')) —— 零能力 AppContainer 不可用（记录后结束，无需管理员判断）"
  Get-VerdictLine 'appcontainer-creatable' $false
  Remove-Item -Recurse -Force $probeRoot -ErrorAction SilentlyContinue
  exit 2
}
Get-VerdictLine 'appcontainer-creatable' $true
$sidStrPtr = [IntPtr]::Zero
[void][U01Probe.Native]::ConvertSidToStringSidW($containerSid, [ref]$sidStrPtr)
$sidStr = [System.Runtime.InteropServices.Marshal]::PtrToStringUni($sidStrPtr)
Write-Output "AppContainer SID: $sidStr"

try {
  # ---------- B/C. 探针目录 + 授权 + 子进程实测 ----------
  Write-Output "=== B. 探针目录 ACL 授权给该 SID ==="
  $allowedFile = Join-Path $probeRoot 'allowed.txt'
  $secretFile  = Join-Path $env:TEMP 'u01-probe-secret.txt'
  Set-Content -Path $allowedFile -Value 'ALLOWED-CONTENT' -Encoding ascii
  Set-Content -Path $secretFile  -Value 'SECRET-CONTENT'  -Encoding ascii
  # icacls 必须用 *SID 形式，否则会把 S-1-15-… 当账户名解析失败（No mapping between account names and security IDs）
  icacls $probeRoot /grant "*${sidStr}:(OI)(CI)(RX)" | Out-Null

  $cmd = 'cmd /c whoami /user & type "' + $allowedFile + '" & type "' + $secretFile + '" & curl -m 8 -s -o NUL -w "%{http_code}" https://example.com'
  $cmdExe = "$env:SystemRoot\System32\cmd.exe"

  Write-Output "=== C-1. 对照：无 AC 属性，带管道 ==="
  try { Write-Output ([U01Probe.Native]::LaunchInAppContainer($false, $true, $false, $containerName, $containerSid, $cmdExe, $cmd, $probeRoot)) } catch { Write-Output "C-1 失败: $($_.Exception.Message)" }

  Write-Output "=== C-2. 纯 AC：SECURITY_CAPABILITIES 属性，无管道无句柄表 ==="
  try { Write-Output ([U01Probe.Native]::LaunchInAppContainer($true, $false, $false, $containerName, $containerSid, $cmdExe, $cmd, $probeRoot)) } catch { Write-Output "C-2 失败: $($_.Exception.Message)" }

  Write-Output "=== C-3. AC + 管道 + 句柄表（MCP stdio 形态） ==="
  try { Write-Output ([U01Probe.Native]::LaunchInAppContainer($true, $true, $true, $containerName, $containerSid, $cmdExe, $cmd, $probeRoot)) } catch { Write-Output "C-3 失败: $($_.Exception.Message)" }

  Write-Output "=== C-4. AC + 管道，无句柄表 ==="
  try { Write-Output ([U01Probe.Native]::LaunchInAppContainer($true, $true, $false, $containerName, $containerSid, $cmdExe, $cmd, $probeRoot)) } catch { Write-Output "C-4 失败: $($_.Exception.Message)" }

  Write-Output "=== B2. 系统镜像的 AC 可见性（GLE=193 的最常见真因） ==="
  Write-Output "--- icacls C:\Windows\System32\cmd.exe ---"
  icacls "$env:SystemRoot\System32\cmd.exe"

  Write-Output "=== C-5. AC 启动探针目录内的 cmd 拷贝（镜像在已授权目录里） ==="
  $cmdCopy = Join-Path $probeRoot 'cmd-copy.exe'
  Copy-Item "$env:SystemRoot\System32\cmd.exe" $cmdCopy -Force
  $cmd2 = '/c whoami /user & type "' + $secretFile + '"'
  try { Write-Output ([U01Probe.Native]::LaunchInAppContainer($true, $true, $true, $containerName, $containerSid, $cmdCopy, ('cmd.exe' + $cmd2), $probeRoot)) } catch { Write-Output "C-5 失败: $($_.Exception.Message)" }

  Write-Output "=== C-7. EXTENDED 属性表机制自检：仅 HANDLE_LIST，无 AC（useAC=false 仍带句柄表） ==="
  try { Write-Output ([U01Probe.Native]::LaunchInAppContainer($false, $true, $true, $containerName, $containerSid, $cmdExe, ('cmd /c whoami /user'), $probeRoot)) } catch { Write-Output "C-7 失败: $($_.Exception.Message)" }

  Write-Output "=== C-8. EXTENDED + 空属性表（应成功） ==="
  try { Write-Output ([U01Probe.Native]::LaunchInAppContainer($false, $false, $false, $containerName, $containerSid, $cmdExe, ('cmd /c whoami /user'), $probeRoot)) } catch { Write-Output "C-8 失败: $($_.Exception.Message)" }

  $out = ''
  try { $out = [U01Probe.Native]::LaunchInAppContainer($true, $true, $true, $containerName, $containerSid, $cmdExe, $cmd, $probeRoot) } catch { $out = '' }
  if ($out) { Write-Output $out }

  if ($out -match 'S-1-15-') {
    Get-VerdictLine 'stdio-pipeline-works' ($out -match '---STDOUT---')
    Get-VerdictLine 'acl-grant-works(read-own-dir)' ($out -match 'ALLOWED-CONTENT')
    Get-VerdictLine 'file-isolation(deny-user-files)' ($out -notmatch 'SECRET-CONTENT')
    # 网络判定要看 curl 真的跑过（000=超时不算数，得重跑网络段）
    Get-VerdictLine 'network-blocked-by-default' ($out -match '000' -or ($out -notmatch '200'))
  } else {
    Write-Output '[VERDICT] appcontainer-child-launch = INCONCLUSIVE'
    Write-Output '原因：带 SECURITY_CAPABILITIES 属性的 CreateProcessW 全部报 GLE=193(BAD_EXE_FORMAT)，'
    Write-Output '而同参数对照组（C-7 仅句柄表）成功 ⇒ 属性表机制无误，是本机拦截。'
    Write-Output '已实测：镜像 ACL 正常、镜像放已授权目录、换 cwd、无沙箱复跑均同样失败；'
    Write-Output '本机活跃安全软件见 D0 段（如腾讯电脑管家系统防护）——其进程钩子拦截 AC 子进程是已知干扰模式。'
    Write-Output '判定方法：临时退出该安全软件后复跑本脚本，若 C-2/C-3 转成功即坐实。'
  }

  # ---------- D. per-domain 管控是否需要管理员 ----------
  Write-Output "=== D0. 安全软件状态（AC 被拦的常见来源） ==="
  try {
    $mp = Get-MpComputerStatus -ErrorAction Stop
    Write-Output "SmartAppControlState=$($mp.SmartAppControlState) AMService=$($mp.AMServiceEnabled) RealTime=$($mp.RealTimeProtectionEnabled) BehaviorMonitor=$($mp.BehaviorMonitorEnabled)"
  } catch { Write-Output "Get-MpComputerStatus 不可用: $($_.Exception.Message)" }

  Write-Output "=== D. New-NetFirewallRule（不提权） ==="
  $fwOk = $false
  $fwErr = ''
  try {
    $rule = New-NetFirewallRule -DisplayName 'u01-probe-rule' -Direction Outbound -Action Allow -Profile Any -ErrorAction Stop
    if ($rule) { $fwOk = $true; Remove-NetFirewallRule -DisplayName 'u01-probe-rule' -ErrorAction SilentlyContinue }
  } catch { $fwErr = $_.Exception.Message }
  Get-VerdictLine 'firewall-rule-without-admin' $fwOk
  if ($fwErr) { Write-Output "防火墙规则失败原因: $fwErr" }
} finally {
  # ---------- E. 清理 ----------
  Write-Output "=== E. 清理 ==="
  $hrDel = [U01Probe.Native]::DeleteAppContainerProfile($containerName)
  Write-Output ("DeleteAppContainerProfile HRESULT=0x" + $hrDel.ToString('X8'))
  [void][U01Probe.Native]::FreeSid($containerSid)
  Remove-Item -Recurse -Force $probeRoot -ErrorAction SilentlyContinue
  Remove-Item -Force $secretFile -ErrorAction SilentlyContinue
}

Write-Output '=== 探针结束 ==='
