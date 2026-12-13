<#
  词穹 WordVault —— 分发打包脚本（Windows PowerShell 5.1 兼容）

  用法示例：
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make_dist.ps1 -Version 0.5.0 -OutDir dist-package
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make_dist.ps1 -IncludeLocalData -Zip
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make_dist.ps1 -IncludeLocalData -Verify

  参数：
    -Version          版本号（默认读项目根 VERSION）
    -OutDir           输出目录（默认 dist-package，相对项目根）
    -NodeExe          随包 Node（默认 DSH 自带 node.exe）
    -WithAudio        复制听力音频（仅 -IncludeLocalData 时生效）
    -IncludeLocalData 复制本机 data\wordvault.db / exam.db（仅本机自用，禁止公开分发）
    -Zip              用 Compress-Archive 打 zip
    -Verify           结构校验；含数据包另做 start → health → stop 运行验证

  合规：默认不打包任何第三方数据（试题 / 解析 / 音频 / 本机词库）。源包许可不允许再分发
  试题与音频，因此严禁把 -IncludeLocalData 的产物上传或公开分发。
#>
[CmdletBinding()]
param(
    [string]$Version = '',
    [string]$OutDir = 'dist-package',
    [string]$NodeExe = 'C:\Users\35190\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe',
    [switch]$WithAudio,
    [switch]$IncludeLocalData,
    [switch]$Zip,
    [switch]$Verify
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root = Split-Path -Parent $PSScriptRoot

function Fail {
    param([string]$Message)
    Write-Host ''
    Write-Host ('[失败] ' + $Message) -ForegroundColor Red
    exit 1
}

function Write-Utf8File {
    param([string]$Path, [string]$Text, [bool]$Bom = $true)
    $encoding = New-Object System.Text.UTF8Encoding($Bom)
    [System.IO.File]::WriteAllText($Path, $Text, $encoding)
}

function Copy-Tree {
    param([string]$Source, [string]$Destination)
    if (-not (Test-Path -LiteralPath $Source)) { Fail ('缺少打包源: ' + $Source) }
    $parent = Split-Path -Parent $Destination
    if (-not (Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Path $parent -Force }
    Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
}

function Copy-DbSnapshot {
    param([string]$Source, [string]$Destination, [string]$NodePath)
    $tempJs = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-snapshot-' + [guid]::NewGuid().ToString('N') + '.cjs')
    $js = @'
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const src = process.argv[2], dst = process.argv[3];
if (fs.existsSync(dst)) fs.unlinkSync(dst);
const db = new DatabaseSync(src, { readOnly: true });
db.exec("VACUUM INTO '" + dst.replace(/'/g, "''") + "'");
console.log('snapshot ok -> ' + dst);
'@
    Write-Utf8File $tempJs $js $false
    try {
        $out = @(& $NodePath $tempJs $Source $Destination 2>&1)
        if ($LASTEXITCODE -ne 0) {
            Fail ('数据库快照失败: ' + $Source + ' -> ' + $Destination + '：' + ($out -join ' '))
        }
    } finally {
        Remove-Item -LiteralPath $tempJs -Force -ErrorAction SilentlyContinue
    }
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

function Wait-Health {
    param([int]$Port, [int]$TimeoutSec = 25)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $Port + '/api/health') -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
            if ([int]$resp.StatusCode -eq 200) { return ($resp.Content | ConvertFrom-Json) }
        } catch { }
        Start-Sleep -Milliseconds 500
    }
    return $null
}

# 注意：launcher 会后台留下 node 进程，node 会继承调用方的 stdout 句柄。
# 这里必须用 Start-Process（ShellExecute，不继承句柄）并只等 launcher 自身退出，
# 否则后台 node 会一直占着重定向文件句柄，调用方等 EOF 卡死。
function Invoke-ChildPowerShell {
    param([string[]]$Arguments, [switch]$Capture)
    if ($Capture) {
        $outFile = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-child-out-' + [guid]::NewGuid().ToString('N') + '.log')
        $errFile = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-child-err-' + [guid]::NewGuid().ToString('N') + '.log')
        try {
            $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $Arguments -PassThru -WindowStyle Hidden -RedirectStandardOutput $outFile -RedirectStandardError $errFile
            $null = $proc.WaitForExit()
            $text = ''
            try { $text = (Get-Content -LiteralPath $outFile -Raw -ErrorAction Stop) } catch { $text = '' }
            return @{ Code = [int]$proc.ExitCode; Output = [string]$text }
        } finally {
            Remove-Item -LiteralPath $outFile -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
        }
    }
    $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $Arguments -PassThru -WindowStyle Hidden
    $null = $proc.WaitForExit()
    return @{ Code = [int]$proc.ExitCode; Output = '' }
}

function Show-PackageLogs {
    param([string]$PackageRoot)
    $logsDir = Join-Path $PackageRoot 'logs'
    if (-not (Test-Path -LiteralPath $logsDir)) { return }
    $latest = @(Get-ChildItem -LiteralPath $logsDir -Filter 'server-*.log' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
    foreach ($item in ($latest | Select-Object -First 2)) {
        Write-Host ('---- ' + $item.Name + ' ----') -ForegroundColor DarkGray
        try { Get-Content -LiteralPath $item.FullName -Tail 20 -Encoding UTF8 | ForEach-Object { Write-Host ('  ' + $_) } } catch { }
    }
}

function Get-EntrySummary {
    param([string]$Path)
    $files = @(Get-ChildItem -LiteralPath $Path -Recurse -File -ErrorAction SilentlyContinue)
    $sum = 0
    if ($files.Count -gt 0) { $sum = ($files | Measure-Object -Property Length -Sum).Sum }
    return @{ Count = $files.Count; Bytes = [long]$sum }
}

function Get-SizeText {
    param([long]$Bytes)
    $mib = [math]::Round($Bytes / 1MB, 2)
    return ([string]$Bytes + ' B / ' + [string]$mib + ' MiB')
}

# ---------------------------------------------------------------- 结构校验

function Test-PackageStructure {
    param([string]$PackageDir, [bool]$ExpectData)
    $problems = New-Object System.Collections.ArrayList
    $required = @(
        'Start.bat', 'Stop.bat', 'Status.bat', 'settings.json', 'VERSION',
        'README-使用说明.txt', 'LICENSE',
        'runtime\node.exe', 'runtime\LICENSE-node.txt',
        'server\src\index.js', 'server\package.json', 'server\node_modules\express\package.json',
        'web\dist\index.html',
        'scripts\launcher.ps1', 'scripts\import_cetpractice.py',
        'docs\需求基线.md', 'docs\接续说明.md', 'docs\实现蓝图.md',
        'docs\实现说明与偏差记录.md', 'docs\题库导入报告.md',
        'data\README.txt'
    )
    foreach ($rel in $required) {
        if (-not (Test-Path -LiteralPath (Join-Path $PackageDir $rel))) { [void]$problems.Add('缺少: ' + $rel) }
    }
    if ($ExpectData) {
        if (-not (Test-Path -LiteralPath (Join-Path $PackageDir 'data\wordvault.db'))) { [void]$problems.Add('缺少: data\wordvault.db') }
    } else {
        $leaks = @(Get-ChildItem -LiteralPath $PackageDir -Recurse -File -ErrorAction SilentlyContinue | Where-Object {
            $_.Extension -in @('.db', '.db-wal', '.db-shm') -or $_.FullName -match '\\exam_audio\\'
        })
        if ($leaks.Count -gt 0) {
            $names = @($leaks | ForEach-Object { $_.Name })
            [void]$problems.Add('合规检查失败：无数据包不应包含第三方数据文件（' + ($names -join ', ') + '）')
        }
    }
    try {
        $null = (Get-Content -LiteralPath (Join-Path $PackageDir 'settings.json') -Raw -Encoding UTF8 | ConvertFrom-Json)
    } catch {
        [void]$problems.Add('settings.json 无法解析')
    }
    return @($problems)
}

# ---------------------------------------------------------------- 运行验证（仅含数据包）

function Test-PackageRuntime {
    param([string]$PackageDir)
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-dist-verify-' + [guid]::NewGuid().ToString('N'))
    $envPortBackup = $env:PORT
    $success = $false
    try {
        Write-Host ('[验证] 复制包到临时目录: ' + $tempRoot)
        Copy-Item -LiteralPath $PackageDir -Destination $tempRoot -Recurse -Force

        # 关掉自动开浏览器（临时副本，不改包本体）
        $settingsPath = Join-Path $tempRoot 'settings.json'
        $obj = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $obj.open_browser = $false
        Write-Utf8File $settingsPath (($obj | ConvertTo-Json -Depth 5) + "`r`n") $false

        $port = Get-FreePort
        $env:PORT = [string]$port
        $launcher = Join-Path $tempRoot 'scripts\launcher.ps1'
        Write-Host ('[验证] 使用端口 ' + $port + ' 启动 launcher ...')
        $startResult = Invoke-ChildPowerShell -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $launcher + '"'), '-Action', 'start', '-Root', ('"' + $tempRoot + '"'), '-NoBrowser')
        if ($startResult.Code -ne 0) {
            Write-Host '---- 包内日志尾部 ----' -ForegroundColor DarkGray
            Show-PackageLogs $tempRoot
            Fail ('打包验证失败：launcher start 退出码 ' + $startResult.Code)
        }
        $health = Wait-Health $port 25
        if (-not $health) { Fail '打包验证失败：/api/health 未在 25 秒内返回 200' }
        $words = [int]$health.words
        if ($words -le 0) { Fail ('打包验证失败：/api/health 返回词条数 ' + $words) }
        Write-Host ('[验证] health 200，词条 ' + $words + '，端口 ' + $port) -ForegroundColor Green

        $pidFile = Join-Path $tempRoot 'logs\server.pid'
        if (-not (Test-Path -LiteralPath $pidFile)) { Fail '打包验证失败：logs\server.pid 未生成' }
        $pidValue = [int]((Get-Content -LiteralPath $pidFile -Raw).Trim())

        $stopResult = Invoke-ChildPowerShell -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $launcher + '"'), '-Action', 'stop', '-Root', ('"' + $tempRoot + '"'))
        if ($stopResult.Code -ne 0) {
            Write-Host '---- 包内日志尾部 ----' -ForegroundColor DarkGray
            Show-PackageLogs $tempRoot
            Fail ('打包验证失败：launcher stop 退出码 ' + $stopResult.Code)
        }
        $listener = Get-PortListener $port
        if ($listener -gt 0) { Fail ('打包验证失败：stop 后端口 ' + $port + ' 仍被 PID ' + $listener + ' 监听') }
        if (Test-Path -LiteralPath $pidFile) { Fail '打包验证失败：stop 后 logs\server.pid 仍存在' }
        if (Get-Process -Id $pidValue -ErrorAction SilentlyContinue) { Fail ('打包验证失败：stop 后进程 ' + $pidValue + ' 仍存在') }
        Write-Host ('[验证] 端口已释放、进程已退出、pid 已清理') -ForegroundColor Green
        $success = $true
    } finally {
        if ($envPortBackup) { $env:PORT = $envPortBackup } else { Remove-Item Env:PORT -ErrorAction SilentlyContinue }
        if ($success) {
            Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
        } else {
            Write-Host ('[验证] 失败现场保留在: ' + $tempRoot) -ForegroundColor Yellow
        }
    }
}

