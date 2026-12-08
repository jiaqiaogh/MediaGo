import { Badge } from "antd";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useSessionStore } from "@/store/session";
import { cn, isWeb } from "@/utils";
import LogoImg from "../assets/images/logo.png";

interface Props {
  className?: string;
}

export function AppHeader({ className }: Props) {
  const { t } = useTranslation();
  const updateAvailable = useSessionStore((state) => state.updateAvailable);
  const updateVersion = useSessionStore((state) => state.updateVersion);

  return (
    <div
      className={cn(
        "flex h-16 w-full select-none flex-row justify-between bg-[#F9FBFC] dark:bg-[#1F2024]",
        className,
      )}
    >
      <div className="h-full rounded-br-full bg-[#EBF3FB] pr-2 dark:bg-[#3B3C41]">
        <div className="relative flex h-full min-w-[299px] flex-row items-center rounded-br-full bg-white pl-3 pr-2 dark:bg-[#2C2E33]">
          <img className="m-3 h-8 w-8" src={LogoImg} alt="" />
          <span className="text-lg dark:text-white">Media Go</span>
          <span className="ml-[30px] block text-sm text-[#666] dark:text-white">
            v{import.meta.env.APP_VERSION}
          </span>
          <div className="absolute bottom-0 h-px w-[136px] bg-[#EFF7FF] dark:bg-[#606167]" />
          <div className="absolute bottom-0 h-[2px] w-[45px] bg-[#127AF3]" />
        </div>
      </div>
      {!isWeb && (
        <div className="flex flex-row items-center pr-3">
          <Link
            to="/settings?checkUpdate=1"
            className="flex flex-row items-center gap-2 text-sm text-[#137BF4] dark:text-white"
          >
            {t("checkUpdate")}
            {updateVersion && <span>{updateVersion}</span>}
            {updateAvailable && <Badge dot color="#22c55e" />}
          </Link>
        </div>
      )}
    </div>
  );
}
