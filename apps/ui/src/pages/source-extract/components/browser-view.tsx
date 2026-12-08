import { useMemoizedFn } from "ahooks";
import { App, Empty, Space, Spin, Splitter, Switch } from "antd";
import { useEffect, useRef, useState } from "react";
import { createDownloadTasks, startDownload } from "@/api/download-task";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import WebView from "@/components/web-view";
import { useBrowserActions } from "@/hooks/use-browser-actions";
import { usePlatform } from "@/hooks/use-platform";
import {
  BrowserStatus,
  browserErrorSelector,
  browserSourcesSelector,
  setBrowserSelector,
  type SourceData,
  useBrowserStore,
} from "@/store/browser";
import { BrowserViewPanel } from "./browser-view-panel";

export function BrowserView() {
  const { on, off, browser } = usePlatform();
  const { goto, goHome } = useBrowserActions();
  const { status, errMsg, errCode } = useBrowserStore(
    useShallow(browserErrorSelector),
  );
  const { sources } = useBrowserStore(useShallow(browserSourcesSelector));
  const url = useBrowserStore((s) => s.url);
  const { addSource } = useBrowserStore(useShallow(setBrowserSelector));
  const { t } = useTranslation();
  const { message } = App.useApp();
  const [autoDownload, setAutoDownload] = useState(false);
  const [episodes, setEpisodes] = useState<{ episode: number; url: string }[]>([]);
  const [first, setFirst] = useState(1);
  const [last, setLast] = useState(1);
  const [progress, setProgress] = useState("");
  const [running, setRunning] = useState(false);
  const stop = useRef(false);
  const active = useRef(false);
  const discover = useMemoizedFn(async () => {
    try {
      const links = await browser.episodeLinks();
      if (links.length < 2) {
        setEpisodes([]);
        message.warning("未识别到多集链接；网页可能使用动态剧集按钮");
        return;
      }
      setEpisodes(links);
      setFirst(links[0].episode);
      setLast(links[links.length - 1].episode);
      message.success("识别到 " + links.length + " 个剧集链接");
    } catch (error) {
      message.error((error as Error).message || "识别失败");
    }
  });
  const submitted = useRef(new Map<string, number>());
  const pending = useRef(new Set<string>());

  const submitSource = useMemoizedFn(async (item: SourceData, manual = false) => {
    if (pending.current.has(item.url)) {
      if (manual) message.info("正在提交下载任务");
      return;
    }
    pending.current.add(item.url);
    try {
      let id = submitted.current.get(item.url);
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
        submitted.current.set(item.url, id);
      } else if (!manual) {
        return;
      }
      await startDownload(id);
      message.success("下载任务已启动");
    } catch (error) {
      message.error((error as Error).message || "下载失败，请重试");
    } finally {
      pending.current.delete(item.url);
    }
  });

  const runEpisodes = useMemoizedFn(async () => {
    if (active.current) return;
    const selected = episodes.filter(e => e.episode >= first && e.episode <= last);
    if (!selected.length) return;
    active.current = true;
    stop.current = false;
    setRunning(true);
    let missed = 0;
    try {
      for (let i = 0; i < selected.length && !stop.current; i++) {
        const ep = selected[i];
        setProgress((i + 1) + "/" + selected.length + " 第" + ep.episode + "集");
        goto(ep.url);
        let item: SourceData | undefined;
        for (let j = 0; j < 60 && !stop.current; j++) {
          await new Promise(resolve => setTimeout(resolve, 500));
          item = useBrowserStore.getState().sources.find(source => {
            try {
              const a = new URL(source.documentURL);
              const b = new URL(ep.url);
              return a.origin === b.origin && a.pathname === b.pathname &&
                ["episode", "ep"].some(k => b.searchParams.has(k) && a.searchParams.get(k) === b.searchParams.get(k));
            } catch { return false; }
          });
          if (item) break;
        }
        if (stop.current) break;
        if (item) await submitSource(item);
        else missed++;
      }
      setProgress((stop.current ? "已停止" : "探测结束") + "，未识别 " + missed + " 集");
    } finally {
      active.current = false;
      setRunning(false);
    }
  });
  useEffect(() => () => { stop.current = true; }, []);

  const onSourceDetected = useMemoizedFn((...args: unknown[]) => {
    const item = args[1] as SourceData;
    addSource(item);
    if (autoDownload && !active.current) void submitSource(item);
  });

  useEffect(() => {
    on("browser:sourceDetected", onSourceDetected);

    return () => {
      off("browser:sourceDetected", onSourceDetected);
    };
  }, []);

  const renderContent = useMemoizedFn(() => {
    // Loading or Loaded: show the WebView so the native WebContentsView is visible
    if (status === BrowserStatus.Loading || status === BrowserStatus.Loaded) {
      return (
        <div className="relative h-full w-full flex-1">
          <WebView className="h-full w-full flex-1" />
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
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex items-center gap-3 p-2">
        <Switch checked={autoDownload} onChange={(checked) => {
          setAutoDownload(checked);
          if (checked) for (const item of sources) void submitSource(item);
        }} />
        <span>嗅探后自动下载</span>
        <Button size="sm" disabled={!sources.length} onClick={async () => {
          for (const item of sources) await submitSource(item, true);
        }}>下载全部已识别资源</Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 p-2">
        <Button size="sm" disabled={running} onClick={discover}>探测全部剧集</Button>
        {episodes.length > 0 && <>
          <span>已识别 {episodes.length} 集</span>
          <input type="number" min={1} value={first} disabled={running} onChange={e => setFirst(Number(e.target.value))} className="w-16 border" />
          <span>至</span>
          <input type="number" min={first} value={last} disabled={running} onChange={e => setLast(Number(e.target.value))} className="w-16 border" />
          <Button size="sm" disabled={running} onClick={runEpisodes}>开始批量下载</Button>
        </>}
        {running && <Button size="sm" onClick={() => { stop.current = true; }}>停止探测</Button>}
        <span>{progress}</span>
      </div>
      {!sources.length ? (
        renderContent()
      ) : (
        <Splitter className="flex h-full flex-1 gap-2">
          <Splitter.Panel>{renderContent()}</Splitter.Panel>
          <Splitter.Panel min="20%" max="70%" defaultSize={240}>
            <BrowserViewPanel onDownload={(item) => void submitSource(item, true)} />
          </Splitter.Panel>
        </Splitter>
      )}
    </div>
  );
}
