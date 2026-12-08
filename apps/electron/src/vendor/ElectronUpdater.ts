import { provide } from "@inversifyjs/binding-decorators";
import { i18n } from "../core/i18n";
import { app } from "electron";
import isDev from "electron-is-dev";
import { autoUpdater } from "electron-updater";
import { inject, injectable } from "inversify";
import GoConfigCache from "../services/go-config-cache";
import MainWindow from "../windows/main.window";
import ElectronLogger from "./ElectronLogger";
import PortableWindowsUpdater from "./PortableWindowsUpdater";

@injectable()
@provide()
export default class UpdateService {
  private portable: PortableWindowsUpdater | undefined;
  constructor(
    @inject(ElectronLogger)
    private readonly logger: ElectronLogger,
    @inject(GoConfigCache)
    private readonly configCache: GoConfigCache,
    @inject(MainWindow)
    private readonly mainWindow: MainWindow,
  ) {}

  async init() {
    if (process.platform === "win32") {
      const executable = process.env.PORTABLE_EXECUTABLE_FILE;
      if (process.arch === "x64" && executable) {
        this.portable = new PortableWindowsUpdater(app.getVersion(), executable);
        const check = () => this.checkPortable(true).catch((error) => {
          this.logger.error("Check for MediaGo updates failed", error);
        });
        setTimeout(check, 5_000).unref();
        setInterval(check, 60_000).unref();
      }
      return;
    }

    const { autoUpgrade, allowBeta } = this.configCache.store;
    autoUpdater.disableWebInstaller = true;
    autoUpdater.logger = this.logger.logger;
    autoUpdater.allowPrerelease = allowBeta;
    if (isDev) {
      autoUpdater.forceDevUpdateConfig = true;
    }
    autoUpdater.on("checking-for-update", () => {
      this.mainWindow.send("update:checking");
    });
    autoUpdater.on("update-available", () => {
      this.mainWindow.send("update:available");
    });
    autoUpdater.on("update-not-available", () => {
      this.mainWindow.send("update:notAvailable");
    });
    autoUpdater.on("download-progress", (progress) => {
      this.logger.info(`progress: ${progress.percent}`);
      this.mainWindow.send("update:downloadProgress", progress);
    });
    autoUpdater.on("update-downloaded", () => {
      this.mainWindow.send("update:downloaded");
    });
    if (autoUpgrade) {
      autoUpdater.autoDownload = true;
      void this.autoUpdate();
    } else {
      autoUpdater.autoDownload = false;
      void this.checkForUpdates();
    }
  }

  async checkForUpdates() {
    setTimeout(async () => {
      try {
        await autoUpdater.checkForUpdates();
      } catch (e) {
        this.logger.error("Check for updates failed", e);
      }
    }, 60_000);
  }

  async autoUpdate() {
    try {
      await autoUpdater.checkForUpdatesAndNotify({
        title: i18n.t("autoUpdateSuccess"),
        body: i18n.t("nextTimeWillAutoInstall"),
      });
    } catch (e) {
      this.logger.error("update error", e);
    }
  }

  async changeAllowBeta(allowBeta: boolean) {
    autoUpdater.allowPrerelease = allowBeta;
  }

  async manualUpdate() {
    if (process.platform !== "win32") {
      return (await autoUpdater.checkForUpdates())?.isUpdateAvailable ?? false;
    }
    return this.checkPortable(false);
  }

  private async checkPortable(background: boolean) {
    if (!this.portable) throw new Error("MediaGo online updates require the Windows x64 portable edition.");
    if (!background) this.mainWindow.send("update:checking");
    const available = await this.portable.check();
    if (available) {
      this.mainWindow.send("update:available", this.portable.availableVersion);
    } else {
      this.mainWindow.send("update:notAvailable");
    }
    if (background && available) {
      this.mainWindow.send("update:offer", this.portable.availableVersion);
    }
    return available;
  }

  async startDownload() {
    if (process.platform !== "win32") {
      await autoUpdater.downloadUpdate();
      return;
    }
    if (!this.portable) throw new Error("MediaGo online updates require the Windows x64 portable edition.");
    await this.portable.download((percent) => {
      this.mainWindow.send("update:downloadProgress", { percent });
    });
    this.mainWindow.send("update:downloaded");
  }

  async install() {
    if (process.platform !== "win32") {
      autoUpdater.quitAndInstall();
      return;
    }
    if (!this.portable) throw new Error("MediaGo online updates require the Windows x64 portable edition.");
    await this.portable.restart();
    app.quit();
  }
}
