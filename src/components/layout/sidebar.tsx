'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { useAuth } from '@/hooks/use-auth';
import { useTotalUnread } from '@/hooks/use-total-unread';
import { useUnreadNotifications } from '@/hooks/use-unread-notifications';
import {
  ArrowLeftRight,
  BarChart3,
  Bell,
  Bot,
  Briefcase,
  ChevronDown,
  Crown,
  FlaskConical,
  GitBranch,
  Headphones,
  LayoutDashboard,
  LogOut,
  Megaphone,
  MessageSquare,
  MessagesSquare,
  Radio,
  Settings,
  Shield,
  User,
  UserCog,
  Users,
  UsersRound,
  Workflow,
  X,
  Zap,
  Phone,
  PhoneCall,
} from 'lucide-react';
import { canSwitchAccount, hasMinRole, restrictedRoutesFor, type AccountRole } from '@/lib/auth/roles';
import { useAccountSwitchActive } from '@/hooks/use-account-switch';

// Per-role icon + label for the role chip on the sidebar profile
// card. The chip's colour comes from the line (--header-bg), not
// the role.
export const ROLE_CHIP: Record<
  AccountRole,
  { icon: typeof Crown; labelKey: string }
> = {
  owner: {
    icon: Crown,
    labelKey: 'roleOwner',
  },
  admin: {
    icon: Shield,
    labelKey: 'roleAdmin',
  },
  gerencia: {
    icon: Briefcase,
    labelKey: 'roleGerencia',
  },
  jefe_linea: {
    icon: UsersRound,
    labelKey: 'roleJefeLinea',
  },
  atc: {
    icon: Headphones,
    labelKey: 'roleAtc',
  },
  agent: {
    icon: UserCog,
    labelKey: 'roleAgent',
  },
  analista: {
    icon: BarChart3,
    labelKey: 'roleAnalista',
  },
  community_manager: {
    icon: MessagesSquare,
    labelKey: 'roleCommunityManager',
  },
  viewer: {
    icon: User,
    labelKey: 'roleViewer',
  },
};
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface NavItem {
  href: string;
  labelKey: string;
  icon: typeof LayoutDashboard;
  /**
   * When true, the nav row renders a small "Beta" chip after the label.
   * Purely informational — doesn't affect routing or access.
   */
  beta?: boolean;
  /** Solo con las llamadas programadas activas (FINDE_LLAMADA=1). */
  soloLlamadas?: boolean;
  /**
   * Optional sub-items (e.g. Settings sections). Rendered indented,
   * icon-less, prefixed with "›" — the same treeview pattern used by
   * the old AdminLTE-style sidebar this design is based on. No item
   * currently sets this; it's here so a section can grow sub-navigation
   * later without a rewrite.
   */
  children?: { href: string; labelKey: string }[];
  /**
   * Minimum role to see this item at all — omit for items every role
   * sees (Panel/Bandeja/Notificaciones/Contactos). The advanced
   * management sections (Embudos, Difusiones, Automatizaciones,
   * Flujos, Agentes IA, Configuración) are `'admin'` — visible to
   * Administrador only; Gerencia, Jefe de Línea, ATC, Asesor and Visor
   * all see just the four base items. Filtered in `Sidebar` via
   * `hasMinRole`, failing closed (hidden) while the role is still
   * loading — same convention as `useCan`/`RequireRole`. Cosmetic
   * only: the underlying pages/APIs enforce this independently
   * (`requireRole('admin')` server-side), this just keeps a
   * lower-privileged user from seeing a link to something they can't
   * use in the first place.
   */
  minRole?: AccountRole;
  /** Explicit allow-list — when set, only these roles see the item
   *  (used where a rank can't express it, e.g. Mensajes). */
  roles?: readonly AccountRole[];
  /** "Cambiar cuenta": owner/admin, or anyone while an admin is signed
   *  in as them (so they can switch again). Enforced by /api/account/switch. */
  switchAccount?: boolean;
}

