import { useMemoizedFn } from "ahooks";
import { App, Empty, Space, Spin, Splitter, Switch } from "antd";
import { type ReactNode, useEffect } from "react";
import { createDownloadTasks, startDownload } from "@/api/download-task";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import WebView from "@/components/web-view";
import { useBrowserActions } from "@/hooks/use-browser-actions";
import { isWeb } from "@/utils";
import { usePlatform } from "@/hooks/use-platform";
import {
  BrowserStatus,
  browserErrorSelector,
  browserSourcesSelector,
  setBrowserSelector,
  type SourceData,
  useBrowserStore,
  useProbeStore,
} from "@/store/browser";
import { BrowserViewPanel } from "./browser-view-panel";

const submitted = new Map<string, number>();
const pending = new Set<string>();

export function BrowserView({ fallback }: { fallback?: ReactNode }) {
  const { browser, on, off } = usePlatform();
  const { goto, goHome } = useBrowserActions();
  const { status, errMsg, errCode } = useBrowserStore(
    useShallow(browserErrorSelector),
  );
  const { sources } = useBrowserStore(useShallow(browserSourcesSelector));
  const url = useBrowserStore((s) => s.url);
  const { addSource } = useBrowserStore(useShallow(setBrowserSelector));
  const { t } = useTranslation();
  const { message } = App.useApp();
  const { template, first, last, progress, running, autoDownload, addressWidth, setProbe, setAutoDownload } = useProbeStore();
  const submitSource = useMemoizedFn(async (item: SourceData, manual = false, autoStart = true) => {
    if (pending.has(item.url)) {
      if (manual) message.info("正在提交下载任务");
      return;
    }
    pending.add(item.url);
    try {
      let id = submitted.get(item.url);
      if (id === undefined) {
        const tasks = await createDownloadTasks([{
          url: item.url,
          name: item.name,
          headers: item.headers,
          type: item.type,
          folder: "",
        }], false);
        if (!tasks.length) throw new Error("未创建下载任务，请检查下载列表");
        id = tasks[0].id;
        submitted.set(item.url, id);
      } else if (!manual) {
        return;
      }
      if (autoStart) await startDownload(id);
      message.success(autoStart ? "下载任务已启动" : "已加入下载列表");
    } catch (error) {
      message.error((error as Error).message || "下载失败，请重试");
    } finally {
      pending.delete(item.url);
    }
  });

  const runEpisodes = useMemoizedFn(async () => {
    if (useProbeStore.getState().running) return;
    let selected: { episode: number; url: string }[];
    const batch = template.includes("{n}");
    try {
      if (batch && (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
          first < 1 || last < first || last - first >= 1000)) {
        throw new Error("请输入有效集数范围，每次最多1000集");
      }
      const count = batch ? last - first + 1 : 1;
      selected = Array.from({ length: count }, (_, index) => {
        const episode = batch ? first + index : 1;
        const u = new URL(template.trim().replaceAll("{n}", String(episode)));
        if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) {
          throw new Error("请输入有效的 HTTP 或 HTTPS 网址");
        }
        return { episode, url: u.href };
      });
    } catch (error) {
      message.warning((error as Error).message);
      return;
    }
    const runId = useProbeStore.getState().runId;
    const isCurrent = () => useProbeStore.getState().runId === runId;
    const isRunning = () => isCurrent() && useProbeStore.getState().running;
    setProbe({ running: true });
    let missed = 0;
    try {
      for (let i = 0; i < selected.length && isRunning(); i++) {
        const ep = selected[i];
        setProbe({ progress: batch ? `${i + 1}/${selected.length} 第${ep.episode}集` : "正在后台探测" });
        const result = await browser.probeSource(ep.url).catch(() => null);
        if (!isRunning()) break;
        if (result) {
          const item = { ...result, id: 0 };
          addSource(item);
          if (batch) await submitSource(item, false, autoDownload);
        } else {
          missed++;
        }
      }
      if (isRunning()) {
        setProbe({ progress: batch
          ? `探测结束，未识别 ${missed} 集`
          : missed ? "未识别到资源" : "已识别到资源" });
      }
    } finally {
      if (isCurrent()) setProbe({ running: false });
    }
  });
  const cancelProbe = useMemoizedFn(() => {
    const state = useProbeStore.getState();
    if (!state.running) return;
    useProbeStore.setState({ running: false, runId: state.runId + 1, progress: "已停止" });
    void browser.cancelSourceProbe();
  });

  const onSourceDetected = useMemoizedFn((...args: unknown[]) => {
    const item = args[1] as SourceData;
    addSource(item);
  });

  useEffect(() => {
    on("browser:sourceDetected", onSourceDetected);

    return () => {
      off("browser:sourceDetected", onSourceDetected);
    };
  }, []);

  const renderContent = useMemoizedFn(() => {
    if (fallback) return fallback;
    // Loading or Loaded: show the WebView so the native WebContentsView is visible
    if (status === BrowserStatus.Loading || status === BrowserStatus.Loaded) {
      return (
        <div className="relative flex min-h-0 min-w-0 flex-1">
          <WebView className="min-h-0 min-w-0 flex-1" />
          {status === BrowserStatus.Loading && (
            <div className="absolute inset-0 flex items-center justify-center bg-white/60 dark:bg-black/40">
              <Spin />
            </div>
          )}
        </div>
      );
    }

    // Load failure
    if (status === BrowserStatus.Failed) {
      return (
        <div className="flex h-full w-full flex-row items-center justify-center">
          <Empty description={`${errMsg || t("loadFailed")} (${errCode})`}>
            <Space>
              <Button onClick={goHome}>{t("backToHome")}</Button>
              <Button onClick={() => goto(url)}>{t("refresh")}</Button>
            </Space>
          </Empty>
        </div>
      );
    }

    return null;
  });

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {!isWeb && (
        <div className="shrink-0 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <input
              className="min-w-0 rounded border px-2"
              style={{ width: addressWidth ?? "50%" }}
              placeholder="播放页网址，或用 {n} 代替集数"
              value={template}
              disabled={running}
              onChange={(event) => setProbe({ template: event.target.value })}
            />
            <div className="flex shrink-0 items-center gap-2">
              <input type="number" min={1} value={first} disabled={running}
                onChange={(event) => setProbe({ first: Number(event.target.value) })} className="w-12 border sm:w-16" />
              <span>至</span>
              <input type="number" min={first} value={last} disabled={running}
                onChange={(event) => setProbe({ last: Number(event.target.value) })} className="w-12 border sm:w-16" />
            </div>
            <Button className="shrink-0 whitespace-nowrap" size="sm" disabled={running} onClick={runEpisodes}>
              开始探测
            </Button>
            <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
              <Switch checked={autoDownload} disabled={running} onChange={setAutoDownload} />
              <span>自动下载</span>
            </div>
          </div>
          {(running || progress) && (
            <div className="mt-1 flex items-center gap-2">
              {running && <Button size="sm" onClick={cancelProbe}>停止探测</Button>}
              <span>{progress}</span>
            </div>
          )}
        </div>
      )}
      <Splitter className="min-h-0 min-w-0 flex-1">
        <Splitter.Panel>
          <div className="flex h-full min-h-0 min-w-0 flex-col">
            {renderContent()}
          </div>
        </Splitter.Panel>
        {sources.length > 0 && (
          <Splitter.Panel min="20%" max="60%" defaultSize={240}>
            <BrowserViewPanel onDownload={(item) => void submitSource(item, true)} />
          </Splitter.Panel>
        )}
      </Splitter>
    </div>
  );
}
