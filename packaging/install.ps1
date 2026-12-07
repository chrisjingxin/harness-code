# Harness Personal Workbench Web + Harness Agent 一键安装与增量升级脚本（Windows PowerShell 5.1+）
[CmdletBinding()]
param(
  [string]$BaseUrl = "",
  [string]$FromDir = $env:WORKBENCH_INSTALL_FROM_DIR,
  [string]$InstallDir = $(if ($env:WORKBENCH_INSTALL_DIR) { $env:WORKBENCH_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "HarnessWorkbench" }),
  [string]$Origin = "",
  [switch]$BundleNode,
  [switch]$SkipAgent,
  [switch]$NoPathUpdate,
  [switch]$Help
)

$ErrorActionPreference = "Stop"

# 构建期可由 package-web.mjs 按环境变量注入默认发布配置（源码仓库保持为空）。
$DefaultBaseUrl = ""
$DefaultOrigin = ""
$DefaultBundleNode = $false

if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
  $BaseUrl = if ($env:WORKBENCH_INSTALL_BASE_URL) { $env:WORKBENCH_INSTALL_BASE_URL } else { $DefaultBaseUrl }
}
if ([string]::IsNullOrWhiteSpace($Origin)) {
  $Origin = if ($env:WORKBENCH_SERVICE_ORIGIN) { $env:WORKBENCH_SERVICE_ORIGIN } else { $DefaultOrigin }
}

if ($Help) {
  Write-Host @"
Harness Personal Workbench Web + Harness Agent 安装脚本（Windows）

用法：
  .\install.ps1 [-BaseUrl <url> | -FromDir <dir>] [-InstallDir <dir>] [-Origin <url>] [-BundleNode] [-SkipAgent] [-NoPathUpdate]

参数：
  -BaseUrl <url>      内网制品库基址
  -FromDir <dir>      离线安装源目录（包含 manifest.json 与 .zip 安装包）
  -InstallDir <dir>   安装目录（默认 %LOCALAPPDATA%\HarnessWorkbench）
  -Origin <url>       可选：写入默认协作服务端地址到 config.json
  -BundleNode         强制安装便携 Node 运行时
  -SkipAgent          跳过 Harness Agent 安装/更新
  -NoPathUpdate       不自动修改当前用户 PATH 环境变量
"@
  exit 0
}

$EffectiveBundleNode = $DefaultBundleNode
if ($env:WORKBENCH_BUNDLE_NODE -eq "0") { $EffectiveBundleNode = $false }
elseif ($env:WORKBENCH_BUNDLE_NODE -eq "1") { $EffectiveBundleNode = $true }
if ($BundleNode) { $EffectiveBundleNode = $true }
if (-not $SkipAgent -and $env:WORKBENCH_SKIP_AGENT -eq "1") { $SkipAgent = $true }

if ([string]::IsNullOrWhiteSpace($BaseUrl) -and [string]::IsNullOrWhiteSpace($FromDir)) {
  if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot "manifest.json"))) {
    $FromDir = $PSScriptRoot
  } else {
    throw "请指定 -BaseUrl <url> 或 -FromDir <dir>。"
  }
}

if (-not [string]::IsNullOrWhiteSpace($BaseUrl)) {
  $BaseUrl = $BaseUrl.TrimEnd("/")
}

function Get-ArchKey {
  try {
    $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    if ($arch -eq "arm64") { return "win32-arm64" }
    if ($arch -eq "x64") { return "win32-x64" }
  } catch {}
  if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { return "win32-arm64" }
  return "win32-x64"
}

function Fetch-Artifact([string]$RelPath, [string]$DestPath) {
  if (-not [string]::IsNullOrWhiteSpace($FromDir)) {
    $src = Join-Path $FromDir $RelPath
    if (-not (Test-Path $src)) { throw "离线源缺少文件：$src" }
    Copy-Item -Path $src -Destination $DestPath -Force
  } else {
    $url = "$BaseUrl/$RelPath"
    Invoke-WebRequest -Uri $url -OutFile $DestPath -UseBasicParsing
  }
}

