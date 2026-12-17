<?php
/**
 * SayScript — local development WebSocket server (bootstrap).
 *
 * Responsibilities:
 *   - Run a WebSocket server (default ws://localhost:8165) from the CLI.
 *   - Watch the `scripts/` folder for changes to *.user.js files using a
 *     non-blocking periodic poll on the ReactPHP event loop.
 *   - Serve/save script files and per-script version history.
 *
 * The actual work is split into focused classes under src/:
 *   - MetadataParser   — parses the ==UserScript== block.
 *   - ScriptRepository — reads/writes *.user.js (+ the path-traversal guard).
 *   - HistoryStore     — per-script version history under .history/.
 *   - ScriptSync       — the Ratchet WebSocket component tying it together.
 *   - AppUpdater       — in-app self-update of SayScript (server + extension).
 *
 * Usage:  php server.php [--port=8165] [--host=127.0.0.1] [--dir=../scripts] [--interval=1.0]
 *         php server.php --self-test   (load every class and exit; used by the updater)
 *
 * Exit code 75 means "restart me" (after an in-app update) — the service
 * manager / start.sh / start.bat loop starts the new version.
 *
 * Requires:  composer install   (cboden/ratchet)
 */

declare(strict_types=1);

require __DIR__ . '/vendor/autoload.php';
require __DIR__ . '/src/MetadataParser.php';
require __DIR__ . '/src/HistoryStore.php';
require __DIR__ . '/src/ScriptRepository.php';
require __DIR__ . '/src/ScriptSync.php';
require __DIR__ . '/src/AppUpdater.php';

use Ratchet\Server\IoServer;
use Ratchet\Http\HttpServer;
use Ratchet\WebSocket\WsServer;
use SayScript\ScriptRepository;
use SayScript\HistoryStore;
use SayScript\ScriptSync;
use SayScript\AppUpdater;

/* --------------------------------------------------------------------------
 * CLI argument parsing
 * ------------------------------------------------------------------------ */

$options = getopt('', ['port::', 'host::', 'dir::', 'interval::', 'help', 'self-test']);

// Used by AppUpdater before switching to a new version: prove that the code
// and its dependencies load, without binding the port.
if (isset($options['self-test'])) {
    $classes = [ScriptRepository::class, HistoryStore::class, ScriptSync::class, AppUpdater::class,
        IoServer::class, HttpServer::class, WsServer::class];
    foreach ($classes as $class) {
        if (!class_exists($class)) {
            fwrite(STDOUT, "self-test failed: missing class {$class}\n");
            exit(1);
        }
    }
    fwrite(STDOUT, "self-test ok\n");
    exit(0);
}

if (isset($options['help'])) {
    fwrite(STDOUT, "SayScript server\n");
    fwrite(STDOUT, "  --port=8165            WebSocket port\n");
    fwrite(STDOUT, "  --host=127.0.0.1       Bind address (default: local machine only)\n");
    fwrite(STDOUT, "  --dir=../scripts       Folder containing .user.js files\n");
    fwrite(STDOUT, "  --interval=1.0         Filesystem poll interval in seconds\n");
    exit(0);
}

$port       = (int)($options['port'] ?? 8165);
$host       = (string)($options['host'] ?? '127.0.0.1');
$scriptsDir = $options['dir'] ?? (__DIR__ . '/../scripts');
$interval   = (float)($options['interval'] ?? 1.0);

/** Default max versions kept per script (overridable at runtime by the dashboard). */
const HISTORY_CAP_DEFAULT = 20;

$scriptsDir = rtrim($scriptsDir, '/\\');
if (!is_dir($scriptsDir)) {
    @mkdir($scriptsDir, 0777, true);
}
$scriptsDir = realpath($scriptsDir) ?: $scriptsDir;

/* --------------------------------------------------------------------------
 * Boot
 * ------------------------------------------------------------------------ */

$repo    = new ScriptRepository($scriptsDir);
$history = new HistoryStore($scriptsDir . DIRECTORY_SEPARATOR . '.history', HISTORY_CAP_DEFAULT);
$updater = new AppUpdater(dirname(__DIR__));
$sync    = new ScriptSync($repo, $history, $updater);

$server = IoServer::factory(
    new HttpServer(new WsServer($sync)),
    $port,
    $host
);

// After an in-app update: let the reply reach the client, then exit so the
// supervisor (systemd / launchd / Windows launcher loop / start.sh) restarts us.
$sync->setRestartHandler(static function () use ($server): void {
    $server->loop->addTimer(0.8, static function (): void {
        fwrite(STDOUT, "Restarting to load the updated version…\n");
        exit(AppUpdater::RESTART_EXIT_CODE);
    });
});

// Non-blocking filesystem watcher: a periodic timer on the React event loop.
$server->loop->addPeriodicTimer($interval, static function () use ($sync) {
    $sync->checkChanges();
});

fwrite(STDOUT, "================================================\n");
fwrite(STDOUT, "  SayScript server running\n");
fwrite(STDOUT, "  WebSocket : ws://localhost:{$port}\n");
fwrite(STDOUT, "  Scripts   : {$scriptsDir}\n");
fwrite(STDOUT, "  Poll      : {$interval}s\n");
fwrite(STDOUT, "  Press Ctrl+C to stop.\n");
fwrite(STDOUT, "================================================\n");

$server->run();
