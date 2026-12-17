<?php
/**
 * Self-update of the SayScript application itself (server + extension).
 *
 * Two install modes:
 *   - "release": a plain copy (what the installers create). The update downloads
 *     the source archive of one commit from GitHub, swaps the managed files in
 *     place (keeping a backup), runs `composer install` when composer.lock
 *     changed, lints + self-tests the new server and rolls back on any failure.
 *   - "git": the app runs from a git checkout (developer / --in-place). The
 *     update is `git pull --ff-only` (refused when there are local changes),
 *     with the same composer + self-test + rollback steps.
 *
 * The caller restarts the process afterwards (exit code RESTART_EXIT_CODE); the
 * service manager / launcher loop brings the new server up. User scripts, the
 * vendor/ folder and machine-specific config are never touched.
 */

declare(strict_types=1);

namespace SayScript;

final class AppUpdater
{
    /** Exit code meaning "restart me" (EX_TEMPFAIL) — start.sh/start.bat loop on it. */
    public const RESTART_EXIT_CODE = 75;

    /** Written into the app root after an update (and by the installers). */
    public const BUILD_FILE = '.sayscript-build.json';

    /** Directories replaced wholesale (relative to the app root). */
    private const MANAGED_DIRS = ['extension', 'server/src'];

    /** Single files replaced when present in the new version. */
    private const MANAGED_FILES = [
        'server/server.php', 'server/composer.json', 'server/composer.lock',
        'install.sh', 'install.ps1', 'start.sh', 'start.bat',
        'Install-SayScript.bat', 'Uninstall-SayScript.bat',
        'update.sh', 'update.ps1', 'Update-SayScript.bat',
        'README.md', 'INSTALL.pl.md', 'LICENSE',
    ];

    /** Machine-specific files inside managed dirs that must survive an update. */
    private const PRESERVE = ['extension/server-config.json'];

    /** A new version must contain these, or it is rejected before anything changes. */
    private const REQUIRED = ['extension/manifest.json', 'server/server.php', 'server/composer.json', 'server/src'];

    private const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

    private string $root;

    public function __construct(string $root)
    {
        $this->root = rtrim($root, '/\\');
    }

    public static function validRepo(string $repo): bool
    {
        return (bool)preg_match('#^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$#', $repo)
            && !str_contains($repo, '..');
    }

    public static function validCommit(string $sha): bool
    {
        return (bool)preg_match('/^[0-9a-f]{7,40}$/', $sha);
    }

    /** What is installed and whether an in-app update can run here. */
    public function info(): array
    {
        $mode = $this->isGit() ? 'git' : 'release';
        [$supported, $reason] = $this->capability($mode);
        $build = $this->readBuild();

        return [
            'mode'        => $mode,
            'commit'      => $mode === 'git' ? $this->gitHead() : ($build['commit'] ?? null),
            'installedAt' => $build['installed_at'] ?? null,
            'version'     => $this->manifestVersion(),
            'root'        => $this->root,
            'supported'   => $supported,
            'reason'      => $reason,
            'php'         => PHP_VERSION,
        ];
    }

    /**
     * Update to $commit of GitHub repo $repo (release mode) or pull the checkout
     * (git mode). Returns the commit now installed. Throws on failure, after the
     * previous version has been restored.
     */
    public function update(string $repo, string $commit): string
    {
        $mode = $this->isGit() ? 'git' : 'release';
        [$supported, $reason] = $this->capability($mode);
        if (!$supported) {
            throw new \RuntimeException($reason ?? 'Updates are not supported on this install');
        }
        return $mode === 'git' ? $this->updateGit() : $this->updateRelease($repo, $commit);
    }

    /* ----------------------------------------------------------------- release mode */