function Verify-Sha256([string]$FilePath, [string]$Expected) {
  $actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $Expected.ToLowerInvariant()) {
    throw "SHA-256 校验失败：$FilePath (期望 $Expected，实际 $actual)"
  }
}

function Test-SystemNodeOk {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return $false }
  try {
    $raw = (& $cmd.Source -v).Trim().TrimStart("v")
    $parts = $raw.Split(".")
    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    return ($major -gt 22) -or ($major -eq 22 -and $minor -ge 12)
  } catch {
    return $false
  }
}

function Expand-Atomic([string]$ZipPath, [string]$TargetDir) {
  $parent = Split-Path -Parent $TargetDir
  if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  $tmpDir = "$TargetDir.tmp.$([guid]::NewGuid().ToString('N').Substring(0,8))"
  $bakDir = "$TargetDir.bak.$([guid]::NewGuid().ToString('N').Substring(0,8))"
  Expand-Archive -Path $ZipPath -DestinationPath $tmpDir -Force
  if (Test-Path $TargetDir) { Move-Item -Path $TargetDir -Destination $bakDir -Force }
  Move-Item -Path $tmpDir -Destination $TargetDir -Force
  if (Test-Path $bakDir) { Remove-Item -Path $bakDir -Recurse -Force -ErrorAction SilentlyContinue }
}

