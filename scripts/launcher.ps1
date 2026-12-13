<#
  词穹 WordVault —— 便携启动器（start / stop / status）

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launcher.ps1 -Action start
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launcher.ps1 -Action stop
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launcher.ps1 -Action status

  可选参数：
    -Root <目录>  指定应用根目录（默认取本脚本的上一级；测试用）
    -NoBrowser    不自动打开浏览器

  说明：
    - 兼容 Windows PowerShell 5.1，不使用 PS7 专属语法（?? / 三元 / -AsHashtable / -Environment 等）。
    - 端口与资源配置读 app 根目录的 settings.json；环境变量 PORT / WORDVAULT_ROOT / WORDVAULT_DB
      可覆盖对应项。exam.db 路径由 settings.exam_db 解析为绝对路径后以 WORDVAULT_EXAM_DB 传给服务端。
    - 启动：隐藏窗口后台运行 node server/src/index.js，日志写 logs\server-<时间>.out.log / .err.log，
      pid 写 logs\server.pid，等待 /api/health 最多 30 秒，成功后打开浏览器。
    - 关闭：校验 pid 进程命令行确属本项目 server/src/index.js 后 taskkill /T /F；pid 失效时按配置端口
      查找监听进程并同样校验命令行，只结束本项目进程。
#>
[CmdletBinding()]
param(
    [ValidateSet('start', 'stop', 'status')]
    [string]$Action = 'start',
    [string]$Root = '',
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:AppName = '词穹 WordVault'
$script:MinNodeMajor = 22
$script:MinNodeMinor = 5
$script:HealthTimeoutSec = 30

# ---------------------------------------------------------------- 基础工具

function Write-Banner {
    Write-Host ''
    Write-Host '==============================================' -ForegroundColor DarkCyan
    Write-Host ('  ' + $script:AppName + ' 便携启动器') -ForegroundColor Cyan
    Write-Host '==============================================' -ForegroundColor DarkCyan
}

function Fail {
    param([string]$Message, [int]$Code = 1)
    Write-Host ''
    Write-Host ('[失败] ' + $Message) -ForegroundColor Red
    exit $Code
}

function Get-AppVersion {
    $path = Join-Path $script:AppRoot 'VERSION'
    if (Test-Path -LiteralPath $path) {
        try { return ((Get-Content -LiteralPath $path -Raw -Encoding UTF8).Trim()) } catch { }
    }
    return 'unknown'
}

function Convert-ToFullPath {
    param([string]$Path, [string]$Base)
    if (-not $Path) { return '' }
    $Path = $Path.Trim()
    if (-not [System.IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $Base $Path }
    return [System.IO.Path]::GetFullPath($Path)
}

function Get-BaseUrl {
    param([string]$HostName, [int]$Port)
    if ($HostName -match ':') { return ('http://[' + $HostName + ']:' + $Port) }
    return ('http://' + $HostName + ':' + $Port)
}

# ---------------------------------------------------------------- 配置

function Resolve-AppRoot {
    $candidate = ''
    if ($Root) { $candidate = $Root }
    elseif ($env:WORDVAULT_ROOT) { $candidate = $env:WORDVAULT_ROOT }
    else { $candidate = (Split-Path -Parent $PSScriptRoot) }
    if (-not $candidate) { Fail '无法确定应用根目录。' }
    if (-not (Test-Path -LiteralPath $candidate)) { Fail ('应用根目录不存在: ' + $candidate) }
    return (Resolve-Path -LiteralPath $candidate).ProviderPath
}

function Get-SettingsDefaults {
    $d = New-Object System.Collections.Specialized.OrderedDictionary
    $d['port'] = 8787
    $d['host'] = '127.0.0.1'
    $d['open_browser'] = $true
    $d['exam_db'] = 'data/exam.db'
    $d['exam_audio_root'] = ''
    $d['log_keep'] = 10
    return $d
}

function Read-Settings {
    $settings = Get-SettingsDefaults
    $path = Join-Path $script:AppRoot 'settings.json'
    if (-not (Test-Path -LiteralPath $path)) {
        Write-Host '[提示] 未找到 settings.json，使用内置默认配置（端口 8787）。' -ForegroundColor Yellow
        return $settings
    }
    try {
        $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
        $obj = $raw | ConvertFrom-Json
    } catch {
        Fail ('settings.json 解析失败: ' + $_.Exception.Message)
    }
    foreach ($key in @($settings.Keys)) {
        $value = $obj.$key
        if ($null -eq $value) { continue }
        if ($value -is [string] -and $value -eq '') { continue }
        $settings[$key] = $value
    }
    # 类型规整（防止手写 settings.json 时把布尔值/数字写成字符串）
    $portValue = 0
    if (-not [int]::TryParse([string]$settings['port'], [ref]$portValue)) { Fail ('settings.json 的 port 不是有效数字: ' + $settings['port']) }
    $settings['port'] = $portValue
    $keepValue = 0
    if (-not [int]::TryParse([string]$settings['log_keep'], [ref]$keepValue)) { $keepValue = 10 }
    if ($keepValue -lt 1) { $keepValue = 10 }
    $settings['log_keep'] = $keepValue
    $browser = $settings['open_browser']
    if ($browser -is [string]) { $settings['open_browser'] = -not ($browser -imatch '^(false|0|no|off)$') }
    else { $settings['open_browser'] = [bool]$browser }
    return $settings
}

function Initialize-Config {
    $settings = $script:Settings

    $port = [int]$settings['port']
    if ($env:PORT) {
        $parsed = 0
        if (-not [int]::TryParse([string]$env:PORT, [ref]$parsed)) { Fail ('环境变量 PORT 不是有效数字: ' + $env:PORT) }
        $port = $parsed
    }
    if ($port -lt 1 -or $port -gt 65535) { Fail ('端口无效: ' + $port) }
    $script:Port = $port

    $hostName = [string]$settings['host']
    if (-not $hostName) { $hostName = '127.0.0.1' }
    if ($env:HOST) { $hostName = [string]$env:HOST }
    $script:HostAddr = $hostName
    if ($hostName -eq '0.0.0.0' -or $hostName -eq '::' -or $hostName -eq '*') {
        $script:ProbeHost = '127.0.0.1'
    } else {
        $script:ProbeHost = $hostName
    }
    $script:HostForBrowser = $script:ProbeHost

    $script:OpenBrowser = [bool]$settings['open_browser']
    $script:LogKeep = [int]$settings['log_keep']
    $script:LogDir = Join-Path $script:AppRoot 'logs'
    $script:PidPath = Join-Path $script:LogDir 'server.pid'

    if ($env:WORDVAULT_DB) { $db = [string]$env:WORDVAULT_DB }
    else { $db = 'data\wordvault.db' }
    $script:DbPath = Convert-ToFullPath $db $script:AppRoot

    if ($env:WORDVAULT_EXAM_DB) {
        $script:ExamDb = Convert-ToFullPath ([string]$env:WORDVAULT_EXAM_DB) $script:AppRoot
    } elseif ([string]$settings['exam_db']) {
        $script:ExamDb = Convert-ToFullPath ([string]$settings['exam_db']) $script:AppRoot
    } else {
        $script:ExamDb = ''
    }

    $audioRoot = [string]$settings['exam_audio_root']
    if ($audioRoot) {
        $script:AudioRoot = Convert-ToFullPath $audioRoot $script:AppRoot
    } elseif ($env:WORDVAULT_EXAM_AUDIO_ROOT) {
        $script:AudioRoot = [string]$env:WORDVAULT_EXAM_AUDIO_ROOT
    } else {
        $script:AudioRoot = ''
    }

    $script:LauncherPath = $PSCommandPath
}

# ---------------------------------------------------------------- 进程 / 端口 / 健康

function Get-ProcessInfo {
    param([int]$ProcessId)
    $p = $null
    try { $p = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + $ProcessId) -ErrorAction Stop } catch { $p = $null }
    if (-not $p -and (Get-Command Get-WmiObject -ErrorAction SilentlyContinue)) {
        try { $p = Get-WmiObject -Class Win32_Process -Filter ('ProcessId=' + $ProcessId) -ErrorAction Stop } catch { $p = $null }
    }
    if (-not $p) { return $null }
    return @{
        Id             = [int]$p.ProcessId
        Name           = [string]$p.Name
        CommandLine    = [string]$p.CommandLine
        ExecutablePath = [string]$p.ExecutablePath
    }
}

function Test-ProcessAlive {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return [bool]$p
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
    # 兜底：没有 NetTCPIP 模块时解析 netstat
    try {
        $lines = @(& netstat.exe -ano -p TCP 2>$null)
        foreach ($line in $lines) {
            if ($line -match ('[:.]' + $Port + '\s+\S+\s+LISTENING\s+(\d+)')) { return [int]$Matches[1] }
        }
    } catch { }
    return 0
}

function Get-Health {
    $url = (Get-BaseUrl $script:ProbeHost $script:Port) + '/api/health'
    try {
        $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
        if ([int]$resp.StatusCode -ne 200) { return $null }
        return ($resp.Content | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Test-HealthOwnsDb {
    param($Health)
    if (-not $Health) { return $false }
    if (-not $Health.ok) { return $false }
    if (-not $Health.db) { return $false }
    try {
        $a = [System.IO.Path]::GetFullPath([string]$Health.db)
        $b = [System.IO.Path]::GetFullPath($script:DbPath)
        return ($a -ieq $b)
    } catch { return $false }
}

function Test-ProjectServerProcess {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    $info = Get-ProcessInfo $ProcessId
    if (-not $info) { return $false }
    if ($info.Name -notmatch '^node(\.exe)?$') { return $false }
    $cmd = [string]$info.CommandLine
    if (-not $cmd) { return $false }
    $norm = $cmd.Replace('/', '\')
    $expected = (Join-Path $script:AppRoot 'server\src\index.js').Replace('/', '\')
    if ($norm.IndexOf($expected, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    # 相对路径启动（例如旧的 start.ps1，命令行里只有 src/index.js）：
    # 用 /api/health 返回的数据库路径交叉确认，避免误杀别的 Node 程序。
    if ($norm -match 'server\\src\\index\.js' -or $norm -match '(^|\s)src\\index\.js') {
        $health = Get-Health
        if ($health -and (Test-HealthOwnsDb $health)) { return $true }
    }
    return $false
}

# ---------------------------------------------------------------- pid 文件 / 日志

function Ensure-LogDir {
    if (-not (Test-Path -LiteralPath $script:LogDir)) {
        $null = New-Item -ItemType Directory -Path $script:LogDir -Force
    }
}

function Get-PidFromFile {
    if (-not (Test-Path -LiteralPath $script:PidPath)) { return 0 }
    try {
        $raw = (Get-Content -LiteralPath $script:PidPath -Raw -ErrorAction Stop).Trim()
        $n = 0
        if ([int]::TryParse($raw, [ref]$n) -and $n -gt 0) { return $n }
    } catch { }
    return 0
}

function Save-PidFile {
    param([int]$ProcessId)
    Ensure-LogDir
    [System.IO.File]::WriteAllText($script:PidPath, [string]$ProcessId)
}

function Remove-PidFile {
    if (Test-Path -LiteralPath $script:PidPath) {
        try { Remove-Item -LiteralPath $script:PidPath -Force -ErrorAction Stop } catch { }
    }
}

function Remove-OldLogs {
    param([int]$Keep)
    if ($Keep -lt 1) { $Keep = 10 }
    $outLogs = @(Get-ChildItem -LiteralPath $script:LogDir -Filter 'server-*.out.log' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
    if ($outLogs.Count -le $Keep) { return }
    $stale = $outLogs[$Keep..($outLogs.Count - 1)]
    foreach ($item in $stale) {
        $base = $item.FullName -replace '\.out\.log$', ''
        foreach ($candidate in @($item.FullName, ($base + '.err.log'))) {
            if (Test-Path -LiteralPath $candidate) {
                try { Remove-Item -LiteralPath $candidate -Force -ErrorAction Stop } catch { }
            }
        }
    }
}

function Show-LogTail {
    param([string]$Path, [int]$Lines = 15)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    Write-Host ('---- ' + [System.IO.Path]::GetFileName($Path) + ' 尾部 ----') -ForegroundColor DarkGray
    try {
        Get-Content -LiteralPath $Path -Tail $Lines -Encoding UTF8 -ErrorAction Stop | ForEach-Object { Write-Host ('  ' + $_) }
    } catch {
        Write-Host ('  （读取日志失败: ' + $_.Exception.Message + '）') -ForegroundColor Yellow
    }
}

# ---------------------------------------------------------------- Node 选择

function Test-NodeVersionOk {
    param([string]$VersionText)
    if ($VersionText -match '^v(\d+)\.(\d+)\.') {
        $major = [int]$Matches[1]
        $minor = [int]$Matches[2]
        if ($major -gt $script:MinNodeMajor) { return $true }
        if ($major -eq $script:MinNodeMajor -and $minor -ge $script:MinNodeMinor) { return $true }
    }
    return $false
}

function Get-NodeVersionText {
    param([string]$Exe)
    try {
        $out = @(& $Exe --version 2>$null)
        if ($LASTEXITCODE -ne 0) { return '' }
        return ([string]($out -join '')).Trim()
    } catch {
        return ''
    }
}

function Resolve-Node {
    $bundled = Join-Path $script:AppRoot 'runtime\node.exe'
    if (Test-Path -LiteralPath $bundled) {
        $ver = Get-NodeVersionText $bundled
        if (-not $ver) { Fail ('无法运行随包 Node: ' + $bundled + '（--version 失败）') }
        if (-not (Test-NodeVersionOk $ver)) { Fail ('随包 Node 版本过低: ' + $ver + '（需要 >= 22.5）') }
        return @{ Path = $bundled; Version = $ver; Source = 'runtime\node.exe' }
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd -or -not $cmd.Source) {
        Fail '未找到 Node.js：请安装 Node.js 22.5+ 并加入 PATH，或把 node.exe 放到 runtime\node.exe。'
    }
    $ver = Get-NodeVersionText $cmd.Source
    if (-not $ver) { Fail ('无法运行 PATH 中的 node: ' + $cmd.Source) }
    if (-not (Test-NodeVersionOk $ver)) { Fail ('PATH 中的 Node 版本过低: ' + $ver + '（node:sqlite 需要 >= 22.5）') }
    return @{ Path = $cmd.Source; Version = $ver; Source = 'PATH' }
}

# ---------------------------------------------------------------- 打开浏览器

function Open-Browser {
    $url = (Get-BaseUrl $script:HostForBrowser $script:Port) + '/'
    if ($NoBrowser) {
        Write-Host ('已跳过打开浏览器（-NoBrowser）：' + $url)
        return
    }
    if (-not $script:OpenBrowser) {
        Write-Host ('已按 settings.json 的 open_browser=false 跳过打开浏览器：' + $url)
        return
    }
    try {
        $null = Start-Process $url
        Write-Host ('已在浏览器打开：' + $url)
    } catch {
        Write-Host ('无法自动打开浏览器，请手动访问：' + $url) -ForegroundColor Yellow
    }
}

# ---------------------------------------------------------------- start

function Invoke-Start {
    Write-Banner
    Write-Host ('版本 ' + (Get-AppVersion) + '    根目录 ' + $script:AppRoot)
    $node = Resolve-Node
    Write-Host ('Node: ' + $node.Version + '  (' + $node.Source + ')')

    $indexJs = Join-Path $script:AppRoot 'server\src\index.js'
    if (-not (Test-Path -LiteralPath $indexJs)) { Fail ('缺少后端入口: ' + $indexJs) }
    if (-not (Test-Path -LiteralPath (Join-Path $script:AppRoot 'web\dist\index.html'))) {
        Write-Host '[提示] 未找到 web\dist（前端未构建），后端会以纯提示页运行。' -ForegroundColor Yellow
    }
    if (-not (Test-Path -LiteralPath $script:DbPath)) {
        Fail ('找不到数据库: ' + $script:DbPath + '。请先在源码目录运行 setup.ps1 与 scripts\run_pipeline.ps1 生成 data\wordvault.db，再复制到本包 data\；或使用带数据的本机自用包。')
    }

    # 已在运行？（pid 文件优先）
    $runningPid = Get-PidFromFile
    if ($runningPid -gt 0) {
        if ((Test-ProcessAlive $runningPid) -and (Test-ProjectServerProcess $runningPid)) {
            $health = Get-Health
            if ($health) {
                Write-Host ('已在运行（PID ' + $runningPid + '）：' + (Get-BaseUrl $script:HostForBrowser $script:Port) + '/') -ForegroundColor Green
                Open-Browser
                exit 0
            }
            Fail ('进程 ' + $runningPid + ' 存在但 /api/health 不通过。请先运行 Stop.bat，再重新 Start.bat。')
        }
        if (Test-ProcessAlive $runningPid) {
            Write-Host ('[提示] pid 文件中的进程 ' + $runningPid + ' 不是本项目 server，忽略并清理 pid 文件。') -ForegroundColor Yellow
        } else {
            Write-Host ('[提示] pid 文件已过期（进程 ' + $runningPid + ' 不存在），清理。') -ForegroundColor Yellow
        }
        Remove-PidFile
    }

    # 端口已被监听？
    $owner = Get-PortListener $script:Port
    if ($owner -gt 0) {
        if (Test-ProjectServerProcess $owner) {
            Save-PidFile $owner
            Write-Host ('已在运行（按端口识别，PID ' + $owner + '）：' + (Get-BaseUrl $script:HostForBrowser $script:Port) + '/') -ForegroundColor Green
            Open-Browser
            exit 0
        }
        Fail ('端口 ' + $script:Port + ' 已被其他程序占用（PID ' + $owner + '）。请修改 settings.json 的 port，或先结束该程序。')
    }

    Ensure-LogDir
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $outLog = Join-Path $script:LogDir ('server-' + $stamp + '.out.log')
    $errLog = Join-Path $script:LogDir ('server-' + $stamp + '.err.log')

    # 子进程继承以下环境变量；start.ps1 透传的 WORDVAULT_* 由 settings / 参数统一覆盖
    $env:WORDVAULT_DB = $script:DbPath
    if ($script:ExamDb) { $env:WORDVAULT_EXAM_DB = $script:ExamDb }
    $env:PORT = [string]$script:Port
    $env:HOST = $script:HostAddr
    if ($script:AudioRoot) { $env:WORDVAULT_EXAM_AUDIO_ROOT = $script:AudioRoot }

    Write-Host ('正在后台启动: ' + $node.Path + ' ' + $indexJs)
    $proc = Start-Process -FilePath $node.Path -ArgumentList ('"' + $indexJs + '"') `
        -WorkingDirectory $script:AppRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    Save-PidFile ([int]$proc.Id)
    Write-Host ('进程 PID ' + $proc.Id + '，等待健康检查（最多 ' + $script:HealthTimeoutSec + ' 秒）...')

    $deadline = (Get-Date).AddSeconds($script:HealthTimeoutSec)
    $health = $null
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        if ($proc.HasExited) { break }
        $health = Get-Health
        if ($health) { break }
    }

    if (-not $health) {
        $exited = $true
        try { $exited = $proc.HasExited } catch { $exited = $true }
        if (-not $exited) { try { $null = & taskkill.exe /PID $proc.Id /T /F 2>&1 } catch { } }
        Remove-PidFile
        Write-Host ''
        Write-Host '[失败] 服务未能在限定时间内通过 /api/health 健康检查。日志尾部：' -ForegroundColor Red
        Show-LogTail $outLog 15
        Show-LogTail $errLog 15
        Write-Host ('完整日志: ' + $outLog) -ForegroundColor Yellow
        if ($exited) {
            try { Write-Host ('进程已退出，退出码 ' + $proc.ExitCode) -ForegroundColor Red } catch { }
        }
        exit 1
    }

    Remove-OldLogs $script:LogKeep
    Write-Host ''
    Write-Host ('启动成功：' + (Get-BaseUrl $script:HostForBrowser $script:Port) + '/') -ForegroundColor Green
    Write-Host ('日志目录: ' + $script:LogDir + '    数据库: ' + $script:DbPath)
    Open-Browser
    exit 0
}

# ---------------------------------------------------------------- stop

function Stop-ServerProcess {
    param([int]$ProcessId)
    Write-Host ('正在结束进程 ' + $ProcessId + '（taskkill /T /F）...')
    try { $null = & taskkill.exe /PID $ProcessId /T /F 2>&1 } catch { }
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-ProcessAlive $ProcessId)) { break }
        Start-Sleep -Milliseconds 200
    }
    $released = $false
    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline) {
        if ((Get-PortListener $script:Port) -le 0) { $released = $true; break }
        Start-Sleep -Milliseconds 200
    }
    if (-not (Test-ProcessAlive $ProcessId)) {
        Write-Host ('进程 ' + $ProcessId + ' 已结束。') -ForegroundColor Green
    } else {
        Write-Host ('[警告] 进程 ' + $ProcessId + ' 仍在运行，请检查权限或手动结束。') -ForegroundColor Yellow
    }
    if ($released) {
        Write-Host ('端口 ' + $script:Port + ' 已释放。') -ForegroundColor Green
    } else {
        Write-Host ('[警告] 端口 ' + $script:Port + ' 仍在监听，请稍后重试或检查其他进程。') -ForegroundColor Yellow
    }
}

function Invoke-Stop {
    Write-Banner
    $stopped = $false
    $pidValue = Get-PidFromFile

    if ($pidValue -gt 0) {
        if ((Test-ProcessAlive $pidValue) -and (Test-ProjectServerProcess $pidValue)) {
            Stop-ServerProcess $pidValue
            $stopped = $true
        } else {
            if (Test-ProcessAlive $pidValue) {
                Write-Host ('[提示] pid 文件中的进程 ' + $pidValue + ' 不是本项目 server，未结束并清理 pid 文件。') -ForegroundColor Yellow
            } else {
                Write-Host ('[提示] pid 文件已过期（进程 ' + $pidValue + ' 不存在），清理。') -ForegroundColor Yellow
            }
            Remove-PidFile
        }
    }

    if (-not $stopped) {
        $owner = Get-PortListener $script:Port
        if ($owner -gt 0) {
            if (Test-ProjectServerProcess $owner) {
                Write-Host ('未找到有效 pid，但端口 ' + $script:Port + ' 的监听进程 ' + $owner + ' 命令行匹配本项目，按端口兜底结束。')
                Stop-ServerProcess $owner
                $stopped = $true
            } else {
                Fail ('端口 ' + $script:Port + ' 被其他程序占用（PID ' + $owner + '），不是本项目 server，未做结束。')
            }
        }
    }

    Remove-PidFile
    if (-not $stopped) {
        Write-Host 'WordVault 当前未运行。' -ForegroundColor Green
        exit 0
    }
    Write-Host 'WordVault 已关闭。' -ForegroundColor Green
    exit 0
}

# ---------------------------------------------------------------- status

function Invoke-Status {
    Write-Banner
    Write-Host ('版本: ' + (Get-AppVersion))
    Write-Host ('项目根: ' + $script:AppRoot)
    Write-Host ('配置文件: ' + (Join-Path $script:AppRoot 'settings.json'))

    $pidValue = Get-PidFromFile
    $owner = Get-PortListener $script:Port
    $health = Get-Health
    $running = $false
    if ($pidValue -gt 0 -and (Test-ProcessAlive $pidValue) -and (Test-ProjectServerProcess $pidValue)) { $running = $true }
    elseif ($owner -gt 0 -and (Test-ProjectServerProcess $owner)) { $running = $true }
    elseif ($health -and (Test-HealthOwnsDb $health)) { $running = $true }

    if ($running) {
        Write-Host '状态: 运行中' -ForegroundColor Green
    } else {
        Write-Host '状态: 未运行' -ForegroundColor Yellow
    }
    if ($pidValue -gt 0) {
        Write-Host ('PID: ' + $pidValue + '（logs\server.pid）')
    } else {
        Write-Host 'PID: 无（logs\server.pid 不存在或已失效）'
    }
    if ($owner -gt 0) {
        Write-Host ('端口: ' + $script:HostAddr + ':' + $script:Port + ' 正在监听（PID ' + $owner + '）')
        $info = Get-ProcessInfo $owner
        if ($info -and $info.CommandLine) { Write-Host ('  命令行: ' + $info.CommandLine) }
    } else {
        Write-Host ('端口: ' + $script:HostAddr + ':' + $script:Port + ' 未被监听')
    }
    if ($health) {
        $examState = 'unknown'
        if ($health.PSObject.Properties['examDb'] -and $health.examDb) {
            $examState = [string]$health.examDb.status
        }
        Write-Host ('健康: HTTP 200 ok（词条 ' + $health.words + '，examDb ' + $examState + '）')
        Write-Host ('  服务端数据库: ' + $health.db)
    } else {
        Write-Host '健康: /api/health 不可用' -ForegroundColor Yellow
    }
    if ($script:ExamDb) {
        $examExists = Test-Path -LiteralPath $script:ExamDb
        Write-Host ('题库: ' + $script:ExamDb + '（存在: ' + $examExists + '）')
    } else {
        Write-Host '题库: 未配置'
    }
    Write-Host ('音频根: ' + $(if ($script:AudioRoot) { $script:AudioRoot } else { '（沿用 exam.db 内 audio_root）' }))
    Write-Host ('数据库: ' + $script:DbPath + '（存在: ' + (Test-Path -LiteralPath $script:DbPath) + '）')
    Write-Host ('日志目录: ' + $script:LogDir + '（保留最近 ' + $script:LogKeep + ' 份）')
    if (Test-Path -LiteralPath $script:LogDir) {
        $latest = @(Get-ChildItem -LiteralPath $script:LogDir -Filter 'server-*.out.log' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1)
        if ($latest.Count -gt 0) { Write-Host ('最近日志: ' + $latest[0].FullName) }
    }
    $nodeInfo = '（未找到）'
    $bundled = Join-Path $script:AppRoot 'runtime\node.exe'
    if (Test-Path -LiteralPath $bundled) {
        $v = Get-NodeVersionText $bundled
        $nodeInfo = $bundled + ' ' + $v + '（runtime）'
    } else {
        $cmd = Get-Command node -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) {
            $v = Get-NodeVersionText $cmd.Source
            $nodeInfo = $cmd.Source + ' ' + $v + '（PATH）'
        }
    }
    Write-Host ('Node: ' + $nodeInfo)
    exit 0
}

# ---------------------------------------------------------------- 入口

try {
    $script:AppRoot = Resolve-AppRoot
    $script:Settings = Read-Settings
    Initialize-Config
    switch ($Action) {
        'start' { Invoke-Start }
        'stop' { Invoke-Stop }
        'status' { Invoke-Status }
        default { Fail ('未知操作: ' + $Action) }
    }
} catch {
    Write-Host ''
    Write-Host ('[异常] ' + $_.Exception.Message) -ForegroundColor Red
    if ($_.ScriptStackTrace) { Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray }
    exit 1
}
