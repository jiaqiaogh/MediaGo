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
  const [autoDownload, setAutoDownload] = useState(false);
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

  const onSourceDetected = useMemoizedFn((...args: unknown[]) => {
    const item = args[1] as SourceData;
    addSource(item);
    if (autoDownload) void submitSource(item);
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
