# EASY_DEVOPS_PIPE_HOST_VERSION: 1.4.16
param(
  [Parameter(Mandatory = $true)][string]$PipeName,
  [Parameter(Mandatory = $true)][string]$KeyFile,
  [Parameter(Mandatory = $true)][string]$OperatorSid,
  [AllowEmptyString()][string]$ServiceSids = '',
  [AllowEmptyString()][string]$ServiceDaemonPids = '',
  [Parameter(Mandatory = $true)][string]$ServiceAccount,
  [Parameter(Mandatory = $true)][string]$Version
)

# Easy DevOps operator helper pipe host (Windows PowerShell 5.1).
# Creates the named pipe with an explicit DACL, checks each client identity,
# and relays newline-delimited JSON between the pipe connections and the Node
# helper over stdin/stdout. It never interprets a relayed line and never reads
# or prints the key file contents (it only checks that the file exists).
#
# 1.4.13: the accepted service identity is the LIVE account the Windows
# service really runs as (passed as SIDs in -ServiceSids by the Node helper),
# in addition to the virtual account NT SERVICE\EasyDevOps. -ServiceAccount is
# a display name for logs only; identity checks compare SIDs, never names.
#
# 1.4.15: a SYSTEM client cannot be identified by impersonation from the
# non-elevated operator pipe host (GetImpersonationUserName returns null), so
# when the identity check does not identify the client the host reads the
# client process id with GetNamedPipeClientProcessId (P/Invoke via Add-Type)
# and accepts it as the service only when that PID is one of the live daemon
# node.exe processes passed in -ServiceDaemonPids. The Node helper still
# requires the HMAC handshake before accepting any service message. If the
# identity cannot be read and the PID cannot be read (or no daemon PID list is
# available), the connection is accepted as the service on the HMAC handshake
# alone and one fallback line is logged per host start; the key is readable
# only by SYSTEM, Administrators, the service account and the operator, so a
# client that has the key already has at least the operator's rights. A valid
# third-account identity or a readable PID that does not match the live daemon
# is refused and logged. The operator role keeps its identity check.
# The per-connection reader uses ReadLineAsync on Asynchronous pipes so the
# main stdin loop can write to the pipe while a read is pending.

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$stdout = [Console]::Out
$stderr = [Console]::Error
$outputLock = New-Object System.Object
$connections = [hashtable]::Synchronized(@{})
$exitCode = 0

function Write-HostError([string]$message) {
  [System.Threading.Monitor]::Enter($outputLock)
  try {
    $stderr.WriteLine($message)
    $stderr.Flush()
  } finally {
    [System.Threading.Monitor]::Exit($outputLock)
  }
}

if (-not (Test-Path -LiteralPath $KeyFile -PathType Leaf)) {
  Write-HostError "operator-helper pipe host: the key file $KeyFile does not exist; run ezz operator install from an Administrator PowerShell."
  exit 2
}

$serviceSidList = @()
foreach ($part in @([string]$ServiceSids -split ';')) {
  $candidate = $part.Trim()
  if ($candidate -match '^S-1-\d+(-\d+)+$') {
    if (-not ($serviceSidList -contains $candidate)) { $serviceSidList += $candidate }
  }
}
# In addition to the live identity passed at start, the virtual account the
# WinSW XML names is always accepted when Windows can resolve it.
try {
  $virtualSid = (New-Object System.Security.Principal.NTAccount('NT SERVICE\EasyDevOps')).Translate([System.Security.Principal.SecurityIdentifier]).Value
  if ($virtualSid -match '^S-1-' -and -not ($serviceSidList -contains $virtualSid)) { $serviceSidList += $virtualSid }
} catch {
}
if ($serviceSidList.Count -eq 0) {
  Write-HostError "operator-helper pipe host: no service SID was supplied (-ServiceSids); run ezz operator install from an Administrator PowerShell."
  exit 2
}

$serviceDaemonPidList = @()
foreach ($part in @([string]$ServiceDaemonPids -split ';')) {
  $candidate = $part.Trim()
  if ($candidate -match '^\d+$') {
    $pidValue = [int]$candidate
    if ($pidValue -gt 0 -and -not ($serviceDaemonPidList -contains $pidValue)) { $serviceDaemonPidList += $pidValue }
  }
}

