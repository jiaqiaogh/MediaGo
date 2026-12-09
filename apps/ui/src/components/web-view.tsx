import { type FC, useEffect, useRef } from "react";
import { useSessionStore } from "@/store/session";
import { cn } from "@/utils";
import { usePlatform } from "@/hooks/use-platform";

interface WebViewProps {
  className?: string;
}

const WebView: FC<WebViewProps> = ({ className }) => {
  const webviewRef = useRef<HTMLDivElement>(null);
  const { browser } = usePlatform();
  const updateOfferOpen = useSessionStore((state) => state.updateOfferOpen);

  useEffect(() => {
    const element = webviewRef.current;
    if (!element || updateOfferOpen) return;

    let frame = 0;
    let visible = false;
    let lastBounds = "";
    const syncBounds = () => {
      if (useSessionStore.getState().updateOfferOpen) return;
      const rect = element.getBoundingClientRect();
      const x = Math.max(0, Math.ceil(rect.left));
      const y = Math.max(0, Math.ceil(rect.top));
      const width = Math.max(0, Math.floor(Math.min(rect.right, window.innerWidth)) - x);
      const height = Math.max(0, Math.floor(Math.min(rect.bottom, window.innerHeight)) - y);
      if (!width || !height) {
        if (visible) browser.hide();
        visible = false;
        return;
      }
      const key = [x, y, width, height].join(",");
      if (key !== lastBounds) {
        browser.setBounds({ x, y, width, height });
        lastBounds = key;
      }
      if (!visible) browser.show();
      visible = true;
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(syncBounds);
    };
    const observer = new ResizeObserver(schedule);
    for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
      observer.observe(ancestor);
    }
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    schedule();

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      if (visible) browser.hide();
    };
  }, [browser, updateOfferOpen]);

  return <div ref={webviewRef} className={cn(className)} />;
};

export default WebView;
