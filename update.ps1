# SayScript - jednorazowy aktualizator ISTNIEJACEJ instalacji (Windows, PowerShell 5.1+).
#
# Dla instalacji sprzed wbudowanej aktualizacji w aplikacji: podnosi ja do najnowszej wersji
# z GitHuba W TYM SAMYM FOLDERZE (identyfikator rozszerzenia w Chrome zalezy od sciezki folderu,
# wiec nic nie przenosimy - Twoje skrypty i ustawienia zostaja). Potem aktualizacje robisz juz
# przyciskiem w panelu SayScript.
#
# Uzycie (zwykle wystarczy dwuklik na Update-SayScript.bat):
#   powershell -ExecutionPolicy Bypass -File update.ps1
#   ... -Dir "C:\sciezka\do\SayScript"   # wskaz folder instalacji (z extension\ i server\)
#   ... -NoRestart                        # nie restartuj serwera
#   ... -Repo wlasciciel/repo             # inne repozytorium (domyslnie saymonn37/SayScript)
#   ... -Branch main                      # inna galaz (domyslnie main)
#   ... -Yes                              # nie pytaj o potwierdzenie
#
# Folder instalacji (gdy nie podano -Dir), w kolejnosci:
#   1. dzialajacy serwer (php.exe z server\server.php w wierszu polecen),
#   2. autostart (Startup\SayScript-server.vbs -> runtime\run-server.cmd),
#   3. %LOCALAPPDATA%\SayScript.
# Gdy dziala WIELE serwerow z roznych folderow: kopie z gita (.git) sa pomijane, jesli jest zwykla
# instalacja; jesli nadal zostaje wiecej niz jeden - skrypt je wypisze i konczy z bledem (podaj -Dir,
# takze przy -Yes; nigdy nie zgadujemy, ktory folder zmienic).
# Nie wymaga uprawnien administratora. Nie dotyka zadnych tokenow ani hasel.
param(
    [string]$Dir = '',
    [switch]$NoRestart,
    [string]$Repo = 'saymonn37/SayScript',
    [string]$Branch = 'main',
    [switch]$Yes
)
$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

function Step($n, $t) { Write-Host ''; Write-Host "[$n] $t" -ForegroundColor Green }
function Ok($t)       { Write-Host "  OK  $t" -ForegroundColor Green }
function Warn($t)     { Write-Host "  !   $t" -ForegroundColor Yellow }
function Die($t)      { Write-Host "  BLAD: $t" -ForegroundColor Red; exit 1 }

if ($Repo -notmatch '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' -or $Repo.Contains('..')) { Die "Nieprawidlowa nazwa repozytorium: $Repo (oczekiwano: wlasciciel/repo)" }
if ($Branch -notmatch '^[A-Za-z0-9_./-]{1,100}$' -or $Branch.Contains('..')) { Die "Nieprawidlowa nazwa galezi: $Branch" }

Write-Host '================================================'
Write-Host '  SayScript - aktualizacja istniejacej instalacji'
Write-Host '================================================'