if (-not ('EasyDevOpsPipeNative' -as [type])) {
  try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class EasyDevOpsPipeNative {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetNamedPipeClientProcessId(IntPtr hNamedPipe, out uint lpdwProcessId);
  public static int GetClientProcessId(IntPtr hNamedPipe) {
    uint processId = 0;
    if (!GetNamedPipeClientProcessId(hNamedPipe, out processId)) return 0;
    return (int)processId;
  }
}
'@
  } catch {
    Write-HostError ("operator-helper pipe host: could not load the named pipe client process id helper: " + $_.Exception.Message)
    exit 2
  }
}

$pipe = $null
$pool = $null
$acceptPs = $null
$acceptRunspace = $null

try {
  $systemSid = New-Object System.Security.Principal.SecurityIdentifier([System.Security.Principal.WellKnownSidType]::LocalSystemSid, $null)
  $adminsSid = New-Object System.Security.Principal.SecurityIdentifier([System.Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid, $null)
  $operatorSidObj = New-Object System.Security.Principal.SecurityIdentifier($OperatorSid)

  $expected = @{}
  $expected[$systemSid.Value] = $true
  $expected[$adminsSid.Value] = $true
  $expected[$operatorSidObj.Value] = $true
  foreach ($sidValue in $serviceSidList) { $expected[$sidValue] = $true }

  $security = New-Object System.IO.Pipes.PipeSecurity
  $security.SetAccessRuleProtection($true, $false)
  $ruleDefs = @()
  $ruleDefs += [pscustomobject]@{ Sid = $systemSid; Rights = [System.IO.Pipes.PipeAccessRights]::FullControl }
  $ruleDefs += [pscustomobject]@{ Sid = $adminsSid; Rights = [System.IO.Pipes.PipeAccessRights]::FullControl }
  if ($operatorSidObj.Value -ne $systemSid.Value -and $operatorSidObj.Value -ne $adminsSid.Value) {
    $ruleDefs += [pscustomobject]@{ Sid = $operatorSidObj; Rights = [System.IO.Pipes.PipeAccessRights]::ReadWrite }
  }
  foreach ($sidValue in $serviceSidList) {
    if ($sidValue -eq $systemSid.Value -or $sidValue -eq $adminsSid.Value -or $sidValue -eq $operatorSidObj.Value) { continue }
    $sidObj = New-Object System.Security.Principal.SecurityIdentifier($sidValue)
    $ruleDefs += [pscustomobject]@{ Sid = $sidObj; Rights = [System.IO.Pipes.PipeAccessRights]::ReadWrite }
  }
  foreach ($entry in $ruleDefs) {
    $rule = New-Object System.IO.Pipes.PipeAccessRule($entry.Sid, $entry.Rights, [System.Security.AccessControl.AccessControlType]::Allow)
    $security.AddAccessRule($rule)
  }

  # Named pipe instances: the design's "maxNumberOfServerInstances 1" would let
  # only one client connect at a time, so the persistent service channel and
  # short operator requests could not overlap. Use one slot per connection;
  # PipeOptions.FirstPipeInstance still stops another process taking the name.
  $MaxServerInstances = 8
  $firstOptions = [System.IO.Pipes.PipeOptions]::WriteThrough -bor [System.IO.Pipes.PipeOptions]::Asynchronous -bor [System.IO.Pipes.PipeOptions]::FirstPipeInstance

  try {
    $pipe = [System.IO.Pipes.NamedPipeServerStream]::new(
      $PipeName,
      [System.IO.Pipes.PipeDirection]::InOut,
      $MaxServerInstances,
      [System.IO.Pipes.PipeTransmissionMode]::Byte,
      $firstOptions,
      65536,
      65536,
      $security)

    $acl = $pipe.GetAccessControl()
    $seen = @{}
    foreach ($ace in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      $sidValue = $ace.IdentityReference.Value
      if ($ace.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
        throw "the pipe security descriptor contains a non-Allow ACE for $sidValue"
      }
      if (-not $expected.ContainsKey($sidValue)) {
        throw "the pipe security descriptor contains an unexpected Allow ACE for $sidValue"
      }
      $seen[$sidValue] = $true
    }
    foreach ($sidValue in $expected.Keys) {
      if (-not $seen.ContainsKey($sidValue)) {
        throw "the pipe security descriptor is missing the Allow ACE for $sidValue"
      }
    }
  } catch {
    Write-HostError ("operator-helper pipe host: unsafe pipe security descriptor: " + $_.Exception.Message)
    exit 2
  }

  $readerScript = @'
param($Entry, $Connections, $OutputLock, $Stdout)
$utf8 = New-Object System.Text.UTF8Encoding($false)
$reader = New-Object System.IO.StreamReader($Entry.Pipe, $utf8, $false, 4096, $true)
try {
  while ($true) {
    $line = $reader.ReadLineAsync().GetAwaiter().GetResult()
    if ($null -eq $line) { break }
    $payload = [ordered]@{ conn = [int]$Entry.Id; line = [string]$line }
    $json = $payload | ConvertTo-Json -Compress -Depth 4
    [System.Threading.Monitor]::Enter($OutputLock)
    try { $Stdout.WriteLine($json); $Stdout.Flush() } finally { [System.Threading.Monitor]::Exit($OutputLock) }
  }
} catch {
} finally {
  try { $reader.Dispose() } catch {}
  try { $Connections.Remove([int]$Entry.Id) } catch {}
  $payload = [ordered]@{ conn = [int]$Entry.Id; event = 'closed' }
  $json = $payload | ConvertTo-Json -Compress -Depth 4
  [System.Threading.Monitor]::Enter($OutputLock)
  try { $Stdout.WriteLine($json); $Stdout.Flush() } finally { [System.Threading.Monitor]::Exit($OutputLock) }
  try { [System.Threading.Monitor]::Enter($Entry.Lock); try { $Entry.Writer.Dispose() } finally { [System.Threading.Monitor]::Exit($Entry.Lock) } } catch {}
  try { $Entry.Pipe.Dispose() } catch {}
}
'@

  $acceptScript = @'
param($InitialPipe, $PipeName, $Security, $Connections, $OutputLock, $Stdout, $Stderr, $Pool, $ReaderScript, $ServiceAccount, $ServiceSidList, $ServiceDaemonPids, $OperatorSid, $MaxServerInstances)
function Open-ListeningPipe([bool]$First) {
  $options = [System.IO.Pipes.PipeOptions]::WriteThrough -bor [System.IO.Pipes.PipeOptions]::Asynchronous
  if ($First) { $options = $options -bor [System.IO.Pipes.PipeOptions]::FirstPipeInstance }
  return [System.IO.Pipes.NamedPipeServerStream]::new($PipeName, [System.IO.Pipes.PipeDirection]::InOut, $MaxServerInstances, [System.IO.Pipes.PipeTransmissionMode]::Byte, $options, 65536, 65536, $Security)
}
function Write-Refusal([string]$message) {
  [System.Threading.Monitor]::Enter($OutputLock)
  try { $Stderr.WriteLine($message); $Stderr.Flush() } finally { [System.Threading.Monitor]::Exit($OutputLock) }
}
function Resolve-ClientSid([string]$name) {
  if (-not $name) { return $null }
  $trim = $name.Trim()
  $alias = @{
    'LocalSystem' = 'S-1-5-18'
    'SYSTEM' = 'S-1-5-18'
    'NT AUTHORITY\SYSTEM' = 'S-1-5-18'
    'LocalService' = 'S-1-5-19'
    'NT AUTHORITY\LocalService' = 'S-1-5-19'
    'NT AUTHORITY\LOCAL SERVICE' = 'S-1-5-19'
    'NetworkService' = 'S-1-5-20'
    'NT AUTHORITY\NetworkService' = 'S-1-5-20'
    'NT AUTHORITY\NETWORK SERVICE' = 'S-1-5-20'
  }
  if ($alias.ContainsKey($trim)) { return $alias[$trim] }
  try {
    return (New-Object System.Security.Principal.NTAccount($trim)).Translate([System.Security.Principal.SecurityIdentifier]).Value
  } catch {
    return $null
  }
}
function Get-PipeClientPid($pipe) {
  # EZ_TEST-only fault injection for the real pipe-host test; the helper never sets these.
  if ($env:EZ_TEST -eq '1' -and $env:EASY_DEVOPS_PIPE_HOST_TEST_UNREADABLE_PID -eq '1') { return $null }
  try {
    if ($null -eq $pipe -or $null -eq $pipe.SafePipeHandle) { return $null }
    $handle = $pipe.SafePipeHandle.DangerousGetHandle()
    if ($handle -eq [IntPtr]::Zero) { return $null }
    $value = [EasyDevOpsPipeNative]::GetClientProcessId($handle)
    if ($value -gt 0) { return [int]$value }
  } catch {
  }
  return $null
}
$serviceSidSet = @{}
foreach ($sidValue in $ServiceSidList) { $serviceSidSet[[string]$sidValue] = $true }
$servicePidSet = @{}
foreach ($pidValue in $ServiceDaemonPids) { $servicePidSet[[int]$pidValue] = $true }
$daemonPidListText = '(none resolved)'
if ($ServiceDaemonPids.Count -gt 0) { $daemonPidListText = ($ServiceDaemonPids -join ', ') }
$fallbackLogged = $false
$pipe = $InitialPipe
$nextId = 0
while ($true) {
  try { $pipe.WaitForConnection() } catch { break }
  $clientName = $null
  # EZ_TEST-only identity override for the real pipe-host test; the helper never sets it.
  if ($env:EZ_TEST -eq '1' -and $env:EASY_DEVOPS_PIPE_HOST_TEST_CLIENT_NAME) {
    $clientName = [string]$env:EASY_DEVOPS_PIPE_HOST_TEST_CLIENT_NAME
  } elseif (-not ($env:EZ_TEST -eq '1' -and $env:EASY_DEVOPS_PIPE_HOST_TEST_UNREADABLE_IDENTITY -eq '1')) {
    try { $clientName = $pipe.GetImpersonationUserName() } catch { $clientName = $null }
  }
  $clientSid = Resolve-ClientSid $clientName
  $clientPid = Get-PipeClientPid $pipe
  $role = $null
  $via = $null
  if ($clientSid) {
    if ($serviceSidSet.ContainsKey([string]$clientSid)) { $role = 'service'; $via = 'identity' }
    elseif ([string]$clientSid -ieq [string]$OperatorSid) { $role = 'operator'; $via = 'identity' }
  }
  if (-not $role) {
    if ($null -ne $clientPid -and $servicePidSet.ContainsKey([int]$clientPid)) {
      $role = 'service'
      $via = 'pid'
    } elseif ($clientSid) {
      $role = $null
    } elseif ($null -eq $clientPid -or $servicePidSet.Count -eq 0) {
      if (-not $fallbackLogged) {
        Write-Refusal ("operator-helper pipe host: could not read the client identity and could not match its process id; accepting the service connection on the HMAC handshake alone. The helper key is readable only by SYSTEM, Administrators, the service account and the operator, so a client with the key already has at least the operator's rights. Service account: " + $ServiceAccount + "; operator SID: " + $OperatorSid + ".")
        $fallbackLogged = $true
      }
      $role = 'service'
      $via = 'hmac'
    }
  }
  if (-not $role) {
    $seenName = if ($clientName) { [string]$clientName } else { '(unknown)' }
    $seenSid = if ($clientSid) { [string]$clientSid } else { 'no SID' }
    $seenPid = if ($null -ne $clientPid) { 'pid ' + [int]$clientPid } else { 'pid unknown' }
    $reason = 'not the Easy DevOps service or the operator account'
    if (-not $clientName) {
      if ($null -ne $clientPid) { $reason = 'the client process is not the live Easy DevOps service daemon' }
      else { $reason = 'could not read the client identity' }
    } elseif (-not $clientSid) {
      $reason = 'could not resolve the client identity to a SID'
    } elseif ($null -ne $clientPid) {
      $reason = 'the client process id ' + [int]$clientPid + ' is not the live Easy DevOps service daemon'
    }
    Write-Refusal ("operator-helper pipe host: refused pipe client " + $seenName + " (" + $seenSid + ", " + $seenPid + "): " + $reason + ". Service account: " + $ServiceAccount + "; accepted service SIDs: " + ($ServiceSidList -join ', ') + "; expected service daemon PIDs: " + $daemonPidListText + "; operator SID: " + $OperatorSid + ".")
    try { $pipe.Disconnect(); $pipe.Dispose() } catch {}
  } else {
    $nextId = $nextId + 1
    $writer = New-Object System.IO.StreamWriter($pipe, (New-Object System.Text.UTF8Encoding($false)), 4096, $true)
    $writer.AutoFlush = $true
    $entry = [pscustomobject]@{ Id = $nextId; Pipe = $pipe; Writer = $writer; Role = $role; Lock = (New-Object System.Object) }
    $Connections[$nextId] = $entry
    $clientPidValue = if ($null -ne $clientPid) { [int]$clientPid } else { $null }
    $payload = [ordered]@{ conn = [int]$nextId; event = 'connected'; role = [string]$role; sid = [string]$clientSid; name = [string]$clientName; pid = $clientPidValue; via = [string]$via }
    $json = $payload | ConvertTo-Json -Compress -Depth 4
    [System.Threading.Monitor]::Enter($OutputLock)
    try { $Stdout.WriteLine($json); $Stdout.Flush() } finally { [System.Threading.Monitor]::Exit($OutputLock) }
    $ps = [powershell]::Create()
    $ps.RunspacePool = $Pool
    [void]$ps.AddScript($ReaderScript).AddArgument($entry).AddArgument($Connections).AddArgument($OutputLock).AddArgument($Stdout)
    [void]$ps.BeginInvoke()
  }
  $pipe = $null
  for ($attempt = 0; $attempt -lt 100 -and $null -eq $pipe; $attempt++) {
    try { $pipe = Open-ListeningPipe($false) } catch { $pipe = $null; Start-Sleep -Milliseconds 100 }
  }
  if ($null -eq $pipe) { break }
}
'@

  $iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
  $pool = [runspacefactory]::CreateRunspacePool(1, 16, $iss, $Host)
  $pool.Open()
  $acceptRunspace = [runspacefactory]::CreateRunspace($iss)
  $acceptRunspace.Open()
  $acceptPs = [powershell]::Create()
  $acceptPs.Runspace = $acceptRunspace
  [void]$acceptPs.AddScript($acceptScript).
    AddArgument($pipe).
    AddArgument($PipeName).
    AddArgument($security).
    AddArgument($connections).
    AddArgument($outputLock).
    AddArgument($stdout).
    AddArgument($stderr).
    AddArgument($pool).
    AddArgument($readerScript).
    AddArgument($ServiceAccount).
    AddArgument($serviceSidList).
    AddArgument($serviceDaemonPidList).
    AddArgument($OperatorSid).
    AddArgument($MaxServerInstances)
  [void]$acceptPs.BeginInvoke()

  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try {
      $msg = $line | ConvertFrom-Json
      if ($null -eq $msg -or $null -eq $msg.conn) { continue }
      $id = [int]$msg.conn
      $entry = $connections[$id]
      if ($null -eq $entry) { continue }
      if ($msg.close -eq $true) {
        try { $entry.Pipe.Dispose() } catch {}
        continue
      }
      if ($null -ne $msg.line) {
        [System.Threading.Monitor]::Enter($entry.Lock)
        try {
          $entry.Writer.WriteLine([string]$msg.line)
          $entry.Writer.Flush()
        } catch {
        } finally {
          [System.Threading.Monitor]::Exit($entry.Lock)
        }
      }
    } catch {
      Write-HostError ("operator-helper pipe host: bad stdin line: " + $_.Exception.Message)
    }
  }
} catch {
  Write-HostError ("operator-helper pipe host: " + $_.Exception.Message)
  $exitCode = 1
} finally {
  try { if ($pipe) { $pipe.Dispose() } } catch {}
  try { if ($acceptPs) { $acceptPs.Stop() } } catch {}
  try { if ($acceptRunspace) { $acceptRunspace.Close(); $acceptRunspace.Dispose() } } catch {}
  try { if ($pool) { $pool.Close(); $pool.Dispose() } } catch {}
}
exit $exitCode
