<#
  词穹 WordVault —— 启动器测试脚本（Windows PowerShell 5.1 兼容）

  做什么：
    1. 在 %TEMP%\wv-launch-test 复制当前项目的必要文件 + data\wordvault.db / exam.db 的
       一致性副本（VACUUM INTO），所有操作都在这份副本上，不碰真实库。
    2. 用 scripts\launcher.ps1 -Root <副本> 依次验证：
       默认端口 start → health 200 → 重复 start 不重复起进程 → status → stop →
       端口释放 / 进程消失 / pid 删除 → 重复 stop 不报错；
       自定义端口（PORT 覆盖）同样的 start/stop；
       pid 文件丢失时按端口兜底 stop；
       坏 pid 文件时 stop 不报错并清理。
    3. 断言源 data\wordvault.db 的 sha256 前后不变。

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify_launcher.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify_launcher.ps1 -Keep
#>
[CmdletBinding()]
param(
    [string]$WorkDir = (Join-Path $env:TEMP 'wv-launch-test'),
    [switch]$Keep
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root = Split-Path -Parent $PSScriptRoot
$PowerShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

$script:Pass = 0
$script:Fail = 0
$script:FailureNames = New-Object System.Collections.ArrayList

function Check {
    param([string]$Name, [bool]$Condition, [string]$Detail = '')
    if ($Condition) {
        $script:Pass = $script:Pass + 1
        Write-Host ('  [PASS] ' + $Name) -ForegroundColor Green
    } else {
        $script:Fail = $script:Fail + 1
        [void]$script:FailureNames.Add($Name)
        $suffix = ''
        if ($Detail) { $suffix = '  ' + $Detail }
        Write-Host ('  [FAIL] ' + $Name + $suffix) -ForegroundColor Red
    }
}

function Get-PortListener {
    param([int]$Port)
    if ($Port -le 0) { return 0 }
    if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
        try {
            $conns = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
            if ($conns.Count -gt 0) { return [int]($conns[0].OwningProcess) }
            return 0
        } catch { }
    }
    try {
        $lines = @(& netstat.exe -ano -p TCP 2>$null)
        foreach ($line in $lines) {
            if ($line -match ('[:.]' + $Port + '\s+\S+\s+LISTENING\s+(\d+)')) { return [int]$Matches[1] }
        }
    } catch { }
    return 0
}

function Get-FreePort {
    $listener = New-Object System.Net.Sockets.TcpListener -ArgumentList @([System.Net.IPAddress]::Loopback, 0)
    try {
        $listener.Start()
        return [int]$listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }
}

function Get-Health {
    param([int]$Port)
    try {
        $resp = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $Port + '/api/health') -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
        if ([int]$resp.StatusCode -eq 200) { return ($resp.Content | ConvertFrom-Json) }
    } catch { }
    return $null
}

function Test-ProcessAlive {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

function Get-ProjectServerProcesses {
    $escaped = [regex]::Escape($WorkDir)
    try {
        $all = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)
        return @($all | Where-Object { $_.CommandLine -and $_.CommandLine -match $escaped -and $_.CommandLine -match 'server\\src\\index\.js' })
    } catch {
        return @()
    }
}

function Read-PidFile {
    $pidFile = Join-Path $WorkDir 'logs\server.pid'
    if (-not (Test-Path -LiteralPath $pidFile)) { return 0 }
    try {
        $raw = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction Stop).Trim()
        $n = 0
        if ([int]::TryParse($raw, [ref]$n)) { return $n }
    } catch { }
    return 0
}

