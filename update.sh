#!/usr/bin/env bash
#
# SayScript — jednorazowy aktualizator dla ISTNIEJĄCEJ instalacji (Linux + macOS).
#
# Dla instalacji sprzed wbudowanej aktualizacji w aplikacji: podnosi ją do najnowszej wersji
# z GitHuba W TYM SAMYM FOLDERZE (identyfikator rozszerzenia w Chrome zależy od ścieżki folderu,
# więc nic nie przenosimy — Twoje skrypty i ustawienia zostają). Potem aktualizacje robisz już
# przyciskiem w panelu SayScript.
#
# Użycie:
#   bash update.sh                         # sam znajdzie instalację i zaktualizuje ją
#   bash update.sh --dir ŚCIEŻKA           # wskaż folder instalacji (zawiera extension/ i server/)
#   bash update.sh --no-restart            # nie restartuj serwera
#   bash update.sh --repo wlasciciel/repo  # inne repozytorium (domyślnie saymonn37/SayScript)
#   bash update.sh --branch main           # inna gałąź (domyślnie main)
#   bash update.sh --yes                   # nie pytaj o potwierdzenie
#   curl -fsSL https://raw.githubusercontent.com/saymonn37/SayScript/main/update.sh | bash
#   curl -fsSL .../update.sh | bash -s -- --dir ŚCIEŻKA --yes
#
# Jak wybierany jest folder instalacji (gdy nie podano --dir), w tej kolejności:
#   1. działający proces serwera (komenda zawiera .../server/server.php),
#   2. usługa systemd użytkownika (~/.config/systemd/user/sayscript.service) lub macOS
#      ~/Library/LaunchAgents/dev.sayscript.plist,
#   3. katalogi domyślne (Linux: ${XDG_DATA_HOME:-~/.local/share}/sayscript,
#      macOS: ~/Library/Application Support/SayScript).
# Gdy działa WIELE serwerów z różnych folderów (np. instalacja + kopia deweloperska z gita):
#   - pomijane są kopie z gita (.git), jeśli wśród działających jest zwykła instalacja,
#   - jeśli nadal zostaje więcej niż jeden folder, aktualizator wypisuje je i kończy z błędem —
#     wtedy podaj --dir (także przy --yes; nigdy nie zgadujemy, który folder zmienić).
#
# Nie używa sudo ani roota. Nie dotyka żadnych tokenów ani haseł.
#
set -euo pipefail

REPO="saymonn37/SayScript"
BRANCH="main"
ROOT=""
DO_RESTART=1
ASSUME_YES=0
SERVICE_NAME="${SAYSCRIPT_SERVICE_NAME:-sayscript}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)        [[ $# -ge 2 ]] || { echo "Brak wartości dla --dir" >&2; exit 1; }; ROOT="$2"; shift 2 ;;
    --repo)       [[ $# -ge 2 ]] || { echo "Brak wartości dla --repo" >&2; exit 1; }; REPO="$2"; shift 2 ;;
    --branch)     [[ $# -ge 2 ]] || { echo "Brak wartości dla --branch" >&2; exit 1; }; BRANCH="$2"; shift 2 ;;
    --no-restart) DO_RESTART=0; shift ;;
    --yes|-y)     ASSUME_YES=1; shift ;;
    -h|--help)
      if [[ -f "${BASH_SOURCE[0]:-}" ]]; then grep '^#' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//; 1d'
      else echo "Użycie: bash update.sh [--dir ŚCIEŻKA] [--no-restart] [--repo owner/repo] [--branch main] [--yes]"; fi
      exit 0 ;;
    *) echo "Nieznana opcja: $1" >&2; exit 1 ;;
  esac
done

c_grn=$'\033[32m'; c_red=$'\033[31m'; c_yel=$'\033[33m'; c_bld=$'\033[1m'; c_off=$'\033[0m'
step() { echo; echo "${c_bld}${c_grn}[$1]${c_off} ${c_bld}$2${c_off}"; }
ok()   { echo "  ${c_grn}✓${c_off} $*"; }
warn() { echo "  ${c_yel}!${c_off} $*"; }
die()  { echo "  ${c_red}✗ $*${c_off}" >&2; exit 1; }

# walidacja argumentów (trafiają do URL-i i do PHP)
[[ "$REPO" =~ ^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$ && "$REPO" != *..* ]] \
  || die "Nieprawidłowa nazwa repozytorium: $REPO (oczekiwano: wlasciciel/repo)"