$PlatKey = Get-ArchKey
$WorkTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("wb-install-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $WorkTmp -Force | Out-Null

try {
  $ManifestPath = Join-Path $WorkTmp "manifest.json"
  Fetch-Artifact "manifest.json" $ManifestPath
  $Manifest = Get-Content -Path $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

  $WebInfo = $Manifest.webApp.zip
  if (-not $WebInfo -or -not $WebInfo.file -or -not $WebInfo.sha256) {
    throw "manifest.json 缺少 webApp.zip 信息。"
  }

  Write-Host "==> 准备安装 Harness Personal Workbench Web v$($Manifest.version) ($PlatKey) 到 $InstallDir"

  $BinDir = Join-Path $InstallDir "bin"
  if (-not (Test-Path $BinDir)) { New-Item -ItemType Directory -Path $BinDir -Force | Out-Null }

  # 1. Node 运行时准备
  $NodeDir = Join-Path $InstallDir "runtime\node"
  if (-not $EffectiveBundleNode -and (Test-SystemNodeOk)) {
    Write-Host "--> 复用系统已安装的 Node ($(& node -v))"
    if (Test-Path $NodeDir) { Remove-Item -Path $NodeDir -Recurse -Force }
  } else {
    $NodeEntry = $Manifest.nodeRuntimes.$PlatKey
    if (-not $NodeEntry) {
      throw "本机无 Node >= 22.12.0，且 manifest.json 未提供 $PlatKey 的便携 Node 运行时。"
    }
    $NodeShaMarker = Join-Path $NodeDir ".installed-sha256"
    $InstalledNodeSha = if (Test-Path $NodeShaMarker) { (Get-Content -Path $NodeShaMarker -Raw).Trim() } else { "" }
    if ($InstalledNodeSha -eq $NodeEntry.sha256 -and (Test-Path (Join-Path $NodeDir "node.exe"))) {
      Write-Host "--> 便携 Node ($($NodeEntry.file)) 已是最新，跳过重复解压。"
    } else {
      Write-Host "--> 下载并安装便携 Node ($($NodeEntry.file))..."
      $NodeZip = Join-Path $WorkTmp $NodeEntry.file
      Fetch-Artifact $NodeEntry.file $NodeZip
      Verify-Sha256 $NodeZip $NodeEntry.sha256
      Expand-Atomic $NodeZip $NodeDir
      [System.IO.File]::WriteAllText($NodeShaMarker, "$($NodeEntry.sha256)`n", [System.Text.UTF8Encoding]::new($false))
    }
  }

  # 2. Web 应用包
  Write-Host "--> 安装 Web 应用包 ($($WebInfo.file))..."
  $WebZip = Join-Path $WorkTmp $WebInfo.file
  Fetch-Artifact $WebInfo.file $WebZip
  Verify-Sha256 $WebZip $WebInfo.sha256
  Expand-Atomic $WebZip (Join-Path $InstallDir "web")

  # 3. Harness Agent 运行包
  $AgentDir = Join-Path $InstallDir "agent"
  if ($SkipAgent) {
    Write-Host "--> 已指定 -SkipAgent，跳过 Harness Agent 更新。"
  } else {
    $AgentEntry = $Manifest.agents.$PlatKey
    if (-not $AgentEntry) {
      Write-Warning "manifest.json 未提供 $PlatKey 的 Harness Agent 运行包，跳过 Agent 安装。"
    } else {
      $ShaMarker = Join-Path $AgentDir ".installed-sha256"
      $InstalledSha = if (Test-Path $ShaMarker) { (Get-Content -Path $ShaMarker -Raw).Trim() } else { "" }
      if ($InstalledSha -eq $AgentEntry.sha256 -and (Test-Path (Join-Path $AgentDir "bundle-manifest.json"))) {
        Write-Host "--> Harness Agent ($($AgentEntry.file)) 已是最新，跳过重复解压。"
      } else {
        Write-Host "--> 下载并安装 Harness Agent ($($AgentEntry.file))..."
        $AgentZip = Join-Path $WorkTmp $AgentEntry.file
        Fetch-Artifact $AgentEntry.file $AgentZip
        Verify-Sha256 $AgentZip $AgentEntry.sha256
        Expand-Atomic $AgentZip $AgentDir
        [System.IO.File]::WriteAllText($ShaMarker, "$($AgentEntry.sha256)`n", [System.Text.UTF8Encoding]::new($false))
      }
    }
  }

  # 4. 生成 .cmd 启动器
  $WebCmd = @"
@echo off
setlocal
set "ROOT=%~dp0.."
if exist "%ROOT%\runtime\node\node.exe" (
  set "NODE_EXE=%ROOT%\runtime\node\node.exe"
) else (
  set "NODE_EXE=node"
)
if exist "%ROOT%\agent" (
  set "HARNESS_BUNDLED_AGENT_DIR=%ROOT%\agent"
)
"%NODE_EXE%" "%ROOT%\web\server.mjs" %*
"@
  [System.IO.File]::WriteAllText((Join-Path $BinDir "harness-code.cmd"), $WebCmd, [System.Text.Encoding]::ASCII)

  $AgentCmd = @"
@echo off
setlocal
set "ROOT=%~dp0.."
call "%ROOT%\agent\bin\harness-agent.cmd" %*
"@
  if (Test-Path (Join-Path $AgentDir "bin\harness-agent.cmd")) {
    [System.IO.File]::WriteAllText((Join-Path $BinDir "harness-agent.cmd"), $AgentCmd, [System.Text.Encoding]::ASCII)
  }

  # 5. 可选写入默认服务地址配置（UTF-8 无 BOM）
  if (-not [string]::IsNullOrWhiteSpace($Origin)) {
    $cfgJson = (@{ serviceOrigin = $Origin.Trim().TrimEnd("/") } | ConvertTo-Json) + "`n"
    [System.IO.File]::WriteAllText((Join-Path $InstallDir "config.json"), $cfgJson, [System.Text.UTF8Encoding]::new($false))
  }

  # 6. 加入用户 PATH
  if (-not $NoPathUpdate) {
    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $Segments = @()
    if ($UserPath) { $Segments = $UserPath.Split(";") | Where-Object { $_ -and $_.Trim() -ne "" } }
    $Already = $Segments | Where-Object { $_.TrimEnd("\") -ieq $BinDir.TrimEnd("\") }
    if (-not $Already) {
      $NewPath = ($Segments + $BinDir) -join ";"
      [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
      $env:Path = "$env:Path;$BinDir"
      Write-Host "--> 已将 $BinDir 加入当前用户 PATH（新开终端生效）"
    }
  }

  Write-Host "==> 安装完成！运行以下命令启动："
  Write-Host "    $BinDir\harness-code.cmd"
} finally {
  if (Test-Path $WorkTmp) { Remove-Item -Path $WorkTmp -Recurse -Force -ErrorAction SilentlyContinue }
}
