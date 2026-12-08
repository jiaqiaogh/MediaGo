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
  const { on, off } = usePlatform();
  const { goto, goHome } = useBrowserActions();
  const { status, errMsg, errCode } = useBrowserStore(
    useShallow(browserErrorSelector),
  );
  const { sources } = useBrowserStore(useShallow(browserSourcesSelector));
  const url = useBrowserStore((s) => s.url);
  const { addSource } = useBrowserStore(useShallow(setBrowserSelector));
  const { t } = useTranslation();
  const { message } = App.useApp();
  const [template, setTemplate] = useState("");
  const [first, setFirst] = useState(1);
  const [last, setLast] = useState(40);
  const [batchDownload, setBatchDownload] = useState(true);
  const [progress, setProgress] = useState("");
  const [sourcesHidden, setSourcesHidden] = useState(false);
  const [running, setRunning] = useState(false);
  const stop = useRef(false);
  const active = useRef(false);
  const submitted = useRef(new Map<string, number>());
  const pending = useRef(new Set<string>());

  const submitSource = useMemoizedFn(async (item: SourceData, manual = false, autoStart = true) => {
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
      if (autoStart) await startDownload(id);
      message.success(autoStart ? "下载任务已启动" : "已加入下载列表");
    } catch (error) {
      message.error((error as Error).message || "下载失败，请重试");
    } finally {
      pending.current.delete(item.url);
    }
  });

  const runEpisodes = useMemoizedFn(async () => {
    if (active.current) return;
    let selected: { episode: number; url: string }[];
    try {
      if (!template.includes("{n}")) throw new Error("请用 {n} 替换网址中的集数");
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last - first >= 1000) throw new Error("请输入有效集数范围，每次最多1000集");
      selected = Array.from({ length: last - first + 1 }, (_, i) => {
        const episode = first + i;
        const u = new URL(template.trim().replaceAll("{n}", String(episode)));
        if (!["http:", "https:"].includes(u.protocol)) throw new Error("仅支持 HTTP/HTTPS 网址");
        return { episode, url: u.href };
      });
    } catch (error) {
      message.warning((error as Error).message);
      return;
    }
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
          const matches = useBrowserStore.getState().sources.filter(source => {
            try {
              const a = new URL(source.documentURL);
              const b = new URL(ep.url);
              a.hash = "";
              b.hash = "";
              return a.href === b.href;
            } catch { return false; }
          });
          item = matches.find(source => {
            try { return /\/master\.m3u8$/i.test(new URL(source.url).pathname); }
            catch { return false; }
          }) ?? matches.find(source => {
            try { return /\.m3u8$/i.test(new URL(source.url).pathname); }
            catch { return false; }
          }) ?? matches[0];
          if (item) break;
        }
        if (stop.current) break;
        if (item) await submitSource(item, false, batchDownload);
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
      <div className="flex shrink-0 flex-wrap items-center gap-2 p-2">
        <input className="min-w-48 flex-1 border px-2" placeholder="网址模板，例如 https://example.com/play/{n}" value={template} disabled={running} onChange={e => setTemplate(e.target.value)} />
        <Button size="sm" disabled={running} onClick={() => setTemplate(url)}>使用当前网址</Button>
        <input type="number" min={1} value={first} disabled={running} onChange={e => setFirst(Number(e.target.value))} className="w-16 border" />
        <span>至</span>
        <input type="number" min={first} value={last} disabled={running} onChange={e => setLast(Number(e.target.value))} className="w-16 border" />
        <Switch checked={batchDownload} disabled={running} onChange={setBatchDownload} />
        <span>自动下载</span>
        <Button size="sm" disabled={running} onClick={runEpisodes}>开始批量探测</Button>
        {running && <Button size="sm" onClick={() => { stop.current = true; }}>停止探测</Button>}
        <span>{progress}</span>
        {sources.length > 0 && (
          <Button size="sm" onClick={() => setSourcesHidden(!sourcesHidden)}>
            {t(sourcesHidden ? "showSniffedVideos" : "hideSniffedVideos")}
          </Button>
        )}
      </div>
      <Splitter className="min-h-0 min-w-0 flex-1">
        <Splitter.Panel>
          <div className="flex h-full min-h-0 min-w-0 flex-col">
            {renderContent()}
          </div>
        </Splitter.Panel>
        {sources.length > 0 && !sourcesHidden && (
          <Splitter.Panel min="20%" max="60%" defaultSize={240}>
            <BrowserViewPanel onDownload={(item) => void submitSource(item, true)} />
          </Splitter.Panel>
        )}
      </Splitter>
    </div>
  );
}