[[ "$BRANCH" =~ ^[A-Za-z0-9_./-]{1,100}$ && "$BRANCH" != *..* ]] \
  || die "Nieprawidłowa nazwa gałęzi: $BRANCH"

case "$(uname -s)" in
  Linux)  PLATFORM=linux ;;
  Darwin) PLATFORM=mac ;;
  *) die "Ten aktualizator obsługuje Linux i macOS. Na Windows użyj Update-SayScript.bat." ;;
esac

TMP=""
cleanup() { if [[ -n "$TMP" && -d "$TMP" ]]; then rm -rf "$TMP"; fi; }
trap cleanup EXIT

echo "================================================"
echo "  SayScript — aktualizacja istniejącej instalacji"
echo "================================================"

is_root()  { [[ -f "$1/extension/manifest.json" && -f "$1/server/server.php" ]]; }
is_git()   { [[ -e "$1/.git" ]]; }
canon()    { (cd "$1" 2>/dev/null && pwd -P) || echo "$1"; }

# ---------------------------------------------------------------- 1. szukanie instalacji
step "1/5" "Szukam instalacji SayScript"

RUN_ROOTS=(); RUN_PHPS=(); RUN_PIDS=()      # działające serwery (równoległe tablice)
SVC_ROOT=""; SVC_PHP=""
LAUNCHD_PLIST="$HOME/Library/LaunchAgents/dev.$SERVICE_NAME.plist"
SYSTEMD_UNIT="$HOME/.config/systemd/user/$SERVICE_NAME.service"

