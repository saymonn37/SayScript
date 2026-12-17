<?php
/**
 * The WebSocket sync component (Ratchet).
 *
 * Orchestrates ScriptRepository (file IO) and HistoryStore (versioning), owns
 * the connected-client set + the change-detection snapshots, and translates
 * socket actions into repository/history operations and broadcasts.
 */

declare(strict_types=1);

namespace SayScript;

use Ratchet\MessageComponentInterface;
use Ratchet\ConnectionInterface;

final class ScriptSync implements MessageComponentInterface
{
    private \SplObjectStorage $clients;
    private ScriptRepository $repo;
    private HistoryStore $history;
    private ?AppUpdater $updater;

    /** Called after a successful app update; schedules the process restart. */
    private ?\Closure $restartHandler = null;

    /** Correlation id of the request being handled — echoed on direct replies. */
    private string|int|null $replyReq = null;
    private ?ConnectionInterface $replyTo = null;

    /** filename => ['mtime' => int, 'size' => int] used for change detection */
    private array $snapshots = [];

    public function __construct(ScriptRepository $repo, HistoryStore $history, ?AppUpdater $updater = null)
    {
        $this->clients = new \SplObjectStorage();
        $this->repo    = $repo;
        $this->history = $history;
        $this->updater = $updater;
        $this->snapshots = $this->repo->snapshotDir();
        $this->log("Watching: {$this->repo->dir()} (" . count($this->snapshots) . " script(s) found)");
    }

    public function setRestartHandler(\Closure $handler): void
    {
        $this->restartHandler = $handler;
    }

    /* ----- connection lifecycle ----- */

    public function onOpen(ConnectionInterface $conn): void
    {
        // Security: any web page can open ws://localhost. Only the SayScript
        // extension (chrome-extension:// origin) or non-browser clients (no
        // Origin header) may talk to us — otherwise a random site could read
        // and overwrite your userscripts.
        $origin = $conn->httpRequest->getHeaderLine('Origin');
        if ($origin !== '' && !str_starts_with($origin, 'chrome-extension://')) {
            $this->log("Rejected connection from foreign origin: {$origin}");
            $conn->close();
            return;
        }

        $this->clients->attach($conn);
        $this->log("Client connected (#{$conn->resourceId}). Total: " . $this->clients->count());
    }

    public function onClose(ConnectionInterface $conn): void
    {
        $this->clients->detach($conn);
        $this->log("Client disconnected (#{$conn->resourceId}). Total: " . $this->clients->count());
    }

    public function onError(ConnectionInterface $conn, \Exception $e): void
    {
        $this->log("Socket error (#{$conn->resourceId}): " . $e->getMessage());
        $conn->close();
    }

    public function onMessage(ConnectionInterface $from, $msg): void
    {
        $data = json_decode((string)$msg, true);
        if (!is_array($data) || !isset($data['action'])) {
            $this->send($from, ['type' => 'error', 'message' => 'Malformed message']);
            return;
        }

        // Optional request id: replies to this client carry it back so callers
        // can match a response to their request.
        $req = $data['req'] ?? null;
        $this->replyReq = (is_string($req) && strlen($req) <= 64) || is_int($req) ? $req : null;
        $this->replyTo  = $from;
        try {
            $this->dispatch($from, $data);
        } finally {
            $this->replyReq = null;
            $this->replyTo  = null;
        }
    }

    private function dispatch(ConnectionInterface $from, array $data): void
    {
        switch ($data['action']) {
            case 'fetch_all_scripts':
                $this->send($from, [
                    'type'    => 'all_scripts',
                    'scripts' => array_values($this->repo->readAllScripts()),
                ]);
                break;

            case 'update_script':
                $this->handleUpdate($from, $data);
                break;

            case 'create_script':
                $this->handleCreate($from, $data);
                break;

            case 'delete_script':
                $this->handleDelete($from, $data);
                break;

            case 'open_folder':
                $this->handleOpenFolder($from, $data);
                break;

            case 'get_path':
                $this->handleGetPath($from, $data);
                break;

            case 'fetch_history':
                $this->handleFetchHistory($from, $data);
                break;

            case 'fetch_history_entry':
                $this->handleFetchHistoryEntry($from, $data);
                break;

            case 'clear_history':
                $this->handleClearHistory($from, $data);
                break;

            case 'clear_all_history':
                $this->handleClearAllHistory($from);
                break;

            case 'set_history_cap':
                $this->handleSetHistoryCap($data);
                break;

            case 'app_info':
                $this->send($from, ['type' => 'app_info', 'info' => $this->updater?->info()]);
                break;

            case 'app_update':
                $this->handleAppUpdate($from, $data);
                break;

            case 'ping':
                $this->send($from, ['type' => 'pong']);
                break;

            default:
                $this->send($from, ['type' => 'error', 'message' => "Unknown action: {$data['action']}"]);
        }
    }