# 关键：launcher 会后台留下 node 进程，node 会继承调用方的 stdout 句柄。
# 如果这里用 `& powershell ... > log` 这类原生重定向，node 会一直占着日志句柄，
# 父进程等 EOF 就会卡死。因此 start/stop 用 Start-Process（ShellExecute，不继承句柄）
# 只等 launcher 自身退出；只有 status（不会产生后台子进程）才重定向捕获输出。
function Invoke-Launcher {
    param([string]$Action, [int]$Port = 0)
    $oldPort = $env:PORT
    $launcher = Join-Path $WorkDir 'scripts\launcher.ps1'
    $arguments = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', ('"' + $launcher + '"'),
        '-Action', $Action,
        '-Root', ('"' + $WorkDir + '"'),
        '-NoBrowser'
    )
    try {
        if ($Port -gt 0) { $env:PORT = [string]$Port }
        else { Remove-Item Env:PORT -ErrorAction SilentlyContinue }
        if ($Action -eq 'status') {
            $outFile = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-verify-out-' + [guid]::NewGuid().ToString('N') + '.log')
            $errFile = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-verify-err-' + [guid]::NewGuid().ToString('N') + '.log')
            try {
                $proc = Start-Process -FilePath $PowerShellExe -ArgumentList $arguments -PassThru -WindowStyle Hidden -RedirectStandardOutput $outFile -RedirectStandardError $errFile
                $null = $proc.WaitForExit()
                $text = ''
                try { $text = (Get-Content -LiteralPath $outFile -Raw -ErrorAction Stop) } catch { $text = '' }
                return @{ Code = [int]$proc.ExitCode; Output = [string]$text }
            } finally {
                Remove-Item -LiteralPath $outFile -Force -ErrorAction SilentlyContinue
                Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
            }
        }
        $proc = Start-Process -FilePath $PowerShellExe -ArgumentList $arguments -PassThru -WindowStyle Hidden
        $null = $proc.WaitForExit()
        return @{ Code = [int]$proc.ExitCode; Output = '' }
    } finally {
        if ($oldPort) { $env:PORT = $oldPort } else { Remove-Item Env:PORT -ErrorAction SilentlyContinue }
    }
}

