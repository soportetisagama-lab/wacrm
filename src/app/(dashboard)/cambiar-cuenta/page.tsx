"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ArrowLeftRight, Loader2, Lock, Search } from "lucide-react";

import { PageHero } from "@/components/layout/page-hero";
import { ROLE_CHIP } from "@/components/layout/sidebar";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ACCOUNT_ROLES, isAccountRole, type AccountRole } from "@/lib/auth/roles";
import { cn } from "@/lib/utils";

/** "Cambiar cuenta" — same as XLR8's cambiar_cuenta: an owner/admin
 *  picks a member of the account and the app signs in as them. Access
 *  and every rule are enforced by /api/account/switch; this page only
 *  renders what that route returns (403 → "Acceso denegado"). */

interface Member {
  userId: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  role: AccountRole;
}

interface ListResponse {
  members: Member[];
  currentUserId: string;
  adminUserId: string;
}

type Load =
  | { state: "loading" }
  | { state: "denied" }
  | { state: "error" }
  | { state: "ok"; data: ListResponse };

const ADMIN_GROUP = "admins";
// Highest privilege first, admins (owner + admin) as one group on top.
const ROLE_ORDER = [...ACCOUNT_ROLES].reverse();

function groupOf(role: AccountRole): string {
  return role === "owner" || role === "admin" ? ADMIN_GROUP : role;
}

export default function CambiarCuentaPage() {
  const t = useTranslations("SwitchAccount");
  const tSidebar = useTranslations("Sidebar");
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [query, setQuery] = useState("");
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/account/switch", { cache: "no-store" })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 401 || res.status === 403) return setLoad({ state: "denied" });
        if (!res.ok) return setLoad({ state: "error" });
        const data = (await res.json()) as ListResponse;
        if (!cancelled) {
          setLoad({
            state: "ok",
            data: { ...data, members: data.members.filter((m) => isAccountRole(m.role)) },
          });
        }
      })
      .catch(() => {
        if (!cancelled) setLoad({ state: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const roleLabel = (role: AccountRole) => tSidebar(ROLE_CHIP[role].labelKey);

  const groups = useMemo(() => {
    if (load.state !== "ok") return [];
    const q = query.trim().toLowerCase();
    const matches = load.data.members.filter((m) => {
      if (!q) return true;
      return [m.name, m.email, roleLabel(m.role), m.userId]
        .filter(Boolean)
        .some((v) => (v as string).toLowerCase().includes(q));
    });
    const byGroup = new Map<string, Member[]>();
    for (const role of ROLE_ORDER) {
      const key = groupOf(role);
      if (!byGroup.has(key)) byGroup.set(key, []);
    }
    for (const m of matches) byGroup.get(groupOf(m.role))?.push(m);
    return [...byGroup.entries()].filter(([, list]) => list.length > 0);
    // roleLabel only depends on the translator, stable per locale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, query]);

  const switchTo = async (m: Member) => {
    if (switchingTo || load.state !== "ok" || m.userId === load.data.currentUserId) return;
    setSwitchError(false);
    setSwitchingTo(m.userId);
    try {
      // Picking yourself (the admin) is the same as "Volver a administrador".
      const res =
        m.userId === load.data.adminUserId
          ? await fetch("/api/account/switch/return", { method: "POST" })
          : await fetch("/api/account/switch", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ userId: m.userId }),
            });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; signedOut?: boolean } | null;
      if (body?.signedOut) {
        window.location.assign("/login");
        return;
      }
      if (!res.ok || !body?.ok) throw new Error("switch failed");
      // Full reload: every provider (auth, realtime, presence) restarts
      // with the new session.
      window.location.assign("/dashboard");
    } catch {
      setSwitchError(true);
      setSwitchingTo(null);
    }
  };

  if (load.state === "denied") {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 text-center">
        <span className="flex h-20 w-20 items-center justify-center rounded-full bg-destructive/10 text-destructive">
          <Lock className="h-9 w-9" aria-hidden />
        </span>
        <h1 className="text-2xl font-bold text-foreground">{t("deniedTitle")}</h1>
        <p className="max-w-md text-sm text-muted-foreground">{t("deniedText")}</p>
        <Link href="/dashboard">
          <Button>{t("backHome")}</Button>
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 pb-24">
      <PageHero icon={ArrowLeftRight} title={t("pageTitle")} subtitle={t("pageDesc")} />

      <div className="relative">
        <Search
          className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("search")}
          aria-label={t("search")}
          className="h-11 rounded-xl pl-9"
        />
      </div>

      {switchError && <p className="text-sm text-destructive">{t("switchError")}</p>}

      {load.state === "loading" && (
        <div className="flex justify-center py-16">
          <Loader2 className="h-6 w-6 animate-spin text-primary" aria-hidden />
        </div>
      )}
      {load.state === "error" && <p className="text-sm text-destructive">{t("loadError")}</p>}

      {load.state === "ok" && groups.length === 0 && (
        <p className="py-10 text-center text-sm text-muted-foreground">{t("empty")}</p>
      )}

      {load.state === "ok" &&
        groups.map(([key, list]) => (
          <section key={key} className="flex flex-col gap-3">
            <h2 className="text-xs font-bold tracking-wider text-muted-foreground uppercase">
              {key === ADMIN_GROUP ? t("groupAdmins") : roleLabel(key as AccountRole)}
              <span className="ml-2 font-medium">({list.length})</span>
            </h2>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {list.map((m) => {
                const name = m.name || m.email || m.userId;
                const isCurrent = m.userId === load.data.currentUserId;
                const isAdminSelf = m.userId === load.data.adminUserId;
                const busy = switchingTo === m.userId;
                return (
                  <button
                    key={m.userId}
                    type="button"
                    onClick={() => void switchTo(m)}
                    disabled={!!switchingTo || isCurrent}
                    aria-current={isCurrent ? "true" : undefined}
                    className={cn(
                      "flex items-center gap-3 rounded-2xl border bg-card p-4 text-left shadow-sm transition-all",
                      "hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-md disabled:hover:translate-y-0",
                      isCurrent ? "border-primary ring-2 ring-primary/30" : "border-border",
                      switchingTo && !busy && "opacity-60",
                    )}
                  >
                    <Avatar className="size-11 shrink-0">
                      {m.avatarUrl ? <AvatarImage src={m.avatarUrl} alt={name} /> : null}
                      <AvatarFallback className="bg-primary/10 font-semibold text-primary">
                        {name.charAt(0).toUpperCase()}
                      </AvatarFallback>
                    </Avatar>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="truncate text-sm font-bold text-foreground">
                        {name}
                        {isAdminSelf && <span className="ml-1 font-medium text-muted-foreground">({t("you")})</span>}
                      </span>
                      {m.email && m.name && (
                        <span className="truncate text-xs text-muted-foreground">{m.email}</span>
                      )}
                      <span className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary">{roleLabel(m.role)}</Badge>
                        {isCurrent && <Badge>{t("current")}</Badge>}
                      </span>
                    </div>
                    {busy && (
                      <span className="flex items-center gap-1 text-xs text-primary">
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                        <span className="sr-only">{t("switching")}</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </section>
        ))}
    </div>
  );
}