    private function updateRelease(string $repo, string $commit): string
    {
        if (!self::validRepo($repo) || !preg_match('/^[0-9a-f]{40}$/', $commit)) {
            throw new \RuntimeException('Invalid update source');
        }
        $work    = $this->root . '/.update';
        $staging = $work . '/staging';
        $backup  = $work . '/backup';
        $this->rrmdir($staging);
        $this->rrmdir($backup);
        if (!is_dir($staging) && !@mkdir($staging, 0777, true)) {
            throw new \RuntimeException("Cannot create {$staging}");
        }

        $useZip  = class_exists(\ZipArchive::class);
        $archive = $work . '/download' . ($useZip ? '.zip' : '.tar.gz');
        $url     = "https://codeload.github.com/{$repo}/" . ($useZip ? 'zip' : 'tar.gz') . "/{$commit}";

        try {
            $this->download($url, $archive);
            $this->extract($archive, $staging, $useZip);
            $src = $this->findTree($staging);
            $this->validateTree($src);
        } catch (\Throwable $e) {
            $this->rrmdir($staging); // nothing was changed yet
            throw $e;
        } finally {
            @unlink($archive);
        }

        foreach (self::PRESERVE as $rel) {
            if (is_file("{$this->root}/{$rel}") && is_dir(dirname("{$src}/{$rel}"))) {
                @copy("{$this->root}/{$rel}", "{$src}/{$rel}");
            }
        }

        $lockBefore = $this->hashFile($this->root . '/server/composer.lock');
        $moved = [];
        $ranComposer = false;
        try {
            $this->swapIn($src, $backup, $moved);
            $this->fixPermissions();
            if ($this->hashFile($this->root . '/server/composer.lock') !== $lockBefore
                || !is_file($this->root . '/server/vendor/autoload.php')) {
                $ranComposer = true;
                $this->composerInstall();
            }
            $this->selfTest();
        } catch (\Throwable $e) {
            $this->rollback($backup, $moved);
            if ($ranComposer) { // vendor/ now matches the new lock file — bring it back in line
                try { $this->composerInstall(); } catch (\Throwable) { /* best effort */ }
            }
            $this->rrmdir($staging);
            $this->rrmdir($backup);
            throw new \RuntimeException($e->getMessage() . ' (the previous version was restored)', 0, $e);
        }

        $this->writeBuild(['repo' => $repo, 'commit' => $commit, 'installed_at' => date('c'), 'source' => 'in-app update']);
        // Keep the replaced version as .update/previous for a manual rollback.
        $this->rrmdir($work . '/previous');
        @rename($backup, $work . '/previous');
        $this->rrmdir($staging);
        return $commit;
    }

    private function download(string $url, string $dest): void
    {
        if (!in_array('https', stream_get_wrappers(), true)) {
            throw new \RuntimeException('PHP cannot open HTTPS URLs (enable the openssl extension)');
        }
        $ctx = stream_context_create(['http' => [
            'timeout'         => 60,
            'follow_location' => 1,
            'max_redirects'   => 5,
            'user_agent'      => 'SayScript-updater',
            'ignore_errors'   => true,
        ]]);
        $in = @fopen($url, 'rb', false, $ctx);
        if ($in === false) {
            throw new \RuntimeException("Download failed: {$url}");
        }
        $status = 0;
        foreach ((array)(stream_get_meta_data($in)['wrapper_data'] ?? []) as $h) {
            if (preg_match('#^HTTP/\S+\s+(\d{3})#', (string)$h, $m)) {
                $status = (int)$m[1]; // the last status line wins (after redirects)
            }
        }
        if ($status !== 200) {
            fclose($in);
            throw new \RuntimeException("Download failed (HTTP {$status}): {$url}");
        }
        $out = @fopen($dest, 'wb');
        if ($out === false) {
            fclose($in);
            throw new \RuntimeException("Cannot write {$dest}");
        }
        $bytes = stream_copy_to_stream($in, $out, self::MAX_DOWNLOAD_BYTES + 1);
        fclose($in);
        fclose($out);
        if ($bytes === false || $bytes === 0 || $bytes > self::MAX_DOWNLOAD_BYTES) {
            @unlink($dest);
            throw new \RuntimeException('Download failed or archive too large');
        }
    }

