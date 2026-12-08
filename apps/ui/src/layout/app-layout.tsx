import { useAsyncEffect, useMemoizedFn } from "ahooks";
import { App as AntdApp } from "antd";
import { type FC, useEffect, useRef } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { CHANGE_PAGE } from "@/const";
import { setAppStoreSelector, useAppStore } from "@/store/app";
import { tdApp } from "@/utils";
import { AppHeader } from "./app-header";
import { AppSideBar } from "./app-side-bar";
import { getConfig } from "@/api/config";
import { usePlatform } from "@/hooks/use-platform";

const App: FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { modal } = AntdApp.useApp();
  const { on, off } = usePlatform();
  const offeredVersions = useRef(new Set<string>());

  const offerUpdate = useMemoizedFn((_event: unknown, version: unknown) => {
    if (typeof version !== "string" || offeredVersions.current.has(version) ||
        !useAppStore.getState().autoUpgrade) return;

    offeredVersions.current.add(version);
    modal.confirm({
      title: `${t("updateAvailable")} · ${version}`,
      content: t("updatePrompt"),
      okText: t("update"),
      cancelText: t("updateLater"),
      onOk: () => navigate("/settings?checkUpdate=download"),
    });
  });

  useEffect(() => {
    on("update:offer", offerUpdate);
    return () => off("update:offer", offerUpdate);
  }, [on, off, offerUpdate]);
  const { setAppStore } = useAppStore(useShallow(setAppStoreSelector));

  useAsyncEffect(async () => {
    try {
      const configData = await getConfig();
      setAppStore(configData as Record<string, unknown>);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    tdApp.onEvent(CHANGE_PAGE, { page: location.pathname });
  }, [location.pathname]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <AppHeader className="shrink-0" />
      <div className="flex flex-1 flex-col overflow-hidden bg-[#F4F7FA] sm:flex-row dark:bg-[#141415]">
        <AppSideBar />
        <div className="flex-1 overflow-auto">
          <Outlet />
        </div>
      </div>
    </div>
  );
};

export default App;
