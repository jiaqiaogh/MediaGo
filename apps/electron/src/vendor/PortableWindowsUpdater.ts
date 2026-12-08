import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, mkdtemp, open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

const repository = "jiaqiaogh/MediaGo";
const downloadBranch = "DownLoad";
const assetName = "MediaGo.exe";
const versionPattern = /^v?(\d+)\.(\d+)\.(\d+)-custom\.(\d+)$/;
const maximumBytes = 2 * 1024 ** 3;

type ReleaseAsset = {
  name: string;
  size: number;
  digest: string | null;
  browser_download_url: string;
};

type Release = {
  tag_name: string;
  target_commitish: string;
  draft: boolean;
  assets: ReleaseAsset[];
};

function versionParts(version: string): number[] {
  return versionPattern.exec(version)?.slice(1).map(Number) ?? [];
}

function compareVersions(left: number[], right: number[]): number {
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

async function verifyWindowsExecutable(file: string): Promise<void> {
  const handle = await open(file, "r");
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || header.toString("ascii", 0, 2) !== "MZ") {
      throw new Error("The update is not a Windows executable.");
    }
    const pe = Buffer.alloc(6);
    const result = await handle.read(pe, 0, pe.length, header.readUInt32LE(60));
    // NSIS uses an x86 loader even when the bundled Electron application is x64.
    if (result.bytesRead !== pe.length || pe.readUInt32LE(0) !== 0x4550 ||
        ![0x014c, 0x8664].includes(pe.readUInt16LE(4))) {
      throw new Error("The update is not a compatible Windows executable.");
    }
  } finally {
    await handle.close();
  }
}

export const restartScript = String.raw`
$ErrorActionPreference = 'Stop'
$installed = $false
$started = $false
$exe = $env:MEDIAGO_UPDATE_EXE
$staged = $env:MEDIAGO_UPDATE_STAGED
$exeDirectory = [IO.Path]::GetDirectoryName($exe)
$stagingDirectory = [IO.Path]::GetDirectoryName($staged)
$backup = Join-Path $stagingDirectory 'previous.exe'
$ready = Join-Path $stagingDirectory 'ready.txt'
$helperReady = Join-Path $stagingDirectory 'helper-started.txt'
$env:MEDIAGO_UPDATE_READY = $ready
$log = Join-Path $exeDirectory 'MediaGo-update.log'

function Write-UpdateLog([string]$message) {
  try { Add-Content -LiteralPath $log -Value ("{0:o} {1}" -f [DateTime]::Now, $message) }
  catch { Write-Verbose $_.Exception.Message }
}

try {
  Write-UpdateLog "Waiting for MediaGo PID $env:MEDIAGO_UPDATE_PID to exit."
  [IO.File]::WriteAllText($helperReady, "ready")
  $old = Get-Process -Id ([int]$env:MEDIAGO_UPDATE_PID) -ErrorAction SilentlyContinue
  if ($old -and -not $old.WaitForExit(30000)) { throw 'MediaGo did not exit in time.' }

  $launcher = Get-Process -Id ([int]$env:MEDIAGO_UPDATE_LAUNCHER_PID) -ErrorAction SilentlyContinue
  if ($launcher -and $launcher.Path -eq $exe) {
    Write-UpdateLog "Waiting for the old portable launcher (PID $($launcher.Id))."
    if (-not $launcher.WaitForExit(30000)) { throw 'The old portable launcher did not exit in time.' }
  }

  Write-UpdateLog 'Replacing the portable EXE.'
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    try {
      [IO.File]::Replace($staged, $exe, $backup)
      $installed = $true
      break
    } catch [IO.IOException] {
      if ($attempt -eq 39) { throw }
      Start-Sleep -Milliseconds 500
    }
  }

  Remove-Item Env:PORTABLE_EXECUTABLE_FILE,Env:PORTABLE_EXECUTABLE_DIR,Env:PORTABLE_EXECUTABLE_APP_FILENAME -ErrorAction SilentlyContinue
  $new = Start-Process -FilePath $exe -WorkingDirectory $exeDirectory -PassThru
  Write-UpdateLog "Started the new portable launcher (PID $($new.Id)). Waiting for the main window."
  $deadline = [DateTime]::UtcNow.AddSeconds(90)
  while ((Get-Content -LiteralPath $ready -Raw -ErrorAction SilentlyContinue) -ne $env:MEDIAGO_UPDATE_EXPECT_VERSION) {
    if ($new.HasExited) { throw "The new MediaGo launcher exited before the main window was ready (code $($new.ExitCode))." }
    if ([DateTime]::UtcNow -ge $deadline) {
      throw 'The new MediaGo window did not report ready. The previous EXE backup was kept.'
    }
    Start-Sleep -Milliseconds 250
  }

  $started = $true
  Write-UpdateLog "The new MediaGo main window confirmed startup."
  Remove-Item -LiteralPath $backup -Force
  Remove-Item -LiteralPath $ready -Force
  Remove-Item -LiteralPath $helperReady -Force
  Remove-Item -LiteralPath $stagingDirectory -Force
  Write-UpdateLog "Removed the update package and backup."
} catch {
  $failure = $_.Exception.Message
  Write-UpdateLog $failure
  if ($installed -and -not $started -and (-not $new -or $new.HasExited) -and (Test-Path -LiteralPath $backup)) {
    try {
      [IO.File]::Replace($backup, $exe, [NullString]::Value)
      Remove-Item Env:MEDIAGO_UPDATE_READY,Env:MEDIAGO_UPDATE_EXPECT_VERSION -ErrorAction SilentlyContinue
      Start-Process -FilePath $exe -WorkingDirectory $exeDirectory
      Write-UpdateLog "Restored and started the previous version."
    } catch {
      Write-UpdateLog "Rollback failed: $($_.Exception.Message)"
    }
  }
  $shell = New-Object -ComObject WScript.Shell
  $null = $shell.Popup("$failure

Log: $log", 20, 'MediaGo Update', 16)
  exit 1
}
`;