    /* ----- script action handlers ----- */

    private function handleUpdate(ConnectionInterface $from, array $data): void
    {
        $filename = $this->repo->safeFilename($data['filename'] ?? '');
        if ($filename === null) {
            $this->send($from, ['type' => 'error', 'message' => 'Invalid filename']);
            return;
        }
        if (!array_key_exists('code', $data) || !is_string($data['code'])) {
            $this->send($from, ['type' => 'error', 'message' => 'Missing code']);
            return;
        }

        $bytes = $this->repo->write($filename, $data['code']);
        if ($bytes === false) {
            $this->send($from, ['type' => 'error', 'message' => "Could not write {$filename}"]);
            return;
        }

        // Refresh our snapshot so the watcher does NOT re-broadcast this write
        // back as an external change (prevents an echo / reload loop).
        $path = $this->repo->path($filename);
        $this->snapshots[$filename] = ['mtime' => filemtime($path), 'size' => filesize($path)];

        // Snapshot this version into history (skips no-op saves automatically).
        $this->history->save($filename, $data['code']);

        $script = $this->repo->readScript($filename);

        // Confirm to the saver, broadcast the fresh content to every OTHER client
        // (other dashboards + the background worker which re-injects on pages).
        $this->send($from, ['type' => 'update_ack', 'filename' => $filename, 'script' => $script]);
        $this->broadcast(['type' => 'script_changed', 'script' => $script], $from);
        $this->log("Saved from UI: {$filename} ({$bytes} bytes)");
    }

    private function handleCreate(ConnectionInterface $from, array $data): void
    {
        $filename = $this->repo->safeFilename($data['filename'] ?? '');
        if ($filename === null) {
            $this->send($from, ['type' => 'error', 'message' => 'Invalid filename']);
            return;
        }
        if ($this->repo->exists($filename)) {
            $this->send($from, ['type' => 'error', 'message' => 'File already exists']);
            return;
        }
        $code = is_string($data['code'] ?? null) ? $data['code'] : $this->repo->scaffold($filename);
        if ($this->repo->write($filename, $code) === false) {
            $this->send($from, ['type' => 'error', 'message' => "Could not create {$filename}"]);
            return;
        }
        $path = $this->repo->path($filename);
        $this->snapshots[$filename] = ['mtime' => filemtime($path), 'size' => filesize($path)];
        $this->history->save($filename, $code);
        $script = $this->repo->readScript($filename);
        $this->send($from, ['type' => 'update_ack', 'filename' => $filename, 'script' => $script]);
        $this->broadcast(['type' => 'script_changed', 'script' => $script], $from);
        $this->log("Created: {$filename}");
    }

    private function handleDelete(ConnectionInterface $from, array $data): void
    {
        $filename = $this->repo->safeFilename($data['filename'] ?? '');
        if ($filename === null) {
            $this->send($from, ['type' => 'error', 'message' => 'Invalid filename']);
            return;
        }
        $this->repo->delete($filename);
        unset($this->snapshots[$filename]);
        $this->send($from, ['type' => 'delete_ack', 'filename' => $filename]);
        $this->broadcast(['type' => 'script_deleted', 'filename' => $filename], $from);
        $this->log("Deleted: {$filename}");
    }

    /** Open the script's containing folder in the OS file manager with the file
     *  pre-selected. Runs on the same machine as the user's desktop. */
    private function handleOpenFolder(ConnectionInterface $from, array $data): void
    {
        $filename = $this->repo->safeFilename($data['filename'] ?? '');
        if ($filename === null || !$this->repo->exists($filename)) {
            $this->send($from, ['type' => 'error', 'message' => 'Invalid filename']);
            return;
        }
        $path = realpath($this->repo->path($filename)) ?: $this->repo->path($filename);
        $ok = $this->revealInFileManager($path);
        if ($ok) {
            $this->send($from, ['type' => 'folder_opened', 'filename' => $filename]);
            $this->log("Revealed in file manager: {$filename}");
        } else {
            $this->send($from, ['type' => 'error', 'message' => 'Could not open a file manager']);
            $this->log("Open folder FAILED (no usable file manager): {$filename}");
        }
    }

    private function handleGetPath(ConnectionInterface $from, array $data): void
    {
        $filename = $this->repo->safeFilename($data['filename'] ?? '');
        if ($filename === null || !$this->repo->exists($filename)) {
            $this->send($from, ['type' => 'error', 'message' => 'Invalid filename']);
            return;
        }
        $path = realpath($this->repo->path($filename)) ?: $this->repo->path($filename);
        $this->send($from, ['type' => 'script_path', 'filename' => $filename, 'path' => $path]);
    }