# wyciąga folder główny z linii komendy "php [opcje] /ścieżka/server/server.php ..."
root_from_cmdline() {
  local line="$1" rest
  rest="${line#* }"
  if [[ "$rest" =~ (^|[[:space:]])(/.*)/server/server\.php([[:space:]]|$) ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
  fi
}

while IFS= read -r line; do
  line="${line#"${line%%[![:space:]]*}"}"
  [[ -n "$line" ]] || continue
  pid="${line%% *}"; args="${line#* }"; args="${args# }"
  [[ "$args" == *server/server.php* ]] || continue
  r="$(root_from_cmdline "$args")"
  [[ -n "$r" ]] && is_root "$r" || continue
  r="$(canon "$r")"
  dup=0; for x in "${RUN_ROOTS[@]:-}"; do [[ "$x" == "$r" ]] && dup=1; done
  [[ $dup -eq 1 ]] && continue
  RUN_ROOTS+=("$r"); RUN_PHPS+=("${args%% *}"); RUN_PIDS+=("$pid")
done < <(ps -eo pid=,args= 2>/dev/null | grep 'server/server\.php' | grep -v 'grep' || true)

if [[ $PLATFORM == linux && -f "$SYSTEMD_UNIT" ]]; then
  line="$(grep -m1 '^ExecStart=' "$SYSTEMD_UNIT" || true)"
  if [[ -n "$line" ]]; then
    line="${line#ExecStart=}"; r="$(root_from_cmdline "$line")"
    if [[ -n "$r" ]] && is_root "$r"; then SVC_ROOT="$(canon "$r")"; SVC_PHP="${line%% *}"; fi
  fi
elif [[ $PLATFORM == mac && -f "$LAUNCHD_PLIST" ]]; then
  # ścieżki w <string>…</string>: najpierw php, potem .../server/server.php
  strs=()
  while IFS= read -r s; do strs+=("$s"); done < <(sed -n 's:.*<string>\(.*\)</string>.*:\1:p' "$LAUNCHD_PLIST" 2>/dev/null || true)
  for s in "${strs[@]:-}"; do
    if [[ "$s" == */server/server.php ]]; then
      r="${s%/server/server.php}"
      if is_root "$r"; then SVC_ROOT="$(canon "$r")"; fi
    elif [[ -z "$SVC_PHP" && "$s" == /*php* && -x "$s" ]]; then
      SVC_PHP="$s"
    fi
  done
fi

if [[ -n "$ROOT" ]]; then
  [[ -d "$ROOT" ]] || die "Folder nie istnieje: $ROOT"
  ROOT="$(canon "$ROOT")"
  is_root "$ROOT" || die "To nie wygląda na instalację SayScript (brak extension/manifest.json lub server/server.php): $ROOT"
  WHY="podany przez --dir"
else
  # 1) działające serwery; zwykłe instalacje mają pierwszeństwo przed kopiami z gita
  CAND=()
  for r in "${RUN_ROOTS[@]:-}"; do [[ -n "$r" ]] && ! is_git "$r" && CAND+=("$r"); done
  if [[ ${#CAND[@]} -eq 0 ]]; then
    for r in "${RUN_ROOTS[@]:-}"; do [[ -n "$r" ]] && CAND+=("$r"); done
  fi
  if [[ ${#CAND[@]} -gt 1 ]]; then
    echo "  Działa kilka serwerów SayScript:" >&2
    for r in "${CAND[@]}"; do echo "    - $r" >&2; done
    die "Nie zgaduję, który zaktualizować. Uruchom ponownie z --dir ŚCIEŻKA."
  elif [[ ${#CAND[@]} -eq 1 ]]; then
    ROOT="${CAND[0]}"; WHY="działający serwer"
    if [[ ${#RUN_ROOTS[@]} -gt 1 ]]; then WHY="działający serwer (pominięto kopie z gita — wskaż je przez --dir, jeśli chodziło o nie)"; fi
  elif [[ -n "$SVC_ROOT" ]]; then
    ROOT="$SVC_ROOT"; WHY="usługa $SERVICE_NAME (serwer teraz nie działa)"
  else
    case "$PLATFORM" in
      mac)   DEF="$HOME/Library/Application Support/SayScript" ;;
      *)     DEF="${XDG_DATA_HOME:-$HOME/.local/share}/sayscript" ;;
    esac
    if is_root "$DEF"; then ROOT="$(canon "$DEF")"; WHY="katalog domyślny"; fi
  fi
  [[ -n "$ROOT" ]] || die "Nie znalazłem instalacji SayScript. Podaj folder: bash update.sh --dir ŚCIEŻKA (folder z extension/ i server/)."
fi
ok "Instalacja: $ROOT ($WHY)"
if is_git "$ROOT"; then ok "Tryb: kopia z gita — zostanie wykonane 'git pull --ff-only'."; fi

# PHP: ten z działającego procesu / usługi tego folderu, w razie czego php z PATH
php_ok() { [[ -n "$1" ]] && command -v "$1" >/dev/null 2>&1 && "$1" -r 'exit(version_compare(PHP_VERSION,"8.1.0",">=")?0:1);' >/dev/null 2>&1; }
CANDS=()
for i in "${!RUN_ROOTS[@]}"; do [[ "${RUN_ROOTS[$i]}" == "$ROOT" ]] && CANDS+=("${RUN_PHPS[$i]}"); done
if [[ -n "$SVC_PHP" && "$SVC_ROOT" == "$ROOT" ]]; then CANDS+=("$SVC_PHP"); fi
CANDS+=("php")
PHP_BIN=""
for c in "${CANDS[@]}"; do if php_ok "$c"; then PHP_BIN="$(command -v "$c")"; break; fi; done
[[ -n "$PHP_BIN" ]] || die "Nie znalazłem PHP 8.1 lub nowszego. Zainstaluj PHP (np. 'sudo apt install php-cli php-zip') i uruchom ponownie."
ok "PHP $("$PHP_BIN" -r 'echo PHP_VERSION;') ($PHP_BIN)"

# ---------------------------------------------------------------- 2. najnowszy commit
step "2/5" "Sprawdzam najnowszą wersję na GitHubie ($REPO, gałąź $BRANCH)"
http_get() {  # http_get URL [plik] [nagłówek]
  local url="$1" out="${2:-}" hdr="${3:-}"
  if command -v curl >/dev/null 2>&1; then
    local a=(-fsSL --max-time 90 -A SayScript-updater); [[ -n "$hdr" ]] && a+=(-H "$hdr")
    if [[ -n "$out" ]]; then curl "${a[@]}" -o "$out" "$url"; else curl "${a[@]}" "$url"; fi
  elif command -v wget >/dev/null 2>&1; then
    local a=(-q -T 90 -U SayScript-updater); [[ -n "$hdr" ]] && a+=(--header="$hdr")
    if [[ -n "$out" ]]; then wget "${a[@]}" -O "$out" "$url"; else wget "${a[@]}" -O - "$url"; fi
  else
    die "Potrzebny jest curl lub wget."
  fi
}
SHA="$(http_get "https://api.github.com/repos/$REPO/commits/$BRANCH" "" "Accept: application/vnd.github.sha" | tr -d '[:space:]' || true)"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "Nie udało się pobrać numeru najnowszego commita ($REPO@$BRANCH). Sprawdź internet i nazwę repozytorium (GitHub API ma limit zapytań — spróbuj za chwilę)."
ok "Najnowszy commit: ${SHA:0:12}"

# ---------------------------------------------------------------- 3. aktualizacja
step "3/5" "Pobieram aktualizator i aktualizuję pliki"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/sayscript-update.XXXXXX")"
http_get "https://raw.githubusercontent.com/$REPO/$SHA/server/src/AppUpdater.php" "$TMP/AppUpdater.php" \
  || die "Nie udało się pobrać aktualizatora ($REPO@${SHA:0:12}). Ta wersja może nie zawierać wbudowanego aktualizatora."
grep -q 'class AppUpdater' "$TMP/AppUpdater.php" || die "Pobrany plik aktualizatora jest nieprawidłowy."

cat > "$TMP/driver.php" <<'PHPEOF'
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
PHPEOF

if [[ $ASSUME_YES -ne 1 && -r /dev/tty ]]; then
  read -r -p "  Zaktualizować $ROOT do ${SHA:0:12}? Skrypty i ustawienia zostają. [T/n] " a </dev/tty || true
  [[ -z "${a:-}" || "${a:-}" =~ ^[TtYy] ]] || { echo "  Przerwano."; exit 0; }
fi

set +e
"$PHP_BIN" "$TMP/driver.php" "$ROOT" "$REPO" "$SHA"
RC=$?
set -e
case $RC in
  0) ok "Pliki zaktualizowane (poprzednia wersja: $ROOT/.update/previous)." ;;
  3) die "Ta instalacja nie obsługuje aktualizacji (powód powyżej)." ;;
  *) die "Aktualizacja nie powiodła się — poprzednia wersja została przywrócona (szczegóły powyżej)." ;;
esac

# ---------------------------------------------------------------- 4. restart serwera
step "4/5" "Restart serwera"
RESTARTED=""
if [[ $DO_RESTART -eq 0 ]]; then
  warn "Pominięto restart (--no-restart). Uruchom serwer ponownie, aby wczytać nowy kod."
else
  if [[ $PLATFORM == linux && -f "$SYSTEMD_UNIT" && "$SVC_ROOT" == "$ROOT" ]] && command -v systemctl >/dev/null 2>&1; then
    if systemctl --user restart "$SERVICE_NAME.service"; then
      RESTARTED=1; ok "Usługa $SERVICE_NAME zrestartowana (systemd --user)."
    else
      warn "Nie udało się zrestartować usługi — sprawdź: systemctl --user status $SERVICE_NAME"
    fi
  elif [[ $PLATFORM == mac && -f "$LAUNCHD_PLIST" && "$SVC_ROOT" == "$ROOT" ]]; then
    if launchctl kickstart -k "gui/$(id -u)/dev.$SERVICE_NAME" 2>/dev/null; then
      RESTARTED=1; ok "Agent launchd dev.$SERVICE_NAME zrestartowany."
    elif launchctl unload "$LAUNCHD_PLIST" 2>/dev/null; launchctl load "$LAUNCHD_PLIST" 2>/dev/null; then
      RESTARTED=1; ok "Agent launchd dev.$SERVICE_NAME przeładowany."
    else
      warn "Nie udało się zrestartować agenta launchd."
    fi
  else
    # serwer uruchomiony ręcznie: zatrzymaj tylko procesy z TEGO folderu
    KILLED=0
    for i in "${!RUN_ROOTS[@]}"; do
      if [[ "${RUN_ROOTS[$i]}" == "$ROOT" ]]; then kill "${RUN_PIDS[$i]}" 2>/dev/null && KILLED=1; fi
    done
    if [[ $KILLED -eq 1 ]]; then
      ok "Zatrzymano stary serwer. Uruchom go ponownie:  cd \"$ROOT\" && ./start.sh"
    else
      warn "Nie znaleziono działającego serwera ani usługi. Uruchom go:  cd \"$ROOT\" && ./start.sh"
    fi
  fi
fi

# ---------------------------------------------------------------- 5. koniec
step "5/5" "Gotowe"
cat <<EOF

${c_bld}${c_grn}SayScript zaktualizowany do ${SHA:0:12}.${c_off} Został jeden krok w Chrome (tylko ten raz):

  1. Otwórz ${c_bld}chrome://extensions${c_off}
  2. Przy rozszerzeniu SayScript kliknij ikonę ${c_bld}odświeżenia (Reload)${c_off} — nowa wersja może
     prosić o dodatkowe uprawnienia.
  3. Odśwież karty ze skryptami (F5).

Od teraz aktualizacje robisz z panelu SayScript: gdy pojawi się zielony pasek
"SayScript update available", kliknij go — bez żadnych skryptów.
Folder aplikacji ($ROOT) pozostał ten sam, więc rozszerzenie nie straci swoich danych.
EOF
exit 0