    private function extract(string $archive, string $dest, bool $zip): void
    {
        if ($zip) {
            $z = new \ZipArchive();
            if ($z->open($archive) !== true) {
                throw new \RuntimeException('Downloaded archive is not a valid zip');
            }
            for ($i = 0; $i < $z->numFiles; $i++) {
                $name = (string)$z->getNameIndex($i);
                if ($name === '' || $name[0] === '/' || str_contains($name, '\\') || str_contains($name, ':')
                    || preg_match('#(^|/)\.\.(/|$)#', $name)) {
                    $z->close();
                    throw new \RuntimeException("Unsafe path in archive: {$name}");
                }
            }
            $ok = $z->extractTo($dest);
            $z->close();
            if (!$ok) {
                throw new \RuntimeException('Could not extract the update archive');
            }
            return;
        }
        try {
            (new \PharData($archive))->extractTo($dest, null, true);
        } catch (\Throwable $e) {
            throw new \RuntimeException('Could not extract the update archive: ' . $e->getMessage());
        }
    }

    /** GitHub archives wrap everything in one "<repo>-<sha>/" folder. */
    private function findTree(string $staging): string
    {
        if (is_file("{$staging}/extension/manifest.json")) {
            return $staging;
        }
        foreach (scandir($staging) ?: [] as $e) {
            if ($e !== '.' && $e !== '..' && is_file("{$staging}/{$e}/extension/manifest.json")) {
                return "{$staging}/{$e}";
            }
        }
        throw new \RuntimeException('The downloaded version does not look like SayScript (no extension/manifest.json)');
    }

    private function validateTree(string $src): void
    {
        foreach (self::REQUIRED as $rel) {
            if (!file_exists("{$src}/{$rel}")) {
                throw new \RuntimeException("The downloaded version is incomplete (missing {$rel})");
            }
        }
        if (!is_array(json_decode((string)file_get_contents("{$src}/extension/manifest.json"), true))) {
            throw new \RuntimeException('The downloaded extension/manifest.json is not valid JSON');
        }
        $this->lintTree($src);
    }

