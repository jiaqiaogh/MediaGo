import { QrcodeOutlined } from "@ant-design/icons";
import { DownloadFilter } from "@mediago/shared-common";
import { useMemoizedFn } from "ahooks";
import { App, Input, Pagination, Popover, QRCode } from "antd";
import { type FC, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { FolderIcon } from "@/assets/svg";
import DownloadForm, {
  type DownloadFormItem,
  type DownloadFormRef,
} from "@/components/download-form";
import { HomeDownloadButton } from "@/components/home-download-button";
import PageContainer from "@/components/page-container";
import { Button } from "@/components/ui/button";
import { CLICK_DOWNLOAD } from "@/const";
import { usePlatform } from "@/hooks/use-platform";
import { setConfigValue } from "@/api/config";
import { useEnvPath } from "@/hooks/use-config";
import { useTasks } from "@/hooks/use-tasks";
import { appStoreSelector, setAppStoreSelector, useAppStore } from "@/store/app";
import { downloadFormSelector, useConfigStore } from "@/store/config";
import { isWeb, tdApp } from "@/utils";
import { DownloadList } from "./components/download-list";
import { useUrlInvoke } from "@/hooks/use-url-invoke";

interface Props {
  filter?: DownloadFilter;
}

const HomePage: FC<Props> = ({ filter = DownloadFilter.list }) => {
  const { shell, dialog } = usePlatform();
  const { message } = App.useApp();
  const { setAppStore } = useAppStore(useShallow(setAppStoreSelector));
  const appStore = useAppStore(useShallow(appStoreSelector));
  const { t } = useTranslation();
  const newFormRef = useRef<DownloadFormRef>(null);
  const homeId = useId();
  const { lastIsBatch, lastDownloadTypes } = useConfigStore(
    useShallow(downloadFormSelector),
  );

  const { pagination, total, mutate, setPage, setPageSize } = useTasks(filter);
  const { envPath } = useEnvPath();

  useUrlInvoke({
    onOpenForm: (item: DownloadFormItem) => {
      newFormRef.current?.openModal(item);
    },
    refresh: () => {
      mutate();
    },
  });

  const handleChangePage = useMemoizedFn((page: number, pageSize: number) => {
    setPage(page);
    setPageSize(pageSize);
  });

  const handleOpenForm = useMemoizedFn(() => {
    tdApp.onEvent(CLICK_DOWNLOAD);
    const item: DownloadFormItem = {
      batch: lastIsBatch,
      type: lastDownloadTypes,
    };
    newFormRef.current?.openModal(item);
  });

  const handleFolderDrop = useMemoizedFn(async (file: File) => {
    try {
      const local = await dialog.directoryPath(file);
      if (!local) { message.warning("请拖入文件夹"); return; }
      await setConfigValue("local", local);
      setAppStore({ local });
    } catch (error) {
      message.error((error as Error).message);
    }
  });

  const handleConfirm = useMemoizedFn(async () => {
    mutate();
  });

  return (
    <PageContainer
      title={
        filter === DownloadFilter.list
          ? t("downloadList")
          : t("downloadComplete")
      }
      rightExtra={
        <div className="flex flex-row items-center gap-2">
          {filter === DownloadFilter.list && !isWeb && (
            <div className="w-[min(38vw,480px)]" onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }} onDrop={e => { e.preventDefault(); e.stopPropagation(); const files = e.dataTransfer.files; if (files.length === 1) void handleFolderDrop(files[0]); else message.warning("请拖入一个文件夹"); }}>
              <Input readOnly value={appStore.local} title={appStore.local} placeholder="拖入文件夹切换下载目录" className="bg-[#f5f5f5]" />
            </div>
          )}
          {!isWeb && (
            <Button onClick={() => shell.open(appStore.local)}>
              <FolderIcon />
              {t("openFolder")}
            </Button>
          )}
          {filter === DownloadFilter.done &&
            !isWeb &&
            appStore.enableMobilePlayer && (
              <Popover
                content={
                  <div>
                    <QRCode value={envPath?.playerUrl || ""} />
                    <div className="text-xs">{t("scanToWatch")}</div>
                  </div>
                }
                placement="bottomRight"
              >
                <Button>
                  <QrcodeOutlined />
                  {t("playOnMobile")}
                </Button>
              </Popover>
            )}
          {filter === DownloadFilter.list && (
            <HomeDownloadButton onClick={handleOpenForm} />
          )}
        </div>
      }
      className="bg-white p-3 dark:bg-[#1F2024] flex flex-col flex-1 h-full rounded-lg gap-3"
    >
      <DownloadList filter={filter} />

      <Pagination
        className="flex justify-end"
        current={pagination.page}
        pageSize={pagination.pageSize}
        onChange={handleChangePage}
        showSizeChanger={false}
        total={total}
      />

      <DownloadForm
        id={homeId}
        ref={newFormRef}
        destroyOnClose
        onConfirm={handleConfirm}
      />
    </PageContainer>
  );
};

export default HomePage;