# ---------------------------------------------------------------- 说明文件

function Get-DataReadmeText {
    param([bool]$HasData, [bool]$HasAudio)
    $lines = New-Object System.Collections.ArrayList
    [void]$lines.Add('data\ 目录说明')
    [void]$lines.Add('================================================================')
    if ($HasData) {
        [void]$lines.Add('⚠ 本包含第三方数据（' + $(if ($HasAudio) { 'wordvault.db / exam.db / exam_audio 听力音频' } else { 'wordvault.db / exam.db' }) + '），仅供本机自用，禁止公开分发。')
    } else {
        [void]$lines.Add('本包默认不包含任何第三方数据文件。')
    }
    [void]$lines.Add('')
    [void]$lines.Add('- wordvault.db：词库 + 学习状态（必需）。代码包不含，请按 README-使用说明.txt 第四节准备。')
    [void]$lines.Add('- exam.db：六级真题内容库（可选）。缺失时后端照常启动，/api/exam/* 返回 503。')
    [void]$lines.Add('- exam_audio\：听力音频（可选）。若随包附带，settings.json 的 exam_audio_root 指向 data/exam_audio。')
    [void]$lines.Add('')
    [void]$lines.Add('第三方数据的来源与许可见 docs\题库导入报告.md 与 docs\需求基线.md；')
    [void]$lines.Add('历年真题、解析与听力音频版权归原机构，源包不授予再分发许可。')
    [void]$lines.Add('含数据的包仅供本机自用，禁止公开分发。')
    return (($lines -join "`r`n") + "`r`n")
}