    /** php -l every server PHP file — a syntax error must never reach the restart. */
    private function lintTree(string $base): void
    {
        $files = ["{$base}/server/server.php"];
        $it = new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator("{$base}/server/src", \FilesystemIterator::SKIP_DOTS));
        foreach ($it as $f) {
            if ($f->isFile() && str_ends_with($f->getFilename(), '.php')) {
                $files[] = $f->getPathname();
            }
        }
        foreach ($files as $file) {
            [$code, $out] = $this->run([PHP_BINARY, '-l', $file], null, 30);
            if ($code !== 0) {
                throw new \RuntimeException('PHP syntax check failed: ' . $this->tail($out));
            }
        }
    }

    /**
     * Move every managed item of the current install into $backup and the new
     * one into place. $moved records what happened so rollback() can undo it.
     */
    private function swapIn(string $src, string $backup, array &$moved): void
    {
        foreach (array_merge(self::MANAGED_DIRS, self::MANAGED_FILES) as $rel) {
            $cur = "{$this->root}/{$rel}";
            $new = "{$src}/{$rel}";
            $hasOld = file_exists($cur);
            $hasNew = file_exists($new);
            if (!$hasOld && !$hasNew) {
                continue;
            }
            // Record before acting, so a half-done step is still rolled back.
            $moved[] = ['rel' => $rel, 'old' => $hasOld, 'new' => false];
            $i = count($moved) - 1;
            if ($hasOld) {
                $this->move($cur, "{$backup}/{$rel}");
            }
            if ($hasNew) {
                $this->move($new, $cur);
                $moved[$i]['new'] = true;
            }
        }
    }

    private function rollback(string $backup, array $moved): void
    {
        foreach (array_reverse($moved) as $m) {
            $cur = "{$this->root}/{$m['rel']}";
            if ($m['new']) {
                is_dir($cur) ? $this->rrmdir($cur) : @unlink($cur);
            }
            if ($m['old'] && file_exists("{$backup}/{$m['rel']}")) {
                try { $this->move("{$backup}/{$m['rel']}", $cur); } catch (\Throwable) { /* keep going */ }
            }
        }
    }

    /** rename() (atomic, keeps open file handles valid), copy+delete as fallback. */
    private function move(string $from, string $to): void
    {
        $dir = dirname($to);
        if (!is_dir($dir) && !@mkdir($dir, 0777, true)) {
            throw new \RuntimeException("Cannot create {$dir}");
        }
        if (@rename($from, $to)) {
            return;
        }
        if (is_dir($from)) {
            $this->rcopy($from, $to);
            $this->rrmdir($from);
        } elseif (@copy($from, $to)) {
            @unlink($from);
        } else {
            throw new \RuntimeException("Cannot replace {$to}");
        }
    }

    /** Zip archives do not carry the executable bit. */
    private function fixPermissions(): void
    {
        if (PHP_OS_FAMILY === 'Windows') {
            return;
        }
        foreach (['install.sh', 'start.sh'] as $f) {
            if (is_file("{$this->root}/{$f}")) {
                @chmod("{$this->root}/{$f}", 0755);
            }
        }
    }

    /* ----------------------------------------------------------------- git mode */

    private function updateGit(): string
    {
        [$code, $out] = $this->run(['git', '-C', $this->root, 'status', '--porcelain', '--untracked-files=no']);
        if ($code !== 0) {
            throw new \RuntimeException('git status failed: ' . $this->tail($out));
        }
        if (trim($out) !== '') {
            throw new \RuntimeException('The git checkout has local changes — commit or stash them first (git status)');
        }
        $old = $this->gitHead();
        $lockBefore = $this->hashFile($this->root . '/server/composer.lock');

        $env = getenv();
        $env['GIT_TERMINAL_PROMPT'] = '0';
        [$code, $out] = $this->run(['git', '-C', $this->root, 'pull', '--ff-only'], null, 180, $env);
        if ($code !== 0) {
            throw new \RuntimeException('git pull --ff-only failed: ' . $this->tail($out));
        }
        $new = $this->gitHead() ?? '';
        if ($new === $old) {
            throw new \RuntimeException('Already up to date — nothing was pulled');
        }
        $ranComposer = false;
        try {
            if ($this->hashFile($this->root . '/server/composer.lock') !== $lockBefore) {
                $ranComposer = true;
                $this->composerInstall();
            }
            $this->lintTree($this->root);
            $this->selfTest();
        } catch (\Throwable $e) {
            if ($old !== null) {
                $this->run(['git', '-C', $this->root, 'reset', '--hard', $old]);
                if ($ranComposer) {
                    try { $this->composerInstall(); } catch (\Throwable) { /* best effort */ }
                }
            }
            throw new \RuntimeException($e->getMessage() . ' (the previous commit was restored)', 0, $e);
        }
        return $new;
    }

    private function isGit(): bool
    {
        return file_exists($this->root . '/.git');
    }

    private function gitHead(): ?string
    {
        [$code, $out] = $this->run(['git', '-C', $this->root, 'rev-parse', 'HEAD']);
        $sha = trim($out);
        return $code === 0 && preg_match('/^[0-9a-f]{40}$/', $sha) ? $sha : null;
    }

    /* ----------------------------------------------------------------- shared steps */

    /** @return array{0: bool, 1: ?string} */
    private function capability(string $mode): array
    {
        if (!is_writable($this->root)) {
            return [false, "The app folder is not writable: {$this->root}"];
        }
        if ($mode === 'git') {
            [$code] = $this->run(['git', '--version']);
            return $code === 0 ? [true, null] : [false, 'git is not available to the server'];
        }
        if (!in_array('https', stream_get_wrappers(), true)) {
            return [false, 'PHP cannot download over HTTPS (enable the openssl extension)'];
        }
        if (!class_exists(\ZipArchive::class) && !(class_exists(\PharData::class) && extension_loaded('zlib'))) {
            return [false, 'PHP cannot unpack archives (enable the zip extension)'];
        }
        return [true, null];
    }

    private function composerInstall(): void
    {
        $serverDir = $this->root . '/server';
        $cmd = null;
        foreach (['tools/composer.phar', 'runtime/composer.phar'] as $rel) {
            if (is_file("{$this->root}/{$rel}")) {
                $cmd = [PHP_BINARY, "{$this->root}/{$rel}"];
                break;
            }
        }
        if ($cmd === null) {
            [$code] = $this->run(['composer', '--version']);
            if ($code !== 0) {
                throw new \RuntimeException('Dependencies changed but Composer was not found');
            }
            $cmd = ['composer'];
        }
        $env = getenv();
        $env['COMPOSER_NO_INTERACTION'] = '1';
        [$code, $out] = $this->run(array_merge($cmd, ['install', '--no-dev', '--no-interaction', '--no-progress']), $serverDir, 600, $env);
        if ($code !== 0) {
            throw new \RuntimeException('composer install failed: ' . $this->tail($out));
        }
    }

    /** Boot the NEW server code far enough to load every class, without binding the port. */
    private function selfTest(): void
    {
        [$code, $out] = $this->run([PHP_BINARY, $this->root . '/server/server.php', '--self-test'], $this->root . '/server', 30);
        if ($code !== 0 || !str_contains($out, 'self-test ok')) {
            throw new \RuntimeException('The new server failed its self-test: ' . $this->tail($out));
        }
    }

    /**
     * Run a command (argv array, no shell) with a timeout.
     * @return array{0: int, 1: string} exit code (-1 not started, -2 timed out) and combined output
     */
    private function run(array $cmd, ?string $cwd = null, int $timeout = 60, ?array $env = null): array
    {
        $outFile = tempnam(sys_get_temp_dir(), 'sayscript');
        $proc = @proc_open($cmd, [0 => ['pipe', 'r'], 1 => ['file', $outFile, 'w'], 2 => ['redirect', 1]], $pipes, $cwd, $env);
        if (!is_resource($proc)) {
            @unlink($outFile);
            return [-1, 'could not start ' . $cmd[0]];
        }
        fclose($pipes[0]);
        $deadline = microtime(true) + $timeout;
        $code = -1;
        while (true) {
            $st = proc_get_status($proc);
            if (!$st['running']) {
                $code = (int)$st['exitcode'];
                break;
            }
            if (microtime(true) > $deadline) {
                proc_terminate($proc, 9);
                $code = -2;
                break;
            }
            usleep(50000);
        }
        proc_close($proc);
        $out = (string)@file_get_contents($outFile);
        @unlink($outFile);
        return [$code, $code === -2 ? $out . "\n(timed out)" : $out];
    }

    private function tail(string $out, int $lines = 6): string
    {
        $all = preg_split('/\r\n|\r|\n/', trim($out)) ?: [];
        return implode(' | ', array_slice($all, -$lines));
    }

    private function hashFile(string $path): ?string
    {
        return is_file($path) ? (string)hash_file('sha256', $path) : null;
    }

    private function manifestVersion(): ?string
    {
        $m = json_decode((string)@file_get_contents($this->root . '/extension/manifest.json'), true);
        return is_array($m) && isset($m['version']) ? (string)$m['version'] : null;
    }

    private function readBuild(): array
    {
        $b = json_decode((string)@file_get_contents($this->root . '/' . self::BUILD_FILE), true);
        return is_array($b) ? $b : [];
    }

    private function writeBuild(array $data): void
    {
        @file_put_contents($this->root . '/' . self::BUILD_FILE, json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n");
    }

    private function rcopy(string $from, string $to): void
    {
        if (!is_dir($to)) {
            @mkdir($to, 0777, true);
        }
        foreach (scandir($from) ?: [] as $e) {
            if ($e === '.' || $e === '..') {
                continue;
            }
            $a = "{$from}/{$e}";
            $b = "{$to}/{$e}";
            if (is_dir($a) && !is_link($a)) {
                $this->rcopy($a, $b);
            } elseif (!@copy($a, $b)) {
                throw new \RuntimeException("Cannot copy {$a}");
            }
        }
    }

    private function rrmdir(string $dir): void
    {
        if (is_link($dir) || is_file($dir)) {
            @unlink($dir);
            return;
        }
        if (!is_dir($dir)) {
            return;
        }
        foreach (scandir($dir) ?: [] as $e) {
            if ($e !== '.' && $e !== '..') {
                $this->rrmdir("{$dir}/{$e}");
            }
        }
        @rmdir($dir);
    }
}