function Test-IsRoot($p) {
    if (-not $p) { return $false }
    return ((Test-Path -LiteralPath (Join-Path $p 'extension\manifest.json')) -and (Test-Path -LiteralPath (Join-Path $p 'server\server.php')))
}
function Test-IsGit($p) { Test-Path -LiteralPath (Join-Path $p '.git') }
function Get-Canon($p) { try { (Resolve-Path -LiteralPath $p -ErrorAction Stop).ProviderPath.TrimEnd('\') } catch { $p.TrimEnd('\') } }
function Get-RootFromCmdline($cl) {
    if (-not $cl) { return $null }
    $m = [regex]::Match($cl, '"([^"]+?)[\\/]server[\\/]server\.php"')
    if (-not $m.Success) { $m = [regex]::Match($cl, '(\S+?)[\\/]server[\\/]server\.php') }
    if ($m.Success) { return $m.Groups[1].Value }
    return $null
}

# ------------------------------------------------------------------ 1. szukanie instalacji
Step '1/5' 'Szukam instalacji SayScript'
$running = @()    # dzialajace serwery: @{Root; Php; Pid}
try {
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='php.exe'" -ErrorAction Stop)) {
        $r = Get-RootFromCmdline $p.CommandLine
        if ($r -and (Test-IsRoot $r)) {
            $r = Get-Canon $r
            if (-not ($running | Where-Object { $_.Root -eq $r })) { $running += @{ Root = $r; Php = $p.ExecutablePath; Pid = $p.ProcessId } }
        }
    }
} catch {}

$Startup    = [Environment]::GetFolderPath('Startup')
$StartupVbs = Join-Path $Startup 'SayScript-server.vbs'
$svcRoot = $null
if (Test-Path -LiteralPath $StartupVbs) {
    $m = [regex]::Match((Get-Content -LiteralPath $StartupVbs -Raw), '([A-Za-z]:[^"]*?)[\\/]runtime[\\/]run-server\.cmd')
    if ($m.Success -and (Test-IsRoot $m.Groups[1].Value)) { $svcRoot = Get-Canon $m.Groups[1].Value }
}

$Root = $null; $Why = ''
if ($Dir) {
    if (-not (Test-Path -LiteralPath $Dir)) { Die "Folder nie istnieje: $Dir" }
    $Root = Get-Canon $Dir
    if (-not (Test-IsRoot $Root)) { Die "To nie wyglada na instalacje SayScript (brak extension\manifest.json lub server\server.php): $Root" }
    $Why = 'podany przez -Dir'
} else {
    $cand = @($running | Where-Object { -not (Test-IsGit $_.Root) } | ForEach-Object { $_.Root })
    if ($cand.Count -eq 0) { $cand = @($running | ForEach-Object { $_.Root }) }
    if ($cand.Count -gt 1) {
        Write-Host '  Dziala kilka serwerow SayScript:' -ForegroundColor Yellow
        $cand | ForEach-Object { Write-Host "    - $_" }
        Die 'Nie zgaduje, ktory zaktualizowac. Uruchom ponownie z -Dir SCIEZKA.'
    } elseif ($cand.Count -eq 1) {
        $Root = $cand[0]; $Why = 'dzialajacy serwer'
        if ($running.Count -gt 1) { $Why = 'dzialajacy serwer (pominieto kopie z gita - wskaz je przez -Dir, jesli chodzilo o nie)' }
    } elseif ($svcRoot) {
        $Root = $svcRoot; $Why = 'autostart Windows (serwer teraz nie dziala)'
    } else {
        $def = Join-Path $env:LOCALAPPDATA 'SayScript'
        if (Test-IsRoot $def) { $Root = Get-Canon $def; $Why = 'katalog domyslny' }
    }
    if (-not $Root) { Die 'Nie znalazlem instalacji SayScript. Podaj folder: update.ps1 -Dir SCIEZKA (folder z extension\ i server\).' }
}
Ok "Instalacja: $Root ($Why)"
if (Test-IsGit $Root) { Ok "Tryb: kopia z gita - zostanie wykonane 'git pull --ff-only'." }

# PHP: przenosne z runtime\php, potem z dzialajacego procesu tego folderu, na koncu php z PATH
function Test-PhpOk($exe) {
    if (-not $exe) { return $false }
    try { & $exe -r 'exit(version_compare(PHP_VERSION,''8.1.0'',''>='')?0:1);' 2>&1 | Out-Null; return ($LASTEXITCODE -eq 0) } catch { return $false }
}
$phpCands = @()
$phpCands += (Join-Path $Root 'runtime\php\php.exe')
foreach ($r in $running) { if ($r.Root -eq $Root -and $r.Php) { $phpCands += $r.Php } }
$g = Get-Command php.exe -ErrorAction SilentlyContinue
if ($g) { $phpCands += $g.Source }
$Php = $null
foreach ($c in $phpCands) { if ((Test-Path -LiteralPath $c) -and (Test-PhpOk $c)) { $Php = $c; break } }
if (-not $Php) { Die 'Nie znalazlem PHP 8.1 lub nowszego (ani w runtime\php, ani w PATH). Uruchom ponownie Install-SayScript.bat - doinstaluje PHP.' }
$phpVer = (& $Php -r 'echo PHP_VERSION;')
Ok "PHP $phpVer ($Php)"

# ------------------------------------------------------------------ 2. najnowszy commit
Step '2/5' "Sprawdzam najnowsza wersje na GitHubie ($Repo, galaz $Branch)"
$sha = ''
try {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri "https://api.github.com/repos/$Repo/commits/$Branch" `
        -Headers @{ Accept = 'application/vnd.github.sha'; 'User-Agent' = 'SayScript-updater' } -TimeoutSec 60
    $c = $resp.Content
    if ($c -is [byte[]]) { $c = [Text.Encoding]::ASCII.GetString($c) }
    $sha = ([string]$c).Trim()
} catch {}
if ($sha -notmatch '^[0-9a-f]{40}$') { Die "Nie udalo sie pobrac numeru najnowszego commita ($Repo@$Branch). Sprawdz internet i nazwe repozytorium (GitHub API ma limit zapytan - sprobuj za chwile)." }
Ok ("Najnowszy commit: " + $sha.Substring(0, 12))

# ------------------------------------------------------------------ 3. aktualizacja
Step '3/5' 'Pobieram aktualizator i aktualizuje pliki'
$Tmp = Join-Path ([IO.Path]::GetTempPath()) ('sayscript-update-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
$rc = 1
try {
    $upd = Join-Path $Tmp 'AppUpdater.php'
    try {
        Invoke-WebRequest -UseBasicParsing -Uri "https://raw.githubusercontent.com/$Repo/$sha/server/src/AppUpdater.php" -OutFile $upd -TimeoutSec 90
    } catch { Die "Nie udalo sie pobrac aktualizatora ($Repo@$($sha.Substring(0,12))). Ta wersja moze nie zawierac wbudowanego aktualizatora." }
    if (-not (Select-String -LiteralPath $upd -Pattern 'class AppUpdater' -Quiet)) { Die 'Pobrany plik aktualizatora jest nieprawidlowy.' }

    $driver = @'
<?php
declare(strict_types=1);
[, $root, $repo, $sha] = $argv + [null, '', '', ''];
require __DIR__ . '/AppUpdater.php';
try {
    $u = new SayScript\AppUpdater($root);
    $i = $u->info();
    echo "  tryb: {$i['mode']}, zainstalowany commit: " . ($i['commit'] ?? 'nieznany')
       . ", wersja rozszerzenia: " . ($i['version'] ?? '?') . ", PHP {$i['php']}\n";
    if (!$i['supported']) {
        fwrite(STDERR, "  Aktualizacja nie jest tu mozliwa: " . ($i['reason'] ?? 'nieznany powod') . "\n");
        exit(3);
    }
    $now = $u->update($repo, $sha);
    echo "  zainstalowano commit: {$now}\n";
    exit(0);
} catch (Throwable $e) {
    fwrite(STDERR, "  BLAD: " . $e->getMessage() . "\n");
    exit(1);
}
'@
    $drv = Join-Path $Tmp 'driver.php'
    Set-Content -LiteralPath $drv -Value $driver -Encoding ASCII

    if (-not $Yes) {
        $a = Read-Host ("  Zaktualizowac $Root do " + $sha.Substring(0, 12) + "? Skrypty i ustawienia zostaja. [T/n]")
        if ($a -and $a -notmatch '^[TtYy]') { Write-Host '  Przerwano.'; exit 0 }
    }

    $ErrorActionPreference = 'Continue'   # stderr PHP nie ma przerywac skryptu
    & $Php $drv $Root $Repo $sha 2>&1 | ForEach-Object { Write-Host ("" + $_) }
    $rc = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
} finally {
    Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue
}
if ($rc -eq 0) { Ok "Pliki zaktualizowane (poprzednia wersja: $Root\.update\previous)." }
elseif ($rc -eq 3) { Die 'Ta instalacja nie obsluguje aktualizacji (powod powyzej).' }
else { Die 'Aktualizacja nie powiodla sie - poprzednia wersja zostala przywrocona (szczegoly powyzej).' }

# ------------------------------------------------------------------ 4. restart serwera
Step '4/5' 'Restart serwera'
function Get-ServerProcs {
    # php.exe uruchomione dla TEGO folderu (po wierszu polecen lub sciezce exe z runtime\php)
    $needle = (Join-Path $Root 'server\server.php')
    $phpDir = (Join-Path $Root 'runtime\php')
    @(Get-CimInstance Win32_Process -Filter "Name='php.exe'" -ErrorAction SilentlyContinue | Where-Object {
        ($_.CommandLine -and $_.CommandLine.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
        ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($phpDir, [StringComparison]::OrdinalIgnoreCase))
    })
}
function Test-LauncherRunning {
    $l = @(Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*run-server.cmd*' -and $_.CommandLine.IndexOf($Root, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
    return ($l.Count -gt 0)
}
if ($NoRestart) {
    Warn 'Pominieto restart (-NoRestart). Uruchom serwer ponownie, aby wczytac nowy kod.'
} else {
    $launcher = Test-LauncherRunning
    $procs = @(Get-ServerProcs)
    foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    if ($procs.Count -gt 0) { Ok "Zatrzymano stary serwer ($($procs.Count) proces)." } else { Warn 'Nie znaleziono dzialajacego serwera.' }
    $startNow = Join-Path $Root 'runtime\start-now.vbs'
    if ($launcher) {
        Write-Host '  Czekam, az petla uruchamiajaca (run-server.cmd) wstanie z nowym serwerem (ok. 5 s)...'
        $up = $false
        1..20 | ForEach-Object { if (-not $up) { Start-Sleep 1; if (@(Get-ServerProcs).Count -gt 0) { $up = $true } } }
        if ($up) { Ok 'Serwer wstal ponownie z nowym kodem.' }
        else { Warn "Serwer nie wstal sam. Uruchom go: dwuklik na $Root\start.bat" }
    } elseif (Test-Path -LiteralPath $startNow) {
        Start-Process wscript.exe -ArgumentList "`"$startNow`""
        Ok 'Uruchomiono serwer w tle (runtime\start-now.vbs).'
    } else {
        Warn "Uruchom serwer recznie: dwuklik na $Root\start.bat"
    }
}

# ------------------------------------------------------------------ 5. koniec
Step '5/5' 'Gotowe'
Write-Host ''
Write-Host ("SayScript zaktualizowany do " + $sha.Substring(0, 12) + '. Zostal jeden krok w Chrome (tylko ten raz):') -ForegroundColor Green
Write-Host ''
Write-Host '  1. Otworz chrome://extensions'
Write-Host '  2. Przy rozszerzeniu SayScript kliknij ikone odswiezenia (Reload) - nowa wersja moze'
Write-Host '     prosic o dodatkowe uprawnienia.'
Write-Host '  3. Odswiez karty ze skryptami (F5).'
Write-Host ''
Write-Host 'Od teraz aktualizacje robisz z panelu SayScript: gdy pojawi sie zielony pasek'
Write-Host '"SayScript update available", kliknij go - bez zadnych skryptow.'
Write-Host "Folder aplikacji ($Root) pozostal ten sam, wiec rozszerzenie nie straci swoich danych."
exit 0