    /** Run a shell command detached (trailing & so the event loop never blocks). */
    private function runDetached(string $cmd, array $env = []): void
    {
        $prefix = '';
        foreach ($env as $k => $v) {
            $prefix .= $k . '=' . escapeshellarg($v) . ' ';
        }
        exec('env ' . $prefix . $cmd . ' > /dev/null 2>&1 &');
    }

    private function commandExists(string $bin): bool
    {
        return trim((string)shell_exec('command -v ' . escapeshellarg($bin) . ' 2>/dev/null')) !== '';
    }

    private function revealInFileManager(string $path): bool
    {
        $arg = escapeshellarg($path);
        $dir = escapeshellarg(dirname($path));

        if (PHP_OS_FAMILY === 'Windows') {
            pclose(popen('start "" explorer.exe /select,' . '"' . str_replace('/', '\\', $path) . '"', 'r'));
            return true;
        }
        if (PHP_OS_FAMILY === 'Darwin') {
            exec('open -R ' . $arg . ' > /dev/null 2>&1 &');
            return true;
        }

        // Linux: a service started outside the desktop session (systemd --user,
        // nohup from a terminal, ...) may lack the session env — restore it.
        $env = [];
        $uid = function_exists('posix_getuid') ? posix_getuid() : (int)trim((string)shell_exec('id -u'));
        $runtime = getenv('XDG_RUNTIME_DIR') ?: "/run/user/{$uid}";
        $env['XDG_RUNTIME_DIR'] = $runtime;
        if (!getenv('DBUS_SESSION_BUS_ADDRESS') && file_exists("{$runtime}/bus")) {
            $env['DBUS_SESSION_BUS_ADDRESS'] = "unix:path={$runtime}/bus";
        }
        if (!getenv('WAYLAND_DISPLAY') && !getenv('DISPLAY')) {
            foreach (glob("{$runtime}/wayland-*") ?: [] as $sock) {
                if (substr($sock, -5) !== '.lock') { $env['WAYLAND_DISPLAY'] = basename($sock); break; }
            }
            if (!isset($env['WAYLAND_DISPLAY'])) {
                $x = glob('/tmp/.X11-unix/X*') ?: [];
                $env['DISPLAY'] = $x ? ':' . substr(basename($x[0]), 1) : ':0';
            }
        }

        // 1) Specific file managers that support selecting a file.
        $managers = [
            'nautilus' => "nautilus --select {$arg}",
            'nemo'     => "nemo {$arg}",
            'dolphin'  => "dolphin --select {$arg}",
            'caja'     => "caja --select {$arg}",
            'thunar'   => "thunar {$dir}",          // no select flag
            'pcmanfm'  => "pcmanfm {$dir}",
            'pcmanfm-qt' => "pcmanfm-qt {$dir}",
            'dde-file-manager' => "dde-file-manager --show-item {$arg}",
        ];
        // Prefer the user's default one.
        $default = trim((string)shell_exec('xdg-mime query default inode/directory 2>/dev/null'));
        $default = strtolower(preg_replace('/\.desktop$/', '', $default));
        $order = array_keys($managers);
        foreach ($order as $i => $bin) {
            if ($default !== '' && stripos($default, $bin) !== false) {
                array_splice($order, $i, 1);
                array_unshift($order, $bin);
                break;
            }
        }
        foreach ($order as $bin) {
            if ($this->commandExists($bin)) {
                $this->runDetached($managers[$bin], $env);
                return true;
            }
        }

        // 2) Generic freedesktop D-Bus call (selects the file in any compliant manager).
        if ($this->commandExists('gdbus')) {
            $uri = 'file://' . implode('/', array_map('rawurlencode', explode('/', $path)));
            $this->runDetached('gdbus call --session --dest org.freedesktop.FileManager1'
                . ' --object-path /org/freedesktop/FileManager1'
                . ' --method org.freedesktop.FileManager1.ShowItems'
                . ' ' . escapeshellarg("['{$uri}']") . " ''", $env);
            return true;
        }

        // 3) Last resort: just open the folder.
        if ($this->commandExists('xdg-open')) {
            $this->runDetached("xdg-open {$dir}", $env);
            return true;
        }
        return false;
    }

    /* ----- app self-update ----- */

