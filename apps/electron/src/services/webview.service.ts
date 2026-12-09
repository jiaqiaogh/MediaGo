import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { ElectronBlocker } from "@ghostery/adblocker-electron";
import { provide } from "@inversifyjs/binding-decorators";
import { i18n } from "../core/i18n";
import {
  type Event,
  type HandlerDetails,
  session,
  WebContentsView,
} from "electron";
import isDev from "electron-is-dev";
import { inject, injectable } from "inversify";
import {
  isDeeplink,
  mobileUA,
  PERSIST_WEBVIEW,
  PRIVACY_WEBVIEW,
  pcUA,
  pluginUrl,
} from "../utils";
import ElectronLogger from "../vendor/ElectronLogger";
import GoConfigCache from "./go-config-cache";
import BrowserWindow from "../windows/browser.window";
import MainWindow from "../windows/main.window";
import { SniffingHelper, type SourceParams } from "./sniffing-helper.service";

import { backgroundSniff, stopBackgroundSniff } from "./background-sniff";

const require = createRequire(import.meta.url);

const preload = require.resolve("@mediago/electron-preload");

@injectable()
@provide()
export default class WebviewService {
  private view: WebContentsView | null = null;
  private blocker?: ElectronBlocker;
  private defaultSession: string;
  private fitTimer?: ReturnType<typeof setTimeout>;
  private fitRequest = 0;
  private attachedWindow: Electron.BrowserWindow | null = null;

  constructor(
    @inject(MainWindow)
    private readonly mainWindow: MainWindow,
    @inject(ElectronLogger)
    private readonly logger: ElectronLogger,
    @inject(BrowserWindow)
    private readonly browserWindow: BrowserWindow,
    @inject(GoConfigCache)
    private readonly configCache: GoConfigCache,
    @inject(SniffingHelper)
    private readonly sniffingHelper: SniffingHelper,
  ) {
    // Initialize the blocker
    this.initBlocker();

    const { useProxy, proxy, privacy } = this.configCache.store;

    this.sniffingHelper.start(privacy);
    this.sniffingHelper.on("source", this.onSource);

    this.setDefaultSession(privacy, true);
    this.setProxy(useProxy, proxy);
  }

  async init(): Promise<void> {
    if (this.view) return;

    this.view = new WebContentsView({
      webPreferences: {
        partition: this.defaultSession,
        preload: preload,
      },
    });

    if (isDev) {
      this.view.webContents.openDevTools();
    }

    this.view.setBackgroundColor("#fff");
    const { isMobile, audioMuted } = this.configCache.store;
    this.setAudioMuted(audioMuted);
    this.setUserAgent(isMobile);

    this.view.webContents.on("dom-ready", this.onDomReady);
    this.view.webContents.on("did-navigate", this.onDidNavigate);
    this.view.webContents.on("did-fail-load", this.onDidFailLoad);
    this.view.webContents.on("did-navigate-in-page", this.onDidNavigateInPage);
    this.view.webContents.on("page-title-updated", this.onPageTitleUpdated);
    this.view.webContents.on("will-navigate", this.onWillNavigate);
    this.view.webContents.setWindowOpenHandler(this.onOpenNewWindow);
  }

  onWillNavigate = (e: Event, url: string) => {
    if (isDeeplink(url)) {
      e.preventDefault();
    }
  };

  onDomReady = () => {
    if (!this.view) return;
    this.scheduleFit();
    const pageInfo = this.getPageInfo();
    this.sniffingHelper.update(pageInfo);
    this.window?.webContents.send("browser:domReady", pageInfo);
  };

  onDidNavigate = async () => {
    if (!this.view) return;
    const pageInfo = this.getPageInfo();
    this.sniffingHelper.update(pageInfo);
    this.window?.webContents.send("browser:didNavigate", pageInfo);

    try {
      const content = await readFile(pluginUrl, "utf-8");
      await this.view.webContents.executeJavaScript(content);
    } catch {
      // empty
    }

    this.sniffingHelper.checkPageInfo();
  };

