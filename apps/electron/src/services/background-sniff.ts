import { BrowserWindow, session, type WebContents } from "electron";
import { matchPageUrl, matchRequestUrl } from "@mediago/shared-common";
import { formatHeaders, mobileUA, pcUA } from "../utils";
import type { SourceParams } from "./sniffing-helper.service";

const pending = new Map<number, () => void>();

export function stopBackgroundSniff(sender: WebContents): void {
  pending.get(sender.id)?.();
}

function resourceType(url: URL) {
  if (!["http:", "https:"].includes(url.protocol) ||
      /\.(?:ts|m4s)$/i.test(url.pathname)) return undefined;
  return matchRequestUrl(url.href)?.type;
}

export async function backgroundSniff(
  sender: WebContents,
  rawUrl: string,
  mobile: boolean,
  proxyRules: string,
): Promise<SourceParams | null> {
  stopBackgroundSniff(sender);
  const url = new URL(rawUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;

  const direct = matchPageUrl(url.href)?.type ?? resourceType(url);
  if (direct) {
    return { url: url.href, documentURL: url.href, name: url.hostname, type: direct };
  }

  const probeSession = session.fromPartition(`mediago-background-${sender.id}`);
  probeSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  probeSession.setPermissionCheckHandler(() => false);

  return new Promise((resolve) => {
    let window: BrowserWindow | undefined;
    let candidate: SourceParams | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const close = () => finish(null);
    const abortDownload = (event: Electron.Event) => event.preventDefault();
    const finish = (result: SourceParams | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(settle);
      pending.delete(sender.id);
      sender.removeListener("destroyed", close);
      probeSession.removeListener("will-download", abortDownload);
      probeSession.webRequest.onSendHeaders(null);
      if (window && !window.isDestroyed()) window.destroy();
      resolve(result);
    };

    const timeout = setTimeout(() => finish(candidate ?? null), 25_000);
    pending.set(sender.id, close);
    sender.once("destroyed", close);
    probeSession.on("will-download", abortDownload);

    void (async () => {
      await probeSession.setProxy({ proxyRules });
      if (finished) return;
      window = new BrowserWindow({
        show: false,
        webPreferences: {
          session: probeSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          disableDialogs: true,
          backgroundThrottling: false,
        },
      });
      const contents = window.webContents;
      contents.setAudioMuted(true);
      contents.setUserAgent(mobile ? mobileUA : pcUA);
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.on("will-navigate", (event, destination) => {
        if (!/^https?:\/\//i.test(destination)) event.preventDefault();
      });
      contents.on("will-redirect", (event, destination) => {
        if (!/^https?:\/\//i.test(destination)) event.preventDefault();
      });
      contents.on("render-process-gone", () => finish(candidate ?? null));
      probeSession.webRequest.onSendHeaders((details) => {
        if (finished || details.webContentsId !== contents.id) return;
        const media = new URL(details.url);
        const type = resourceType(media);
        if (!type) return;
        const source = {
          url: media.href,
          documentURL: url.href,
          name: contents.getTitle() || url.hostname,
          type,
          headers: formatHeaders(details.requestHeaders),
        };
        if (/\/master\.m3u8$/i.test(media.pathname)) {
          finish(source);
          return;
        }
        if (!candidate || /\.m3u8$/i.test(media.pathname)) candidate = source;
        settle ??= setTimeout(() => finish(candidate ?? null), 800);
      });
      await contents.loadURL(url.href);
    })().catch(() => finish(candidate ?? null));
  });
}