function Write-PortableSettings {
    param([string]$Path, $SettingsObject)
    $browser = 'false'
    if ([bool]$SettingsObject.open_browser) { $browser = 'true' }
    $json = @"
{
  "port": $([int]$SettingsObject.port),
  "host": "$([string]$SettingsObject.host)",
  "open_browser": $($browser),
  "exam_db": "$([string]$SettingsObject.exam_db)",
  "exam_audio_root": "$([string]$SettingsObject.exam_audio_root)",
  "log_keep": $([int]$SettingsObject.log_keep)
}
"@
    $json = $json -replace "`r`n", "`n" -replace "`n", "`r`n"
    Write-Utf8File $Path ($json + "`r`n") $false
}
function Get-UsageReadmeText {
    param([string]$VersionText, [bool]$HasData, [bool]$HasAudio)
    $lines = New-Object System.Collections.ArrayList
    [void]$lines.Add('词穹 WordVault v' + $VersionText + ' —— 使用说明（Windows x64 便携版）')
    [void]$lines.Add('================================================================')
    [void]$lines.Add('')
    if ($HasData) {
        [void]$lines.Add('⚠ 本包包含第三方数据，仅供本机自用，禁止公开分发、上传网盘或提交版本库。')
        [void]$lines.Add('  包含：data\wordvault.db、data\exam.db' + $(if ($HasAudio) { '、data\exam_audio 听力音频' } else { '' }))
        [void]$lines.Add('  历年真题、解析与听力音频版权归原考试机构，CET-Practice 源包不授予再分发许可。')
        [void]$lines.Add('')
    } else {
        [void]$lines.Add('本包为「代码包」：不含词库、真题库和音频，也不含 Node 之外的可执行依赖。')
        [void]$lines.Add('首次使用请按第四节自行准备 data\wordvault.db 与（可选的）data\exam.db。')
        [void]$lines.Add('')
    }
    [void]$lines.Add('一、启动与关闭（无需安装）')
    [void]$lines.Add('  1. 把整个目录解压到任意位置（不要放在需要管理员权限的目录）。')
    [void]$lines.Add('  2. 双击 Start.bat：后台启动本地服务，自动打开浏览器 http://127.0.0.1:8787/。')
    [void]$lines.Add('     首次启动会等待健康检查（最多 30 秒）；已运行时再双击只会再打开浏览器。')
    [void]$lines.Add('  3. 双击 Stop.bat 关闭；双击 Status.bat 查看状态、PID、端口、日志与版本。')
    [void]$lines.Add('  4. 程序只监听 127.0.0.1，不对外网开放；数据全在本机。')
    [void]$lines.Add('')
    [void]$lines.Add('二、配置（settings.json）')
    [void]$lines.Add('  {')
    [void]$lines.Add('    "port": 8787,                       本地端口')
    [void]$lines.Add('    "host": "127.0.0.1",                监听地址（一般不要改）')
    [void]$lines.Add('    "open_browser": true,              启动成功后是否自动开浏览器')
    [void]$lines.Add('    "exam_db": "data/exam.db",         题库路径（相对包根目录）')
    [void]$lines.Add('    "exam_audio_root": "",             音频根；为空则用 exam.db 内 audio_root')
    [void]$lines.Add('    "log_keep": 10                     保留最近多少份日志')
    [void]$lines.Add('  }')
    [void]$lines.Add('  相对路径都相对包根目录解析；改端口后地址变成 http://127.0.0.1:<port>/。')
    [void]$lines.Add('')
    [void]$lines.Add('三、目录结构')
    [void]$lines.Add('  Start.bat / Stop.bat / Status.bat   双击入口')
    [void]$lines.Add('  settings.json / VERSION             配置与版本')
    [void]$lines.Add('  runtime\node.exe                    随包 Node（>= 22.5，运行后端所需）')
    [void]$lines.Add('  server\src + server\node_modules    后端（Express + Node 内置 sqlite）')
    [void]$lines.Add('  web\dist                            已构建的前端静态文件')
    [void]$lines.Add('  scripts\launcher.ps1                启动/关闭/状态逻辑')
    [void]$lines.Add('  scripts\import_cetpractice.py       题库导入脚本（备用）')
    [void]$lines.Add('  docs\                               需求、接续、蓝图、实现说明、题库导入报告')
    [void]$lines.Add('  logs\                               运行日志（自动创建）')
    [void]$lines.Add('  data\                               数据目录（见 data\README.txt）')
    [void]$lines.Add('')
    [void]$lines.Add('四、数据准备（代码包必读）')
    [void]$lines.Add('  代码包不包含 data\wordvault.db（词库 + 学习状态）。任选一种方式：')
    [void]$lines.Add('  A. 在源码仓库执行：')
    [void]$lines.Add('       powershell -ExecutionPolicy Bypass -File setup.ps1')
    [void]$lines.Add('       powershell -ExecutionPolicy Bypass -File scripts\run_pipeline.ps1')
    [void]$lines.Add('     然后把生成的 data\wordvault.db 复制到本包 data\ 下。')
    [void]$lines.Add('  B. 直接使用带数据的自用包（本机生成，不对外分发）。')
    [void]$lines.Add('')
    [void]$lines.Add('  题库（可选）：自备 CET-Practice v1.5.0 Windows-x64-WithAudio 并解压，执行')
    [void]$lines.Add('       python scripts\import_cetpractice.py --source "<CET-Practice>\data\cet6.db" --out "<本包>\data\exam.db"')
    [void]$lines.Add('     只导入六级 76 套；缺题库时后端照常启动，刷题接口返回 503，其余功能正常。')
    [void]$lines.Add('  听力音频：exam.db 里 audio_root 记录导入时 CET-Practice 的 resources 目录；')
    [void]$lines.Add('     也可以把音频放进本包 data\exam_audio，并把 settings.json 的 exam_audio_root 设为 "data/exam_audio"。')
    [void]$lines.Add('')
    [void]$lines.Add('五、日志与排错')
    [void]$lines.Add('  logs\server-<时间>.out.log / .err.log  后端输出（每次启动一份，保留最近 N 份）')
    [void]$lines.Add('  logs\server.pid                        当前后台进程 PID')
    [void]$lines.Add('  · 浏览器没弹出：手动打开 http://127.0.0.1:8787/ ；')
    [void]$lines.Add('  · 端口被占用：改 settings.json 的 port，或先关闭占用该端口的程序；')
    [void]$lines.Add('  · 启动失败：Start.bat 会显示日志尾部；也可看 logs\ 下最新日志；')
    [void]$lines.Add('  · 找不到数据库：按第四节准备 data\wordvault.db；')
    [void]$lines.Add('  · Node 版本：随包 runtime\node.exe 已满足要求（>= 22.5），无需另装。')
    [void]$lines.Add('  · 手动命令：')
    [void]$lines.Add('      powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launcher.ps1 -Action start')
    [void]$lines.Add('      powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launcher.ps1 -Action stop')
    [void]$lines.Add('')
    [void]$lines.Add('六、许可与数据边界')
    [void]$lines.Add('  · 本项目代码为 MIT（见 LICENSE）；随包 Node.js 许可见 runtime\LICENSE-node.txt。')
    [void]$lines.Add('  · ECDICT / WordNet / Tatoeba / MorphoLex / 真题语料等第三方数据各有许可，不适用 MIT；')
    [void]$lines.Add('    其中历年真题、解析、听力音频版权归原考试机构，不可再分发。')
    [void]$lines.Add('  · 默认代码包不含上述任何数据；带数据的包仅供本机自用，禁止公开分发。')
    [void]$lines.Add('')
    [void]$lines.Add('七、已知提示')
    [void]$lines.Add('  · 从网上下载/解压的 exe 可能触发 Windows SmartScreen，选择「更多信息 → 仍要运行」。')
    [void]$lines.Add('  · 若首次启动出现 Windows 防火墙询问：程序只监听 127.0.0.1，可点「取消」，不影响使用。')
    return (($lines -join "`r`n") + "`r`n")
}