  onDidFailLoad = (e: Event, code: number, desc: string) => {
    this.window?.webContents.send("browser:failLoad", { code, desc });
    this.logger.error(`[Webview] fail load: ${code} ${desc}`);
  };

  onDidNavigateInPage = () => {
    if (!this.view) return;
    const pageInfo = this.getPageInfo();
    this.sniffingHelper.update(pageInfo);
    this.sniffingHelper.checkPageInfo();
    this.window?.webContents.send("browser:didNavigateInPage", pageInfo);
  };

  onPageTitleUpdated = () => {
    if (!this.view) return;
    const pageInfo = this.getPageInfo();
    this.sniffingHelper.update(pageInfo);
  };

  onOpenNewWindow = ({ url }: HandlerDetails) => {
    this.loadURL(url);

    return { action: "deny" } as { action: "deny" };
  };

  onSource = async (item: SourceParams) => {
    if (!this.view) return;
    // Send to the window for processing
    // Previously addDownloadTask was called here; now handled by Go server
    this.window?.webContents.send("browser:sourceDetected", item);
  };

  probeSource(sender: Electron.WebContents, url: string) {
    const { isMobile, useProxy, proxy } = this.configCache.store;
    const rules = useProxy && proxy
      ? (/^https?:\/\//i.test(proxy) ? proxy : `http://${proxy}`)
      : "";
    return backgroundSniff(sender, url, isMobile, rules);
  }

  cancelSourceProbe(sender: Electron.WebContents) {
    stopBackgroundSniff(sender);
  }

  async episodeLinks(): Promise<{ episode: number; url: string }[]> {
    if (!this.view) return [];
    const current = new URL(this.view.webContents.getURL());
    if (!["http:", "https:"].includes(current.protocol)) return [];
    const key = ["episode", "ep"].find(k => /^\d+$/.test(current.searchParams.get(k) || ""));
    if (!key) return [];
    const raw: unknown = await this.view.webContents.executeJavaScript(
      "Array.from(document.querySelectorAll('a[href]'), a => a.href).slice(0, 5000)"
    );
    if (!Array.isArray(raw)) return [];
    const found = new Map<number, string>();
    for (const href of [current.href, ...raw]) {
      if (typeof href !== "string") continue;
      try {
        const u = new URL(href);
        if (u.origin !== current.origin || u.pathname !== current.pathname) continue;
        const value = u.searchParams.get(key) || "";
        if (!/^\d+$/.test(value)) continue;
        const n = Number(value);
        if (!Number.isSafeInteger(n) || n < 1 || n > 10000) continue;
        found.set(n, u.href);
      } catch { /* ignore invalid links */ }
    }
    return [...found].sort((a, b) => a[0] - b[0]).map(([episode, url]) => ({ episode, url }));
  }

  getPageInfo() {
    if (!this.view) {
      throw new Error(i18n.t("browserViewNotFound"));
    }
    return {
      title: this.view.webContents.getTitle(),
      url: this.view.webContents.getURL(),
    };
  }

  getBounds(): Electron.Rectangle {
    if (!this.view) {
      throw new Error(i18n.t("browserViewNotFound"));
    }
    return this.view.getBounds();
  }

  setBounds(bounds: Electron.Rectangle): void {
    if (!this.view) return;
    const previousWidth = this.view.getBounds().width;
    this.view.setBounds(bounds);
    if (previousWidth !== bounds.width) this.scheduleFit();
  }

  private scheduleFit(): void {
    clearTimeout(this.fitTimer);
    const request = ++this.fitRequest;
    this.fitTimer = setTimeout(() => {
      void this.fitPage(request).catch((error) => {
        this.logger.info("[Webview] Could not fit page:", error);
      });
    }, 120);
  }

  private async fitPage(request: number): Promise<void> {
    const view = this.view;
    if (!view || view.getBounds().width <= 0) return;
    const contents = view.webContents;
    if (!/^https?:/.test(contents.getURL())) return;

    contents.setZoomFactor(1);
    const dimensions: unknown = await contents.executeJavaScript(`
      new Promise(resolve => requestAnimationFrame(() => resolve([
        document.documentElement.clientWidth,
        Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0)
      ])))
    `);
    if (request !== this.fitRequest || this.view !== view ||
        !Array.isArray(dimensions) || dimensions.length !== 2) return;
    const [viewport, width] = dimensions;
    if (typeof viewport !== "number" || typeof width !== "number" ||
        !Number.isFinite(viewport) || !Number.isFinite(width) || viewport <= 0) return;
    if (width > viewport + 2) contents.setZoomFactor(Math.max(0.25, viewport / width));
  }

  async hideVideos(): Promise<void> {
    const contents = this.view?.webContents;
    if (!contents) return;
    const root = contents.mainFrame;
    await Promise.allSettled(root.framesInSubtree.map((frame) => frame.executeJavaScript(`
      (() => {
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
        for (const video of document.querySelectorAll("video")) video.pause();
        const style = document.createElement("style");
        style.id = "mediago-hide-page-videos";
        if (document.getElementById(style.id)) return;
        style.textContent = "video { visibility: hidden !important; }";
        (document.head || document.documentElement).append(style);
      })();
    `)));
  }

  setBackgroundColor(color: string): void {
    if (!this.view) return;
    this.view.setBackgroundColor(color);
  }

  show() {
    const window = this.window;
    if (!this.view || !window || window === this.attachedWindow) return;
    this.hide();
    window.contentView.addChildView(this.view);
    this.attachedWindow = window;
  }

  hide() {
    if (this.view && this.attachedWindow && !this.attachedWindow.isDestroyed()) {
      this.attachedWindow.contentView.removeChildView(this.view);
    }
    this.attachedWindow = null;
  }

  loadURL(url: string) {
    // Start loading url
    if (!this.view) {
      this.init();
    }
    if (!this.view) return;

    // 1. Stop current navigation
    this.view.webContents.stop();

    // 2. Load a new url
    this.view.webContents.loadURL(url);
  }

  async goBack() {
    if (!this.view) {
      throw new Error(i18n.t("browserViewNotFound"));
    }
    const { webContents } = this.view;
    if (webContents.navigationHistory.canGoBack()) {
      webContents.navigationHistory.goBack();
      return true;
    } else {
      this.destroyView();
      return false;
    }
  }

  async reload() {
    if (!this.view) {
      throw new Error(i18n.t("browserViewNotFound"));
    }
    this.view.webContents.reload();
  }

  async goHome() {
    if (!this.view) {
      throw new Error(i18n.t("browserViewNotFound"));
    }
    this.view.webContents.stop();
    this.view.webContents.clearHistory();
    this.destroyView();
  }

  get window() {
    if (this.browserWindow.window) return this.browserWindow.window;
    if (this.mainWindow.window) return this.mainWindow.window;

    this.logger.error("Current window not found");
    return null;
  }

  private get session() {
    return session.fromPartition(this.defaultSession);
  }

  private enableProxy(proxy: string) {
    if (!proxy) {
      this.logger.error(`[Proxy] proxy address is empty`);
      return;
    }

    // Process the validity of the proxy address
    // Support http/https/socks5 proxies; default to http if no scheme provided
    if (!/^(https?|socks5):\/\//i.test(proxy)) {
      proxy = `http://${proxy}`;
    }

    this.session.setProxy({ proxyRules: proxy });
    this.logger.info(`[Proxy] enable proxy: ${proxy}`);
  }

  private disableProxy() {
    this.session.setProxy({ proxyRules: "" });
    this.logger.info(`[Proxy] disable proxy`);
  }

  setProxy(useProxy: boolean, proxy: string): void {
    if (useProxy) {
      this.enableProxy(proxy);
    } else {
      this.disableProxy();
    }
  }

  setBlocking(enableBlocking: boolean): void {
    if (enableBlocking) {
      this.enableBlocking();
    } else {
      this.disableBlocking();
    }
  }

  async initBlocker() {
    this.blocker = await ElectronBlocker.fromLists(fetch, [
      "https://easylist.to/easylist/easylist.txt",
    ]);

    const enableBlocking = this.configCache.get("blockAds");
    this.setBlocking(enableBlocking);
  }

  private enableBlocking() {
    if (!this.blocker) {
      this.logger.error(`[AdBlocker] enable failed(not initialized)`);
      return;
    }
    if (this.blocker.isBlockingEnabled(this.session)) {
      return;
    }
    this.blocker.enableBlockingInSession(this.session);
    this.logger.info(`[AdBlocker] enable`);
  }

  private disableBlocking() {
    if (!this.blocker) {
      this.logger.error(`[AdBlocker] disable failed(not initialized)`);
      return;
    }
    if (!this.blocker.isBlockingEnabled(this.session)) {
      return;
    }
    this.blocker.disableBlockingInSession(this.session);
    this.logger.info(`[AdBlocker] disable`);
  }

  setAudioMuted(audioMuted?: boolean) {
    if (!this.view) return;
    this.view.webContents.setAudioMuted(audioMuted ? true : false);
    this.logger.info(`Play audio: ${!audioMuted}`);
  }

  setUserAgent(isMobile?: boolean) {
    if (!this.view) return;
    if (isMobile) {
      this.view.webContents.setUserAgent(mobileUA);
    } else {
      this.view.webContents.setUserAgent(pcUA);
    }
    this.logger.info(`[UA] User-Agent: ${isMobile ? "mobile" : "PC"}`);
  }

  async captureView(): Promise<Electron.NativeImage | null> {
    if (!this.view) {
      throw new Error(i18n.t("browserViewNotFound"));
    }
    if (!this.attachedWindow || this.attachedWindow.isDestroyed()) {
      return null;
    }
    return this.view.webContents.capturePage();
  }

  sendToWindow(channel: string, ...args: unknown[]) {
    this.window?.webContents.send(channel, ...args);
  }

  private removeViewListeners() {
    if (!this.view) return;
    const { webContents } = this.view;
    webContents.removeListener("dom-ready", this.onDomReady);
    webContents.removeListener("did-navigate", this.onDidNavigate);
    webContents.removeListener("did-fail-load", this.onDidFailLoad);
    webContents.removeListener(
      "did-navigate-in-page",
      this.onDidNavigateInPage,
    );
    webContents.removeListener("page-title-updated", this.onPageTitleUpdated);
    webContents.removeListener("will-navigate", this.onWillNavigate);
  }

  destroyView() {
    clearTimeout(this.fitTimer);
    this.fitRequest++;
    if (this.view) {
      this.hide();
      this.removeViewListeners();
      this.view.webContents.close();
    }
    this.view = null;
  }

  async clearCache() {
    await this.session.clearCache();
    await this.session.clearStorageData();
  }

  setDefaultSession(isPrivacy = false, init = false) {
    this.logger.info(`[Session] ${isPrivacy ? "Privacy" : "Persist"} Mode`);
    if (isPrivacy) {
      this.defaultSession = PRIVACY_WEBVIEW;
    } else {
      this.defaultSession = PERSIST_WEBVIEW;
    }

    if (this.view) {
      const { useProxy, proxy } = this.configCache.store;
      this.destroyView();
      this.init();
      this.setProxy(useProxy, proxy);
      this.sniffingHelper.start(isPrivacy);
    }

    if (!init) {
      this.window?.webContents.send("browser:privacyChanged");
    }
  }
}
