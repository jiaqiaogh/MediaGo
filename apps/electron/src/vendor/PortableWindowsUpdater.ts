import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, open, rm, stat } from "node:fs/promises";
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
    const packagedHelper = path.join(process.resourcesPath, "bin", "mediago-portable-update.exe");
    const helperDirectory = path.join(cwd, "data");
    const helper = path.join(helperDirectory, "mediago-portable-update.exe");
    try {
      const helperReady = path.join(path.dirname(this.staged.file), "helper-started.txt");
      await rm(helperReady, { force: true });
      await mkdir(helperDirectory, { recursive: true });
      await copyFile(packagedHelper, helper);
      const child = spawn(helper, [], {
        // Keep the helper outside the old portable launcher's extraction directory.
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