const navItems: NavItem[] = [
  { href: '/dashboard', labelKey: 'dashboard', icon: LayoutDashboard },
  { href: '/inbox', labelKey: 'inbox', icon: MessageSquare },
  { href: '/notifications', labelKey: 'notifications', icon: Bell },
  { href: '/contacts', labelKey: 'contacts', icon: Users },
  { href: '/calls', labelKey: 'calls', icon: Phone },
  { href: '/llamadas', labelKey: 'llamadasHoy', icon: PhoneCall, soloLlamadas: true },
  // Marketing group: the row itself opens Mensajes; its children are the
  // two reports. Same roles as canViewMarketing (lib/auth/roles).
  {
    href: '/messages',
    labelKey: 'marketing',
    icon: Megaphone,
    roles: ['owner', 'admin', 'analista'],
    children: [
      { href: '/messages', labelKey: 'messages' },
      { href: '/marketing/horarios', labelKey: 'contactHours' },
    ],
  },
  { href: '/pipelines', labelKey: 'pipelines', icon: GitBranch, minRole: 'admin' },
  { href: '/broadcasts', labelKey: 'broadcasts', icon: Radio, minRole: 'admin' },
  { href: '/automations', labelKey: 'automations', icon: Zap, minRole: 'admin' },
  { href: '/flows', labelKey: 'flows', icon: Workflow, beta: true, minRole: 'admin' },
  { href: '/agents', labelKey: 'aiAgents', icon: Bot, roles: ['owner', 'admin', 'community_manager'] },
  { href: '/probar-bot', labelKey: 'probarBot', icon: FlaskConical, minRole: 'admin' },
];

const bottomNavItems: NavItem[] = [
  { href: '/cambiar-cuenta', labelKey: 'switchAccount', icon: ArrowLeftRight, switchAccount: true },
  { href: '/settings', labelKey: 'settings', icon: Settings, minRole: 'admin' },
];

interface SidebarProps {
  /** Controlled on mobile by the Header's hamburger button. Ignored on lg+. */
  open?: boolean;
  onClose?: () => void;
  /** Desktop-only icon-rail mode, toggled from the Header. Mobile
   *  (the slide-in drawer) always renders full labels regardless —
   *  every `collapsed`-driven class below is `lg:`-scoped so it never
   *  touches the < lg breakpoint. */
  collapsed?: boolean;
}

import { useTranslations } from 'next-intl';

