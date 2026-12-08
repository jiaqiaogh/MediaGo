import { provide } from "@inversifyjs/binding-decorators";
import { type DownloadTask, IpcEvent } from "@mediago/shared-common";
import { type BrowserWindow, WebContentsView } from "electron";
import isDev from "electron-is-dev";
import { inject, injectable } from "inversify";
import { defaultScheme, preloadUrl } from "../utils";
import ElectronLogger from "../vendor/ElectronLogger";

@injectable()
@provide()
export default class OverlayDialogService {
  private view: WebContentsView | null = null;
  private owner: BrowserWindow | null = null;
  private ready = false;
  private pendingData: Omit<DownloadTask, "id">[] | null = null;

  private readonly url = isDev
    ? "http://localhost:8555/download-dialog"
    : `${defaultScheme}://index.html/download-dialog`;

  constructor(
    @inject(ElectronLogger)
    private readonly logger: ElectronLogger,
  ) {}

  async init(): Promise<void> {
    this.view = new WebContentsView({
      webPreferences: {
        preload: preloadUrl,
        transparent: true,
      },
    });

    this.view.setBackgroundColor("#00000000");

    this.view.webContents.on("dom-ready", () => {
      this.ready = true;
      if (this.pendingData) {
        this.view?.webContents.send(
          IpcEvent.browser.showOverlayDialog,
          this.pendingData,
        );
        this.pendingData = null;
      }
    });

    if (isDev) {
      this.view.webContents.openDevTools({ mode: "detach" });
    }

    await this.view.webContents.loadURL(this.url);
  }

  show(data: Omit<DownloadTask, "id">[], owner: BrowserWindow | null): void {
    if (!this.view || !owner || owner.isDestroyed()) {
      this.logger.error("[OverlayDialog] view or window not available");
      return;
    }
    if (this.owner) this.hide();

    this.owner = owner;
    this.onResize();
    owner.contentView.addChildView(this.view);
    owner.on("resize", this.onResize);
    owner.once("closed", this.onOwnerClosed);
    this.view.webContents.focus();

    // Send data to the overlay renderer
    if (this.ready) {
      this.view.webContents.send(IpcEvent.browser.showOverlayDialog, data);
    } else {
      this.pendingData = data;
    }
  }

  hide(): void {
    const owner = this.owner;
    this.owner = null;
    this.pendingData = null;
    if (!owner || owner.isDestroyed()) return;
    owner.removeListener("resize", this.onResize);
    owner.removeListener("closed", this.onOwnerClosed);
    if (this.view) owner.contentView.removeChildView(this.view);
    owner.webContents.focus();
  }

  private onOwnerClosed = () => {
    this.owner = null;
    this.pendingData = null;
  };

  private onResize = () => {
    if (!this.view || !this.owner || this.owner.isDestroyed()) return;
    const { width, height } = this.owner.getContentBounds();
    this.view.setBounds({ x: 0, y: 0, width, height });
  };
}