export default class PortableWindowsUpdater {
  private available: (ReleaseAsset & { tag: string }) | undefined;
  private staged: { file: string; version: string } | undefined;
  private downloading: Promise<void> | undefined;
  private checking: Promise<boolean> | undefined;
  private checkedAt = 0;
  private restarting = false;

  constructor(
    private readonly currentVersion: string,
    private readonly executable: string,
  ) {}

  get availableVersion(): string | undefined {
    return this.available?.tag;
  }

  check(): Promise<boolean> {
    if (this.checking) return this.checking;
    if (Date.now() - this.checkedAt < 55_000) {
      return Promise.resolve(Boolean(this.available));
    }
    this.checking = this.findUpdate().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async findUpdate(): Promise<boolean> {
    const current = versionParts(this.currentVersion);
    if (current.length !== 4) throw new Error("Unknown MediaGo version.");
    const response = await fetch(
      `https://api.github.com/repos/${repository}/releases?per_page=30`,
      { signal: AbortSignal.timeout(12_000), headers: { Accept: "application/vnd.github+json" } },
    );
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
    const releases = await response.json() as Release[];
    let best = current;
    let available: typeof this.available;
    for (const release of releases) {
      const version = versionParts(release.tag_name);
      if (release.draft || release.target_commitish !== downloadBranch ||
          version.length !== 4 || compareVersions(version, best) <= 0) continue;

      const asset = release.assets.find((item) => item.name === assetName);
      const url = `https://github.com/${repository}/releases/download/${release.tag_name}/${assetName}`;
      if (!asset || asset.browser_download_url !== url ||
          !/^sha256:[0-9a-f]{64}$/i.test(asset.digest ?? "") ||
          !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maximumBytes) continue;

      available = { ...asset, tag: release.tag_name };
      best = version;
    }
    this.available = available;
    this.checkedAt = Date.now();
    return Boolean(available);
  }

  download(onProgress: (percent: number) => void): Promise<void> {
    if (this.staged) return Promise.resolve();
    if (this.downloading) return this.downloading;
    if (!this.available) return Promise.reject(new Error("No update is available."));
    this.downloading = this.stage(this.available, onProgress).finally(() => {
      this.downloading = undefined;
    });
    return this.downloading;
  }

  private async stage(asset: ReleaseAsset & { tag: string }, onProgress: (percent: number) => void): Promise<void> {
    const folder = await mkdtemp(path.join(path.dirname(this.executable), ".mediago-update-"));
    const file = path.join(folder, assetName);
    try {
      const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(600_000) });
      if (!response.ok || !response.body || new URL(response.url).protocol !== "https:") {
        throw new Error(`Could not download the GitHub asset (HTTP ${response.status}).`);
      }

      const hash = createHash("sha256");
      let size = 0;
      let lastPercent = -1;
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > asset.size) return callback(new Error("The update exceeds its expected size."));
          hash.update(chunk);
          const percent = Math.min(99, Math.floor(size * 100 / asset.size));
          if (percent !== lastPercent) {
            lastPercent = percent;
            onProgress(percent);
          }
          callback(null, chunk);
        },
      });
      await pipeline(response.body, verify, createWriteStream(file, { flags: "wx" }));
      if (size !== asset.size || `sha256:${hash.digest("hex")}` !== asset.digest?.toLowerCase()) {
        throw new Error("The update failed SHA-256 verification.");
      }
      await verifyWindowsExecutable(file);
      this.staged = { file, version: asset.tag.replace(/^v/, "") };
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async restart(): Promise<void> {
    if (this.restarting) throw new Error("MediaGo is already restarting.");
    const cwd = path.dirname(this.executable);
    const log = path.join(cwd, "MediaGo-update.log");
    await appendFile(log, `${new Date().toISOString()} Installation confirmed in MediaGo.\n`).catch(() => {});
    if (!this.staged) throw new Error("The verified update package is not ready to restart.");
    if (this.restarting) throw new Error("MediaGo is already restarting.");
    this.restarting = true;
    const powershell = path.win32.join(
      process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    );
    try {
      const helperReady = path.join(path.dirname(this.staged.file), "helper-started.txt");
      await rm(helperReady, { force: true });
      const child = spawn(powershell, [
        "-NoProfile", "-NonInteractive", "-EncodedCommand",
        Buffer.from(restartScript, "utf16le").toString("base64"),
      ], {
        // Keep the helper outside the old launcher’s extraction directory.
        cwd,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: {
          ...process.env,
          MEDIAGO_UPDATE_PID: String(process.pid),
          MEDIAGO_UPDATE_EXE: this.executable,
          MEDIAGO_UPDATE_STAGED: this.staged.file,
          MEDIAGO_UPDATE_EXPECT_VERSION: this.staged.version,
          MEDIAGO_UPDATE_LAUNCHER_PID: String(process.ppid),
        },
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await stat(helperReady).then(() => true, () => false)) {
          child.unref();
          return;
        }
        if (child.exitCode !== null) break;
        await delay(100);
      }
      child.kill();
      throw new Error("The Windows update helper did not start. MediaGo was left open.");
    } catch (error) {
      this.restarting = false;
      await appendFile(log, `${new Date().toISOString()} ${String(error)}\n`).catch(() => {});
      throw error;
    }
  }
}