export function Sidebar({ open = false, onClose, collapsed = false }: SidebarProps) {
  const t = useTranslations('Sidebar');
  const pathname = usePathname();
  const { profile, profileLoading, account, accountRole, signOut, canEditSettings } = useAuth();
  const totalUnread = useTotalUnread();
  const unreadNotifications = useUnreadNotifications();
  // "Llamadas de hoy" solo aparece con el flujo de fin de semana activo
  // (FINDE_LLAMADA=1 en el servidor): una consulta al montar el menú.
  const [llamadasActivas, setLlamadasActivas] = useState(false);
  useEffect(() => {
    let cancelado = false;
    fetch('/api/llamadas', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { activo?: boolean } | null) => {
        if (!cancelado) setLlamadasActivas(d?.activo === true);
      })
      .catch(() => {});
    return () => {
      cancelado = true;
    };
  }, []);
  const switchActive = useAccountSwitchActive();
  // Only surface the account-name strip when it actually carries
  // information. A solo user's personal account is named after them
  // (the 017 signup trigger seeds it from `full_name`), so showing it
  // here would just duplicate the user name in the footer below. Once
  // the account is renamed or the user joins a shared account, the
  // name diverges and the strip becomes meaningful — that's the signal
  // we gate on. Wait for the profile fetch to settle first, otherwise
  // the strip flashes in once the row resolves (a layout jump).
  const showAccountStrip =
    !profileLoading && !!account?.name && account.name !== profile?.full_name;

  // Close the drawer when route changes — users opened it to navigate,
  // so once they pick a destination the drawer should get out of the way.
  useEffect(() => {
    onClose?.();
    // Only pathname drives this — onClose identity doesn't need to re-run it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Lock body scroll and allow Escape to close while the drawer is open on
  // mobile. No-ops on desktop because the sidebar isn't positioned there.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  // Fails closed while the role is still resolving (profileLoading) —
  // same convention as useCan/RequireRole — so an admin-only item
  // never flashes visible before we actually know the role.
  const isNavItemVisible = (item: NavItem) => {
    if (item.switchAccount) {
      return switchActive || (!profileLoading && !!accountRole && canSwitchAccount(accountRole));
    }
    // Analista gets Panel + Mensajes only; Community Manager gets Panel +
    // Bandeja + Contactos (both keep Settings for their own profile).
    const allowed = restrictedRoutesFor(accountRole);
    if (allowed && !allowed.includes(item.href)) {
      return false;
    }
    if (item.soloLlamadas && !llamadasActivas) return false;
    if (!item.minRole && !item.roles) return true;
    if (profileLoading || !accountRole) return false;
    if (item.roles && !item.roles.includes(accountRole)) return false;
    return !item.minRole || hasMinRole(accountRole, item.minRole);
  };
  // Computed once so both the list and its separator (hidden when the
  // list would otherwise be empty — currently just Settings) agree.
  const visibleBottomNavItems = bottomNavItems.filter(isNavItemVisible);

  // Groups with children (Marketing) open and close with a click. On a
  // route change they go back to the default: open only if the current
  // page is one of their children. Reset during render (not in an effect).
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [groupsPath, setGroupsPath] = useState(pathname);
  if (groupsPath !== pathname) {
    setGroupsPath(pathname);
    setOpenGroups({});
  }

  // Shared row renderer for both the main nav list and the bottom
  // (Settings) list — same active/hover/badge treatment either way.
  const renderNavItem = (item: NavItem) => {
    const isActive =
      pathname === item.href ||
      (item.href !== '/dashboard' && pathname.startsWith(item.href));

    const childActive =
      item.children?.some(
        (child) => pathname === child.href || pathname.startsWith(child.href)
      ) ?? false;

    const showUnreadDot =
      item.href === '/inbox' && totalUnread > 0 && !isActive;

    // Unlike the inbox dot, the notifications count stays visible
    // even while the page is active — it reflects unread state
    // (cleared by marking notifications read), not "currently
    // viewing this section".
    const showNotificationBadge =
      item.href === '/notifications' && unreadNotifications > 0;

    const isGroup = !!item.children && item.children.length > 0;
    const groupOpen = isGroup && (openGroups[item.href] ?? childActive);
    // In icon-only mode the children are hidden, so the group row keeps
    // working as a link; otherwise it is a button that opens/closes them.
    const iconOnly = collapsed ? 'lg:hidden' : 'lg:max-xl:hidden';
    const RowTag = (isGroup ? 'button' : Link) as React.ElementType;

    return (
      <li key={item.href}>
        {isGroup && (
          <Link
            href={item.href}
            title={t(item.labelKey as string)}
            className={cn(
              'mx-3 hidden items-center justify-center rounded-xl py-2.5',
              collapsed ? 'lg:mx-2 lg:flex' : 'lg:max-xl:mx-2 lg:max-xl:flex',
              isActive || childActive
                ? 'bg-sidebar-primary text-white'
                : 'text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-foreground'
            )}
          >
            <item.icon className="h-[18px] w-[18px] shrink-0" />
          </Link>
        )}
        <RowTag
          {...(isGroup
            ? {
                type: 'button' as const,
                'aria-expanded': groupOpen,
                onClick: () => setOpenGroups((prev) => ({ ...prev, [item.href]: !groupOpen })),
              }
            : { href: item.href })}
          title={t(item.labelKey as string)}
          className={cn(
            isGroup && cn('w-full text-left', iconOnly),
            'group relative mx-3 flex items-center gap-3 rounded-xl px-3 py-2.5 text-[13px] font-medium tracking-[0.08em] uppercase transition-colors duration-150 lg:py-2.5',
            isActive || childActive
              ? 'bg-sidebar-primary text-white shadow-[0_6px_14px_color-mix(in_oklab,var(--sidebar-primary)_35%,transparent)]'
              : 'text-sidebar-foreground/85 hover:bg-sidebar-accent hover:text-sidebar-foreground',
            collapsed ? 'lg:mx-2 lg:justify-center lg:px-0' : 'lg:max-xl:mx-2 lg:max-xl:justify-center lg:max-xl:px-0'
          )}
        >
          <item.icon
            className={cn(
              'h-[18px] w-[18px] shrink-0 transition-colors',
              isActive || childActive
                ? 'text-white'
                : 'text-sidebar-foreground/60 group-hover:text-sidebar-foreground'
            )}
          />
          <span className={cn('flex-1 truncate', collapsed ? 'lg:hidden' : 'lg:max-xl:hidden')}>
            {t(item.labelKey as string)}
          </span>
          {item.beta && (
            <span
              aria-label={t('beta')}
              className={cn(
                'rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-amber-300 normal-case',
                collapsed ? 'lg:hidden' : 'lg:max-xl:hidden'
              )}
            >
              {t('beta')}
            </span>
          )}
          {showUnreadDot && (
            <span
              aria-label={t('unreadConversations', {
                count: totalUnread,
              })}
              className="relative flex h-2 w-2 shrink-0"
            >
              <span className="bg-sidebar-primary absolute inline-flex h-full w-full animate-ping rounded-full opacity-75" />
              <span className="bg-sidebar-primary relative inline-flex h-2 w-2 rounded-full" />
            </span>
          )}
          {showNotificationBadge && (
            <span
              aria-label={t('unreadNotifications', {
                count: unreadNotifications,
              })}
              className="bg-sidebar-primary text-sidebar-primary-foreground flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold normal-case"
            >
              {unreadNotifications > 9 ? '9+' : unreadNotifications}
            </span>
          )}
          {isGroup && (
            <ChevronDown
              aria-hidden
              className={cn(
                'h-4 w-4 shrink-0 transition-transform duration-150',
                groupOpen ? 'rotate-180' : '',
                iconOnly
              )}
            />
          )}
        </RowTag>
        {isGroup && groupOpen && item.children && (
          <ul className={cn('bg-[var(--sidebar-sub)]', iconOnly)}>
            {item.children.map((child) => {
              const isChildActive =
                pathname === child.href || pathname.startsWith(child.href);
              return (
                <li key={child.href}>
                  <Link
                    href={child.href}
                    className={cn(
                      "flex items-center border-l-[3px] border-transparent py-3 pr-4 pl-[3.1rem] text-[11px] font-normal tracking-[0.08em] uppercase transition-colors duration-150",
                      "before:content-['›'] before:mr-2 before:text-base before:leading-none before:text-white/20 before:transition-colors before:duration-150",
                      isChildActive
                        ? 'text-sidebar-primary border-sidebar-primary before:text-sidebar-primary'
                        : 'text-sidebar-foreground/70 hover:bg-white/[0.03] hover:text-sidebar-foreground/90 hover:border-sidebar-primary/40 hover:before:text-sidebar-primary'
                    )}
                  >
                    {t(child.labelKey as string)}
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </li>
    );
  };

  return (
    <>
      {/* Backdrop — only exists on mobile and only when open. Clicking
          it closes the drawer. Hidden from lg+ since the sidebar is
          part of the main flex row there. */}
      <button
        type="button"
        aria-label={t('closeMenu')}
        onClick={onClose}
        className={cn(
          'bg-background/80 fixed inset-0 z-30 transition-opacity lg:hidden',
          open
            ? 'pointer-events-auto opacity-100'
            : 'pointer-events-none opacity-0'
        )}
      />

      <aside
        className={cn(
          // Mobile: fixed drawer that slides in from the left.
          'bg-sidebar border-sidebar-border fixed inset-y-0 left-0 z-40 flex h-full w-64 flex-col border-r',
          'transition-transform duration-200 ease-out will-change-transform',
          open ? 'translate-x-0' : '-translate-x-full',
          // Desktop: static, always visible — reset all the mobile framing.
          // Width is collapse-aware; transition it separately from the
          // (permanently disabled at lg) transform above.
          'lg:static lg:z-0 lg:translate-x-0 lg:transition-[width] lg:duration-200',
          'lg:my-3 lg:ml-3 lg:h-auto lg:overflow-hidden lg:rounded-3xl lg:border-r-0 lg:shadow-[0_8px_24px_rgb(0_0_0/0.18)]',
          collapsed ? 'lg:w-20' : 'lg:w-20 xl:w-[276px]'
        )}
        aria-label={t('primaryNav')}
      >
        {/* Logo row — the Sagama wordmark, centered, with a mobile-only
            close button overlaid on top so it doesn't skew the centering.
            pt-6 (vs. pb-4) gives it more breathing room from the very
            top edge of the sidebar specifically — that's what looked
            cramped, not the row as a whole. */}
        <div
          className={cn(
            'border-sidebar-border relative flex shrink-0 items-center justify-center border-b pt-6 pb-4',
            collapsed ? 'px-5 lg:px-2' : 'px-5 lg:max-xl:px-2'
          )}
        >
          <Link href="/dashboard" className="flex items-center justify-center">
            <Image
              src="/branding/SAGAMAMENU-Retail.png"
              alt="Sagama Retail CRM"
              width={882}
              height={283}
              priority
              className={cn(
                'h-auto w-full max-w-[228px]',
                collapsed ? 'lg:max-w-10' : 'lg:max-xl:max-w-10'
              )}
            />
          </Link>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('closeMenu')}
            className="text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground absolute top-1/2 right-3 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-md lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Main navigation */}
        <nav className="flex-1 overflow-y-auto py-3">
          <ul className="flex flex-col gap-1">
            {navItems.filter(isNavItemVisible).map(renderNavItem)}
          </ul>

          {visibleBottomNavItems.length > 0 && (
            <>
              <div className="border-sidebar-border my-3 border-t" />
              <ul className="flex flex-col">
                {visibleBottomNavItems.map(renderNavItem)}
              </ul>
            </>
          )}
        </nav>

        {/* User section */}
        <div className="border-sidebar-border shrink-0 border-t p-3">
          {/* Profile card with a cover strip in the line's brand colour
              (--header-bg, the same token the top bar uses — so each
              line gets its own colour with no per-line code). Round
              photo overlaps the strip; name + verified badge, email
              and the role/account chip sit below, inside the card. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              title={collapsed ? (profile?.full_name ?? t('defaultUser')) : undefined}
              className={cn(
                'border-sidebar-border bg-white/[0.03] hover:bg-sidebar-accent focus-visible:ring-sidebar-ring flex w-full flex-col items-center overflow-hidden rounded-2xl border pb-3 text-center transition-colors focus:outline-none focus-visible:ring-2',
                collapsed ? 'lg:py-2' : 'lg:max-xl:py-2'
              )}
            >
              <div
                aria-hidden
                className={cn(
                  'h-12 w-full shrink-0 bg-[linear-gradient(120deg,var(--header-bg)_0%,color-mix(in_oklab,var(--header-bg-2)_70%,white)_100%)]',
                  collapsed ? 'lg:hidden' : 'lg:max-xl:hidden'
                )}
              />
              <div
                className={cn(
                  'relative -mt-8 mb-2 shrink-0',
                  collapsed ? 'lg:my-0' : 'lg:max-xl:my-0'
                )}
              >
                <Avatar
                  className={cn(
                    'ring-sidebar size-16 ring-4',
                    collapsed ? 'lg:size-9 lg:ring-0' : 'lg:max-xl:size-9 lg:max-xl:ring-0'
                  )}
                >
                  {profile?.avatar_url ? (
                    <AvatarImage
                      src={profile.avatar_url}
                      alt={profile.full_name ?? t('defaultAvatar')}
                    />
                  ) : null}
                  <AvatarFallback className="bg-[var(--header-bg)] text-lg font-semibold text-white">
                    {profile?.full_name?.charAt(0)?.toUpperCase() ??
                      profile?.email?.charAt(0)?.toUpperCase() ??
                      'U'}
                  </AvatarFallback>
                </Avatar>
                {/* Online dot — whoever is looking at their own card is
                    by definition online. */}
                <span
                  aria-hidden
                  className={cn(
                    'border-sidebar absolute right-0.5 bottom-0.5 size-4 rounded-full border-[3px] bg-emerald-500',
                    collapsed ? 'lg:hidden' : 'lg:max-xl:hidden'
                  )}
                />
              </div>
              <div
                className={cn(
                  'flex w-full min-w-0 flex-col items-center gap-0.5 px-3',
                  collapsed ? 'lg:hidden' : 'lg:max-xl:hidden'
                )}
              >
                <p className="flex w-full min-w-0 items-center justify-center gap-1.5">
                  <span className="text-sidebar-foreground min-w-0 truncate text-sm font-semibold">
                    {profile?.full_name ?? t('defaultUser')}
                  </span>
                  <Image
                    src="/branding/Verificado.png"
                    alt={t('verifiedBadge')}
                    width={18}
                    height={18}
                    className="h-[18px] w-[18px] shrink-0"
                  />
                </p>
                <p className="text-sidebar-foreground/50 w-full truncate text-xs">
                  {profile?.email ?? ''}
                </p>
                {accountRole
                  ? (() => {
                      const meta = ROLE_CHIP[accountRole];
                      const Icon = meta.icon;
                      // Account name only when it differs from the
                      // user's own name (see `showAccountStrip`) —
                      // tells shared-account users which line they're in.
                      const accountName =
                        showAccountStrip && account?.name ? account.name : null;
                      return (
                        <span
                          className="mt-2 inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-[color-mix(in_oklab,var(--header-bg)_45%,transparent)] bg-[color-mix(in_oklab,var(--header-bg)_14%,transparent)] px-2 py-0.5 text-[10px] font-semibold tracking-wider text-[color-mix(in_oklab,var(--header-bg)_55%,white)] uppercase"
                          title={accountName ?? undefined}
                        >
                          <Icon className="size-3 shrink-0" />
                          <span className="truncate">
                            {t(meta.labelKey as string)}
                            {accountName ? ` · ${accountName}` : ''}
                          </span>
                        </span>
                      );
                    })()
                  : null}
              </div>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="center"
              side="top"
              sideOffset={8}
              className="bg-popover text-popover-foreground ring-border min-w-56"
            >
              {/* Only admins (owner/admin) get profile/settings; every
                  other role just gets "Cerrar sesión". */}
              {canEditSettings && (
                <>
              <DropdownMenuItem
                render={
                  <Link
                    href="/settings?tab=profile"
                    onClick={onClose}
                    className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                  />
                }
              >
                <User className="size-4" />
                {t('menuProfile')}
              </DropdownMenuItem>
              <DropdownMenuItem
                render={
                  <Link
                    href="/settings?tab=whatsapp"
                    onClick={onClose}
                    className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                  />
                }
              >
                <Settings className="size-4" />
                {t('menuSettings')}
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-border" />
                </>
              )}
              <DropdownMenuItem
                onClick={signOut}
                className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
              >
                <LogOut className="size-4" />
                {t('menuSignOut')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </aside>
    </>
  );
}
