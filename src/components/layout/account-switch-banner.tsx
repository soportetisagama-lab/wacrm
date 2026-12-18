"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeft, Loader2 } from "lucide-react";

import { useAuth } from "@/hooks/use-auth";
import { clearAccountSwitchFlag, useAccountSwitchActive } from "@/hooks/use-account-switch";
import { cn } from "@/lib/utils";

/**
 * Floating "Volver a administrador" button (XLR8's admin_return_button),
 * shown on every dashboard page while an admin is signed in as another
 * member. Visibility starts from the readable flag cookie and is then
 * confirmed by /api/account/switch/status (a stale flag hides itself).
 */
export function AccountSwitchBanner({ className }: { className?: string }) {
  const t = useTranslations("SwitchAccount");
  const flag = useAccountSwitchActive();
  const { profile } = useAuth();
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!flag) return;
    let cancelled = false;
    fetch("/api/account/switch/status", { cache: "no-store" })
      .then((res) => res.json())
      .then((body: { active?: boolean }) => {
        if (cancelled || body?.active) return;
        clearAccountSwitchFlag();
        setInvalid(true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [flag]);

  if (!flag || invalid) return null;

  const name = profile?.full_name || profile?.email || "";

  const goBack = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch("/api/account/switch/return", { method: "POST" });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; signedOut?: boolean } | null;
      if (body?.ok) {
        window.location.assign("/dashboard");
        return;
      }
      if (body?.signedOut) {
        window.location.assign("/login");
        return;
      }
      throw new Error("return failed");
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };

  return (
    <div
      className={cn(
        "fixed right-4 z-[60] flex max-w-[calc(100vw-2rem)] flex-col items-end gap-1",
        "bottom-[calc(5.5rem+env(safe-area-inset-bottom))] lg:right-6 lg:bottom-6",
        className,
      )}
    >
      {failed && (
        <span className="rounded-lg bg-destructive px-3 py-1 text-xs font-medium text-white shadow">
          {t("returnError")}
        </span>
      )}
      <div className="flex items-center gap-2 rounded-full border border-border bg-card py-1.5 pr-1.5 pl-4 shadow-lg">
        {name && (
          <span className="max-w-[40vw] truncate text-xs font-semibold text-foreground sm:max-w-xs">
            {t("bannerAs", { name })}
          </span>
        )}
        <button
          type="button"
          onClick={() => void goBack()}
          disabled={busy}
          className="flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-70"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <ArrowLeft className="h-4 w-4" aria-hidden />}
          <span>{busy ? t("returning") : t("returnAdmin")}</span>
        </button>
      </div>
    </div>
  );
}