function Invoke-BatchEntry {
    param([string]$BatFile, [int]$TimeoutSec = 90)
    $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', ('"' + $BatFile + '"')) -PassThru -WindowStyle Hidden
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while (-not $proc.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
    if (-not $proc.HasExited) {
        try { $null = & taskkill.exe /PID $proc.Id /T /F 2>&1 } catch { }
        return @{ Code = -1; TimedOut = $true }
    }
    return @{ Code = [int]$proc.ExitCode; TimedOut = $false }
}
function Copy-DbSnapshot {
    param([string]$Source, [string]$Destination)
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd -or -not $nodeCmd.Source) { throw '测试需要 PATH 中的 node（生成一致性数据库副本）' }
    $tempJs = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-verify-snapshot-' + [guid]::NewGuid().ToString('N') + '.cjs')
    $js = @'
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const src = process.argv[2], dst = process.argv[3];
if (fs.existsSync(dst)) fs.unlinkSync(dst);
const db = new DatabaseSync(src, { readOnly: true });
db.exec("VACUUM INTO '" + dst.replace(/'/g, "''") + "'");
console.log('snapshot ok');
'@
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($tempJs, $js, $encoding)
    try {
        $out = @(& $nodeCmd.Source $tempJs $Source $Destination 2>&1)
        if ($LASTEXITCODE -ne 0) { throw ('数据库快照失败: ' + $Source + ' -> ' + ($out -join ' ')) }
    } finally {
        Remove-Item -LiteralPath $tempJs -Force -ErrorAction SilentlyContinue
    }
}

function Copy-ProjectFile {
    param([string]$RelativePath)
    $source = Join-Path $Root $RelativePath
    if (-not (Test-Path -LiteralPath $source)) { throw ('缺少测试复制源: ' + $RelativePath) }
    $destination = Join-Path $WorkDir $RelativePath
    $parent = Split-Path -Parent $destination
    if (-not (Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Path $parent -Force }
    Copy-Item -LiteralPath $source -Destination $destination -Force
}

function Copy-ProjectTree {
    param([string]$RelativePath)
    $source = Join-Path $Root $RelativePath
    if (-not (Test-Path -LiteralPath $source)) { throw ('缺少测试复制源: ' + $RelativePath) }
    $destination = Join-Path $WorkDir $RelativePath
    $parent = Split-Path -Parent $destination
    if (-not (Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Path $parent -Force }
    Copy-Item -LiteralPath $source -Destination $destination -Recurse -Force
}

try {
    Write-Host '=== 词穹 WordVault 启动器测试 ===' -ForegroundColor Cyan
    Write-Host ('项目根: ' + $Root)
    Write-Host ('测试副本: ' + $WorkDir)

    # ---------------------------------------------------------- 1. 准备副本
    Write-Host ''
    Write-Host '=== [1/7] 准备测试副本 ===' -ForegroundColor Cyan
    if (Test-Path -LiteralPath $WorkDir) { Remove-Item -LiteralPath $WorkDir -Recurse -Force }
    $null = New-Item -ItemType Directory -Path $WorkDir -Force

    foreach ($name in @('Start.bat', 'Stop.bat', 'Status.bat', 'settings.json', 'VERSION')) {
        Copy-ProjectFile $name
    }
    Copy-ProjectFile 'scripts\launcher.ps1'
    Copy-ProjectTree 'server\src'
    Copy-ProjectFile 'server\package.json'
    Copy-ProjectTree 'server\node_modules'
    Copy-ProjectTree 'web\dist'

    $dataDir = Join-Path $WorkDir 'data'
    $null = New-Item -ItemType Directory -Path $dataDir -Force
    $sourceWvDb = Join-Path $Root 'data\wordvault.db'
    $sourceExamDb = Join-Path $Root 'data\exam.db'
    if (-not (Test-Path -LiteralPath $sourceWvDb)) { throw ('缺少真实库: ' + $sourceWvDb) }
    $hashBefore = (Get-FileHash -LiteralPath $sourceWvDb -Algorithm SHA256).Hash
    Copy-DbSnapshot $sourceWvDb (Join-Path $dataDir 'wordvault.db')
    if (Test-Path -LiteralPath $sourceExamDb) {
        Copy-DbSnapshot $sourceExamDb (Join-Path $dataDir 'exam.db')
    } else {
        Write-Host '  [提示] 未找到 data\exam.db，测试副本将只验证无题库启动路径。' -ForegroundColor Yellow
    }
    $copySummary = @(Get-ChildItem -LiteralPath $WorkDir -Recurse -File)
    $copyBytes = ($copySummary | Measure-Object -Property Length -Sum).Sum
    Write-Host ('  副本文件数 ' + $copySummary.Count + '，大小 ' + [math]::Round($copyBytes / 1MB, 2) + ' MiB')
    Check '测试副本已生成（launcher + server + web/dist + 数据库副本）' ($copySummary.Count -gt 100)

    $settings = Get-Content -LiteralPath (Join-Path $WorkDir 'settings.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $defaultPort = [int]$settings.port
    $launcherBat = Join-Path $WorkDir 'scripts\launcher.ps1'
    Check 'launcher.ps1 已复制' (Test-Path -LiteralPath $launcherBat)

    $defaultPortFree = ((Get-PortListener $defaultPort) -eq 0)
    if (-not $defaultPortFree) {
        Write-Host ('[SKIP] 默认端口 ' + $defaultPort + ' 已被其他进程占用，跳过默认端口用例（自定义端口仍会测试）') -ForegroundColor Yellow
    }

    # ---------------------------------------------------------- 2. 默认端口
    if ($defaultPortFree) {
        Write-Host ''
        Write-Host ('=== [2/7] 默认端口 ' + $defaultPort + '：start / health / 重复 start ===') -ForegroundColor Cyan
        $result = Invoke-Launcher start
        Check 'start 退出码为 0' ($result.Code -eq 0) ('code=' + $result.Code)
        $pidFile = Join-Path $WorkDir 'logs\server.pid'
        Check 'logs\server.pid 已生成' (Test-Path -LiteralPath $pidFile)
        $pid1 = Read-PidFile
        Check 'pid 为正整数' ($pid1 -gt 0) ('pid=' + $pid1)
        $health = Get-Health $defaultPort
        Check '/api/health 返回 200 且 ok' ([bool]($health -and $health.ok)) ''
        Check 'health 词条数 > 0' ([bool]($health -and [int]$health.words -gt 0))
        Check '端口有监听且属于 pid' ((Get-PortListener $defaultPort) -eq $pid1)
        $procCount = @(Get-ProjectServerProcesses).Count
        Check '只有 1 个本项目 server 进程' ($procCount -eq 1) ('count=' + $procCount)

        $result2 = Invoke-Launcher start
        Check '重复 start 退出码为 0' ($result2.Code -eq 0) ('code=' + $result2.Code)
        $pid2 = Read-PidFile
        Check '重复 start 不换进程（pid 不变）' (($pid2 -gt 0) -and ($pid2 -eq $pid1))
        $procCount2 = @(Get-ProjectServerProcesses).Count
        Check '重复 start 后仍只有 1 个本项目 server 进程' ($procCount2 -eq 1) ('count=' + $procCount2)
        $health2 = Get-Health $defaultPort
        Check '重复 start 后 health 仍 200' ([bool]($health2 -and $health2.ok))

        $status = Invoke-Launcher status
        Check 'status 退出码为 0' ($status.Code -eq 0)
        Check 'status 输出包含 PID' ($status.Output -match 'PID')
    }

    # ---------------------------------------------------------- 3. 关闭
    if ($defaultPortFree) {
        Write-Host ''
        Write-Host '=== [3/7] 关闭：端口释放 / 进程消失 / pid 删除 / 重复 stop ===' -ForegroundColor Cyan
        $pidBeforeStop = Read-PidFile
        $result = Invoke-Launcher stop
        Check 'stop 退出码为 0' ($result.Code -eq 0) ('code=' + $result.Code)
        Check 'stop 后 logs\server.pid 已删除' (-not (Test-Path -LiteralPath (Join-Path $WorkDir 'logs\server.pid')))
        Check 'stop 后端口未被监听' ((Get-PortListener $defaultPort) -eq 0)
        Check 'stop 后进程已消失' (-not (Test-ProcessAlive $pidBeforeStop))
        $resultStop2 = Invoke-Launcher stop
        Check '重复 stop 退出码为 0（不报错）' ($resultStop2.Code -eq 0) ('code=' + $resultStop2.Code)
    }

    # ---------------------------------------------------------- 4. 自定义端口
    Write-Host ''
    Write-Host '=== [4/7] 自定义端口（PORT 覆盖 settings.json）===' -ForegroundColor Cyan
    $customPort = Get-FreePort
    Write-Host ('  自定义端口: ' + $customPort)
    $result = Invoke-Launcher start -Port $customPort
    Check '自定义端口 start 退出码为 0' ($result.Code -eq 0) ('code=' + $result.Code)
    $pidCustom = Read-PidFile
    $healthCustom = Get-Health $customPort
    Check '自定义端口 health 200' ([bool]($healthCustom -and $healthCustom.ok))
    Check '自定义端口有监听且属于 pid' ((Get-PortListener $customPort) -eq $pidCustom)
    $result = Invoke-Launcher stop -Port $customPort
    Check '自定义端口 stop 退出码为 0' ($result.Code -eq 0) ('code=' + $result.Code)
    Check '自定义端口 stop 后端口释放' ((Get-PortListener $customPort) -eq 0)
    Check '自定义端口 stop 后进程消失' (-not (Test-ProcessAlive $pidCustom))

    # ---------------------------------------------------------- 5. pid 丢失 / 坏 pid
    Write-Host ''
    Write-Host '=== [5/7] pid 文件丢失 / 坏 pid 的兜底 ===' -ForegroundColor Cyan
    $result = Invoke-Launcher start -Port $customPort
    Check '兜底用例 start 成功' ($result.Code -eq 0)
    $pidFallback = Read-PidFile
    $pidFilePath = Join-Path $WorkDir 'logs\server.pid'
    Remove-Item -LiteralPath $pidFilePath -Force -ErrorAction SilentlyContinue
    Check '已手动删除 pid 文件' (-not (Test-Path -LiteralPath $pidFilePath))
    $result = Invoke-Launcher stop -Port $customPort
    Check 'pid 丢失时 stop 退出码为 0（按端口兜底）' ($result.Code -eq 0) ('code=' + $result.Code)
    Check '兜底 stop 后端口释放' ((Get-PortListener $customPort) -eq 0)
    Check '兜底 stop 后进程消失' (-not (Test-ProcessAlive $pidFallback))

    # 未运行时写入坏 pid，stop 应清理且不报错
    $logsDir = Join-Path $WorkDir 'logs'
    if (-not (Test-Path -LiteralPath $logsDir)) { $null = New-Item -ItemType Directory -Path $logsDir -Force }
    [System.IO.File]::WriteAllText($pidFilePath, '999999')
    $result = Invoke-Launcher stop
    Check '坏 pid 时 stop 退出码为 0' ($result.Code -eq 0) ('code=' + $result.Code)
    Check '坏 pid 文件已被清理' (-not (Test-Path -LiteralPath $pidFilePath))

    # ---------------------------------------------------------- 6. 双击入口
    Write-Host ''
    Write-Host '=== [6/7] 双击入口 Start.bat / Stop.bat（测试副本，open_browser 已关闭）===' -ForegroundColor Cyan
    $settingsPath = Join-Path $WorkDir 'settings.json'
    $settingsObj = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $settingsObj.open_browser = $false
    $encodingNoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($settingsPath, (($settingsObj | ConvertTo-Json -Depth 5) + "`r`n"), $encodingNoBom)
    $batPort = Get-FreePort
    $oldPort = $env:PORT
    try {
        $env:PORT = [string]$batPort
        $startBat = Join-Path $WorkDir 'Start.bat'
        $stopBat = Join-Path $WorkDir 'Stop.bat'
        $result = Invoke-BatchEntry $startBat
        Check 'Start.bat 退出码为 0' (($result.Code -eq 0) -and (-not $result.TimedOut)) ('code=' + $result.Code + ' timeout=' + $result.TimedOut)
        $health = Get-Health $batPort
        Check 'Start.bat 后 /api/health 200' ([bool]($health -and $health.ok))
        $pidBat = Read-PidFile
        Check 'Start.bat 后 logs\server.pid 有效' ($pidBat -gt 0) ('pid=' + $pidBat)
        Check 'Start.bat 后端口有监听且属于 pid' ((Get-PortListener $batPort) -eq $pidBat)
        $result = Invoke-BatchEntry $stopBat
        Check 'Stop.bat 退出码为 0' (($result.Code -eq 0) -and (-not $result.TimedOut)) ('code=' + $result.Code + ' timeout=' + $result.TimedOut)
        Check 'Stop.bat 后端口释放' ((Get-PortListener $batPort) -eq 0)
        Check 'Stop.bat 后进程消失' (-not (Test-ProcessAlive $pidBat))
    } finally {
        if ($oldPort) { $env:PORT = $oldPort } else { Remove-Item Env:PORT -ErrorAction SilentlyContinue }
    }
    # ---------------------------------------------------------- 7. 收尾断言
    Write-Host ''
    Write-Host '=== [7/7] 收尾检查 ===' -ForegroundColor Cyan
    Check '测试结束无残留本项目 server 进程' ((Get-ProjectServerProcesses).Count -eq 0)
    Check '测试结束默认端口无监听' ((Get-PortListener $defaultPort) -eq 0)
    Check '测试结束自定义端口无监听' ((Get-PortListener $customPort) -eq 0)
    $hashAfter = (Get-FileHash -LiteralPath $sourceWvDb -Algorithm SHA256).Hash
    Check '源 data\wordvault.db 未被修改（sha256 不变）' ($hashBefore -eq $hashAfter) ('before=' + $hashBefore.Substring(0, 12) + ' after=' + $hashAfter.Substring(0, 12))

    # 清理
    if ($script:Fail -eq 0 -and -not $Keep) {
        try {
            Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction Stop
            Write-Host ('  已清理测试副本: ' + $WorkDir)
        } catch {
            Write-Host ('  [提示] 测试副本清理失败（可手动删除）: ' + $WorkDir) -ForegroundColor Yellow
        }
    } else {
        Write-Host ('  测试副本保留: ' + $WorkDir) -ForegroundColor Yellow
    }

    # ---------------------------------------------------------- 汇总
    Write-Host ''
    Write-Host '==============================================' -ForegroundColor Cyan
    Write-Host ('测试结果: ' + $script:Pass + ' PASS / ' + $script:Fail + ' FAIL')
    if ($script:Fail -gt 0) {
        Write-Host '失败用例:'
        foreach ($name in $script:FailureNames) { Write-Host ('  - ' + $name) -ForegroundColor Red }
        Write-Host 'RESULT: FAIL' -ForegroundColor Red
        exit 1
    }
    Write-Host 'RESULT: PASS' -ForegroundColor Green
    exit 0
} catch {
    Write-Host ''
    Write-Host ('[异常] ' + $_.Exception.Message) -ForegroundColor Red
    if ($_.ScriptStackTrace) { Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray }
    Write-Host 'RESULT: FAIL' -ForegroundColor Red
    exit 1
}