# ================================================================ 主流程

try {
    Write-Host '=== 词穹 WordVault 分发打包 ===' -ForegroundColor Cyan
    Write-Host ('项目根: ' + $Root)

    # ---- 版本
    if (-not $Version) {
        $versionFile = Join-Path $Root 'VERSION'
        if (Test-Path -LiteralPath $versionFile) {
            $Version = (Get-Content -LiteralPath $versionFile -Raw -Encoding UTF8).Trim()
        }
    }
    if (-not $Version) { Fail '未指定 -Version，且项目根 VERSION 文件不存在或为空。' }
    if ($Version -notmatch '^[0-9A-Za-z][0-9A-Za-z._-]*$') { Fail ('版本号格式不合法: ' + $Version) }

    # ---- 参数规整
    if ($WithAudio -and -not $IncludeLocalData) {
        Write-Host '[警告] -WithAudio 仅在 -IncludeLocalData 时生效；本次已忽略。' -ForegroundColor Yellow
        $WithAudio = $false
    }

    $outDirFull = $OutDir
    if (-not [System.IO.Path]::IsPathRooted($outDirFull)) { $outDirFull = Join-Path $Root $outDirFull }
    $outDirFull = [System.IO.Path]::GetFullPath($outDirFull)

    $suffix = ''
    if ($IncludeLocalData) { $suffix = $suffix + '-WithData' }
    if ($WithAudio) { $suffix = $suffix + '-WithAudio' }
    $packageName = 'WordVault-v' + $Version + '-Windows-x64' + $suffix
    $packageDir = Join-Path $outDirFull $packageName

    Write-Host ('版本: ' + $Version + '    输出目录: ' + $outDirFull)
    Write-Host ('包名: ' + $packageName)

    # ---- 依赖检查（在任何删除动作之前）
    $required = @(
        'Start.bat', 'Stop.bat', 'Status.bat', 'settings.json', 'VERSION', 'LICENSE',
        'scripts\launcher.ps1', 'server\src\index.js', 'server\package.json',
        'web\dist\index.html', 'scripts\import_cetpractice.py'
    )
    foreach ($rel in $required) {
        if (-not (Test-Path -LiteralPath (Join-Path $Root $rel))) { Fail ('缺少打包所需文件: ' + $rel) }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Root 'server\node_modules\express'))) {
        Fail 'server\node_modules 不完整（缺 express），请先在 server/ 运行 npm install。'
    }
    if (-not (Test-Path -LiteralPath $NodeExe)) {
        Fail ('找不到 NodeExe: ' + $NodeExe + '。可用 -NodeExe 指定 node.exe 路径。')
    }

    # ---- 清理并创建目标目录
    if (Test-Path -LiteralPath $packageDir) { Remove-Item -LiteralPath $packageDir -Recurse -Force }
    if (-not (Test-Path -LiteralPath $outDirFull)) { $null = New-Item -ItemType Directory -Path $outDirFull -Force }
    $null = New-Item -ItemType Directory -Path $packageDir -Force

    # ---- 1. 程序文件
    Write-Host '=== [1/6] 复制程序文件 ===' -ForegroundColor Cyan
    foreach ($name in @('Start.bat', 'Stop.bat', 'Status.bat', 'settings.json', 'VERSION', 'LICENSE')) {
        Copy-Item -LiteralPath (Join-Path $Root $name) -Destination (Join-Path $packageDir $name) -Force
    }
    Copy-Tree (Join-Path $Root 'server\src') (Join-Path $packageDir 'server\src')
    Copy-Item -LiteralPath (Join-Path $Root 'server\package.json') -Destination (Join-Path $packageDir 'server\package.json') -Force
    Copy-Tree (Join-Path $Root 'server\node_modules') (Join-Path $packageDir 'server\node_modules')
    Copy-Tree (Join-Path $Root 'web\dist') (Join-Path $packageDir 'web\dist')
    $scriptsDir = Join-Path $packageDir 'scripts'
    $null = New-Item -ItemType Directory -Path $scriptsDir -Force
    Copy-Item -LiteralPath (Join-Path $Root 'scripts\launcher.ps1') -Destination (Join-Path $scriptsDir 'launcher.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $Root 'scripts\import_cetpractice.py') -Destination (Join-Path $scriptsDir 'import_cetpractice.py') -Force

    # ---- docs
    $docsDir = Join-Path $packageDir 'docs'
    $null = New-Item -ItemType Directory -Path $docsDir -Force
    $docNames = @('需求基线.md', '接续说明.md', '实现蓝图.md', '实现说明与偏差记录.md', '题库导入报告.md')
    foreach ($docName in $docNames) {
        $srcDoc = Join-Path $Root ('docs\' + $docName)
        if (Test-Path -LiteralPath $srcDoc) {
            Copy-Item -LiteralPath $srcDoc -Destination (Join-Path $docsDir $docName) -Force
        } else {
            Write-Host ('[警告] 缺少文档: ' + $docName) -ForegroundColor Yellow
        }
    }
    $launcherDoc = Join-Path $Root 'docs\分发与启动.md'
    if (Test-Path -LiteralPath $launcherDoc) { Copy-Item -LiteralPath $launcherDoc -Destination (Join-Path $docsDir '分发与启动.md') -Force }

    # ---- runtime
    Write-Host '=== [2/6] 复制随包 Node ===' -ForegroundColor Cyan
    $runtimeDir = Join-Path $packageDir 'runtime'
    $null = New-Item -ItemType Directory -Path $runtimeDir -Force
    Copy-Item -LiteralPath $NodeExe -Destination (Join-Path $runtimeDir 'node.exe') -Force
    $licenseCandidates = @(
        (Join-Path (Split-Path -Parent $NodeExe) 'LICENSE'),
        (Join-Path (Split-Path -Parent (Split-Path -Parent $NodeExe)) 'LICENSE'),
        (Join-Path (Split-Path -Parent (Split-Path -Parent $NodeExe)) 'LICENSE.txt')
    )
    $licenseSource = ''
    foreach ($candidate in $licenseCandidates) {
        if (Test-Path -LiteralPath $candidate) { $licenseSource = $candidate; break }
    }
    if ($licenseSource) {
        Copy-Item -LiteralPath $licenseSource -Destination (Join-Path $runtimeDir 'LICENSE-node.txt') -Force
    } else {
        Write-Utf8File (Join-Path $runtimeDir 'LICENSE-node.txt') ("Node.js 以 MIT 等许可见 https://nodejs.org/en/about/previous-releases 与 https://github.com/nodejs/node/blob/main/LICENSE`r`n") $true
        Write-Host '[警告] 未找到 Node 的 LICENSE 原文，已写入说明文件。' -ForegroundColor Yellow
    }
    $nodeSize = (Get-Item -LiteralPath (Join-Path $runtimeDir 'node.exe')).Length
    Write-Host ('runtime\node.exe = ' + [math]::Round($nodeSize / 1MB, 2) + ' MiB')

    # ---- data 目录
    $dataDir = Join-Path $packageDir 'data'
    $null = New-Item -ItemType Directory -Path $dataDir -Force
    Write-Utf8File (Join-Path $dataDir 'README.txt') (Get-DataReadmeText -HasData ([bool]$IncludeLocalData) -HasAudio ([bool]$WithAudio)) $true

    # ---- 3. 本机数据（可选）
    $settingsObj = $null
    $settingsSrc = Join-Path $Root 'settings.json'
    if (Test-Path -LiteralPath $settingsSrc) {
        try { $settingsObj = (Get-Content -LiteralPath $settingsSrc -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { Fail ('根目录 settings.json 无法解析: ' + $_.Exception.Message) }
    }
    if (-not $settingsObj) {
        $settingsObj = [pscustomobject]@{ port = 8787; host = '127.0.0.1'; open_browser = $true; exam_db = 'data/exam.db'; exam_audio_root = ''; log_keep = 10 }
    }

    if ($IncludeLocalData) {
        Write-Host '=== [3/6] 复制本机数据（仅限本机自用）===' -ForegroundColor Cyan
        Write-Host '⚠ 警告：将打包 data\wordvault.db / exam.db。源包许可不允许再分发试题/解析/音频，' -ForegroundColor Red
        Write-Host '   该包只能本机自用，禁止上传、分享或提交版本库。' -ForegroundColor Red
        $wvDb = Join-Path $Root 'data\wordvault.db'
        if (-not (Test-Path -LiteralPath $wvDb)) { Fail '找不到 data\wordvault.db，无法使用 -IncludeLocalData。' }
        Copy-DbSnapshot $wvDb (Join-Path $dataDir 'wordvault.db') $NodeExe
        Write-Host ('  data\wordvault.db  ' + [math]::Round((Get-Item -LiteralPath (Join-Path $dataDir 'wordvault.db')).Length / 1MB, 2) + ' MiB')
        $examDb = Join-Path $Root 'data\exam.db'
        if (Test-Path -LiteralPath $examDb) {
            Copy-DbSnapshot $examDb (Join-Path $dataDir 'exam.db') $NodeExe
            Write-Host ('  data\exam.db       ' + [math]::Round((Get-Item -LiteralPath (Join-Path $dataDir 'exam.db')).Length / 1MB, 2) + ' MiB')
        } else {
            Write-Host '  [警告] 未找到 data\exam.db，包内将没有题库（刷题接口 503）。' -ForegroundColor Yellow
        }
    } else {
        Write-Host '=== [3/6] 跳过本机数据（合规默认：不含第三方数据）===' -ForegroundColor Cyan
    }

    # ---- 4. 音频（可选）
    if ($WithAudio) {
        Write-Host '=== [4/6] 复制听力音频（仅限本机自用）===' -ForegroundColor Cyan
        $examDbSrc = Join-Path $Root 'data\exam.db'
        if (-not (Test-Path -LiteralPath $examDbSrc)) { Fail '-WithAudio 需要 data\exam.db 读取音频清单。' }
        $metaFile = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-audio-' + [guid]::NewGuid().ToString('N') + '.json')
        $audioJs = Join-Path ([System.IO.Path]::GetTempPath()) ('wv-audio-' + [guid]::NewGuid().ToString('N') + '.cjs')
        $audioCode = @'
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const meta = {};
for (const r of db.prepare('SELECT key, value FROM exam_meta').all()) meta[r.key] = r.value;
const papers = db.prepare("SELECT paper_key, audio_path FROM exam_papers WHERE audio_path IS NOT NULL AND audio_path <> ''").all();
fs.writeFileSync(process.argv[3], JSON.stringify({ audio_root: meta.audio_root || '', papers: papers }, null, 1), 'utf8');
'@
        Write-Utf8File $audioJs $audioCode $false
        try {
            $null = @(& $NodeExe $audioJs $examDbSrc $metaFile 2>&1)
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $metaFile)) { Fail '读取 exam.db 音频清单失败。' }
            $audioMeta = Get-Content -LiteralPath $metaFile -Raw -Encoding UTF8 | ConvertFrom-Json
        } finally {
            Remove-Item -LiteralPath $audioJs -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $metaFile -Force -ErrorAction SilentlyContinue
        }
        $audioRootSrc = [string]$audioMeta.audio_root
        if (-not $audioRootSrc) { Fail 'exam.db 的 exam_meta 缺少 audio_root，无法复制音频。请重跑题库导入或手动复制。' }
        if (-not (Test-Path -LiteralPath $audioRootSrc)) { Fail ('音频根目录不存在: ' + $audioRootSrc) }
        $audioDst = Join-Path $dataDir 'exam_audio'
        $null = New-Item -ItemType Directory -Path $audioDst -Force
        $copied = 0
        $copiedBytes = 0
        $missing = New-Object System.Collections.ArrayList
        foreach ($paper in @($audioMeta.papers)) {
            $rel = ([string]$paper.audio_path).Replace('/', '\')
            $srcFile = Join-Path $audioRootSrc $rel
            $dstFile = Join-Path $audioDst $rel
            if (Test-Path -LiteralPath $srcFile) {
                $dstParent = Split-Path -Parent $dstFile
                if (-not (Test-Path -LiteralPath $dstParent)) { $null = New-Item -ItemType Directory -Path $dstParent -Force }
                Copy-Item -LiteralPath $srcFile -Destination $dstFile -Force
                $copied = $copied + 1
                $copiedBytes = $copiedBytes + (Get-Item -LiteralPath $dstFile).Length
            } else {
                [void]$missing.Add($rel)
            }
        }
        Write-Host ('  已复制音频 ' + $copied + ' 个，共 ' + [math]::Round($copiedBytes / 1MB, 1) + ' MiB')
        if ($missing.Count -gt 0) {
            Write-Host ('  [警告] 缺失 ' + $missing.Count + ' 个音频文件（exam.db 记录与磁盘不一致）: ' + (($missing | Select-Object -First 5) -join '; ')) -ForegroundColor Yellow
        }
        if ($settingsObj.PSObject.Properties['exam_audio_root']) { $settingsObj.exam_audio_root = 'data/exam_audio' } else { $settingsObj | Add-Member -NotePropertyName exam_audio_root -NotePropertyValue 'data/exam_audio' -Force }
        Write-Host '  settings.json 已设置 exam_audio_root = data/exam_audio' -ForegroundColor Yellow
    } else {
        Write-Host '=== [4/6] 不包含音频 ===' -ForegroundColor Cyan
        if ($settingsObj.PSObject.Properties['exam_audio_root']) { $settingsObj.exam_audio_root = '' } else { $settingsObj | Add-Member -NotePropertyName exam_audio_root -NotePropertyValue '' -Force }
    }

    # ---- 5. settings + 说明文件
    Write-Host '=== [5/6] 生成 settings.json 与使用说明 ===' -ForegroundColor Cyan
    Write-PortableSettings (Join-Path $packageDir 'settings.json') $settingsObj
    $usageText = Get-UsageReadmeText -VersionText $Version -HasData ([bool]$IncludeLocalData) -HasAudio ([bool]$WithAudio)
    Write-Utf8File (Join-Path $packageDir 'README-使用说明.txt') $usageText $true

    # ---- 合规提醒
    Write-Host ''
    if ($IncludeLocalData) {
        Write-Host '################################################################' -ForegroundColor Red
        $dataDescription = 'wordvault.db / exam.db'
        if ($WithAudio) { $dataDescription = $dataDescription + ' / exam_audio 听力音频' }
        Write-Host ('# 本包包含第三方数据（' + $dataDescription + '），仅供本机自用，禁止公开分发！') -ForegroundColor Red
        Write-Host '################################################################' -ForegroundColor Red
    } else {
        Write-Host '合规：本包不含任何第三方数据（无 wordvault.db / exam.db / 音频）。' -ForegroundColor Green
    }

    # ---- 6. 校验 / 打包
    if ($Verify) {
        Write-Host ''
        Write-Host '=== [6/6] 校验 ===' -ForegroundColor Cyan
        $problems = Test-PackageStructure -PackageDir $packageDir -ExpectData ([bool]$IncludeLocalData)
        if ($problems.Count -gt 0) {
            foreach ($problem in $problems) { Write-Host ('  [FAIL] ' + $problem) -ForegroundColor Red }
            Fail ('结构校验未通过（' + $problems.Count + ' 项）。')
        }
        Write-Host '  [PASS] 结构校验（入口、runtime、server、web/dist、scripts、docs、data/README）' -ForegroundColor Green
        if ($IncludeLocalData) {
            Test-PackageRuntime -PackageDir $packageDir
            Write-Host '  [PASS] 运行验证（start → health 200 → stop → 端口释放/进程消失/pid 清理）' -ForegroundColor Green
        } else {
            Write-Host '  [SKIP] 运行验证：无数据包只做结构校验（运行需 -IncludeLocalData）' -ForegroundColor Yellow
        }
    } else {
        Write-Host ''
        Write-Host '=== [6/6] 跳过校验（未指定 -Verify）===' -ForegroundColor DarkGray
    }

    if ($Zip) {
        Write-Host ''
        Write-Host '=== 打包 zip（Compress-Archive）===' -ForegroundColor Cyan
        $zipPath = Join-Path $outDirFull ($packageName + '.zip')
        if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
        $zipStart = Get-Date
        Compress-Archive -Path (Join-Path $packageDir '*') -DestinationPath $zipPath -CompressionLevel Optimal -Force
        $zipSize = (Get-Item -LiteralPath $zipPath).Length
        Write-Host ('zip: ' + $zipPath + '  ' + (Get-SizeText $zipSize) + '  (' + [math]::Round(((Get-Date) - $zipStart).TotalSeconds, 1) + ' 秒)')
    }

    # ---- 汇总
    $summary = Get-EntrySummary $packageDir
    Write-Host ''
    Write-Host '=== 打包完成 ===' -ForegroundColor Green
    Write-Host ('包目录 : ' + $packageDir)
    Write-Host ('版本   : ' + $Version)
    Write-Host ('文件数 : ' + $summary.Count)
    Write-Host ('大小   : ' + (Get-SizeText $summary.Bytes))
    Write-Host ('Node   : runtime\node.exe ' + [math]::Round($nodeSize / 1MB, 2) + ' MiB')
    if ($Zip) { Write-Host ('zip    : ' + (Join-Path $outDirFull ($packageName + '.zip'))) }
    Write-Host ''
    Write-Host '提示：默认代码包不含第三方数据；含数据包禁止公开分发（README-使用说明.txt 已注明）。'
    exit 0
} catch {
    Write-Host ''
    Write-Host ('[异常] ' + $_.Exception.Message) -ForegroundColor Red
    if ($_.ScriptStackTrace) { Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray }
    exit 1
}