    /**
     * Update SayScript itself, then restart. Blocks the loop while it runs
     * (download + unpack + checks) — acceptable: the server restarts anyway.
     */
    private function handleAppUpdate(ConnectionInterface $from, array $data): void
    {
        $repo   = (string)($data['repo'] ?? '');
        $commit = strtolower((string)($data['commit'] ?? ''));
        if ($this->updater === null || !AppUpdater::validRepo($repo) || !AppUpdater::validCommit($commit)) {
            $this->send($from, ['type' => 'app_update_failed', 'message' => 'Invalid update request']);
            return;
        }
        $this->log("App update requested: {$repo}@{$commit}");
        try {
            $installed = $this->updater->update($repo, $commit);
        } catch (\Throwable $e) {
            $this->log('App update FAILED: ' . $e->getMessage());
            $this->send($from, ['type' => 'app_update_failed', 'message' => $e->getMessage()]);
            return;
        }
        $this->log("App updated to {$installed} — restarting");
        $this->send($from, [
            'type'       => 'app_update_done',
            'commit'     => $installed,
            'restarting' => $this->restartHandler !== null,
        ]);
        $this->broadcast(['type' => 'app_restarting', 'commit' => $installed], $from);
        if ($this->restartHandler !== null) {
            ($this->restartHandler)();
        }
    }

    /* ----- history action handlers ----- */

    private function handleFetchHistory(ConnectionInterface $from, array $data): void
    {
        $filename = $this->repo->safeFilename($data['filename'] ?? '');
        if ($filename === null) {
            $this->send($from, ['type' => 'error', 'message' => 'Invalid filename']);
            return;
        }
        $this->send($from, [
            'type'     => 'history_list',
            'filename' => $filename,
            'entries'  => $this->history->listEntries($filename),
        ]);
    }

    private function handleFetchHistoryEntry(ConnectionInterface $from, array $data): void
    {
        $filename = $this->repo->safeFilename($data['filename'] ?? '');
        $id       = HistoryStore::safeId($data['id'] ?? '');
        if ($filename === null || $id === null) {
            $this->send($from, ['type' => 'error', 'message' => 'Invalid history reference']);
            return;
        }
        $code = $this->history->readEntry($filename, $id);
        if ($code === null) {
            $this->send($from, ['type' => 'error', 'message' => 'History version not found']);
            return;
        }
        $this->send($from, [
            'type'     => 'history_entry',
            'filename' => $filename,
            'id'       => $id,
            'code'     => $code,
        ]);
    }

    private function handleClearHistory(ConnectionInterface $from, array $data): void
    {
        $filename = $this->repo->safeFilename($data['filename'] ?? '');
        if ($filename === null) {
            $this->send($from, ['type' => 'error', 'message' => 'Invalid filename']);
            return;
        }
        $this->history->clear($filename);
        $this->send($from, ['type' => 'history_cleared', 'filename' => $filename]);
        $this->log("History cleared: {$filename}");
    }

    private function handleClearAllHistory(ConnectionInterface $from): void
    {
        $this->history->clearAll();
        $this->send($from, ['type' => 'all_history_cleared']);
        $this->log("History cleared: ALL scripts");
    }

    /** The dashboard owns the history limit (a user setting); apply it live. */
    private function handleSetHistoryCap(array $data): void
    {
        $cap = (int)($data['cap'] ?? 0);
        if ($cap < 1 || $cap === $this->history->getCap()) {
            return;
        }
        $this->history->setCap($cap);
        $this->log("History cap set to {$this->history->getCap()}");
    }

    /* ----- the non-blocking watcher (called by a periodic timer) ----- */

    public function checkChanges(): void
    {
        clearstatcache();
        $current = $this->repo->snapshotDir();

        // Added or modified files
        foreach ($current as $filename => $stat) {
            $prev = $this->snapshots[$filename] ?? null;
            if ($prev === null || $prev['mtime'] !== $stat['mtime'] || $prev['size'] !== $stat['size']) {
                $script = $this->repo->readScript($filename);
                if ($script !== null) {
                    // Capture externally-made edits in history too.
                    $this->history->save($filename, (string)$script['code']);
                    $this->broadcast(['type' => 'script_changed', 'script' => $script]);
                    $this->log("Disk change detected: {$filename} -> pushed to " . $this->clients->count() . " client(s)");
                }
            }
        }

        // Removed files
        foreach ($this->snapshots as $filename => $_) {
            if (!isset($current[$filename])) {
                $this->broadcast(['type' => 'script_deleted', 'filename' => $filename]);
                $this->log("Disk delete detected: {$filename}");
            }
        }

        $this->snapshots = $current;
    }

    /* ----- transport helpers ----- */

    private function send(ConnectionInterface $conn, array $payload): void
    {
        if ($this->replyReq !== null && $conn === $this->replyTo) {
            $payload['req'] = $this->replyReq;
        }
        $conn->send(json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    }

    private function broadcast(array $payload, ?ConnectionInterface $except = null): void
    {
        $json = json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        foreach ($this->clients as $client) {
            if ($except !== null && $client === $except) {
                continue;
            }
            $client->send($json);
        }
    }

    private function log(string $msg): void
    {
        fwrite(STDOUT, '[' . date('H:i:s') . "] {$msg}\n");
    }
}
