import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_ROLES,
  type AccountRole,
  COMMUNITY_MANAGER_CHANNELS,
  COMMUNITY_MANAGER_ROUTES,
  canAssignConversations,
  canBeAssignedConversation,
  canUseWhatsAppCalls,
  channelOfRow,
  isCommunityManagerChannel,
  canCreateContacts,
  canResumeAi,
  canCreateSharedTags,
  canDeleteAccount,
  canDeleteContacts,
  canEditSettings,
  canManageMembers,
  canSendMessages,
  canSendTemplates,
  canDraftWithAi,
  canTransferOwnership,
  canUseQuickActions,
  canViewMessageUsage,
  canViewMarketing,
  ANALISTA_ROUTES,
  canViewOnly,
  canViewTeamMembers,
  hasMinRole,
  isAccountRole,
  isRouteAllowed,
  restrictedRoutesFor,
  roleRank,
} from './roles';

describe('roleRank', () => {
  it('orders owner > admin > gerencia > jefe_linea > atc > agent > viewer', () => {
    expect(roleRank('owner')).toBeGreaterThan(roleRank('admin'));
    expect(roleRank('admin')).toBeGreaterThan(roleRank('gerencia'));
    expect(roleRank('gerencia')).toBeGreaterThan(roleRank('jefe_linea'));
    expect(roleRank('jefe_linea')).toBeGreaterThan(roleRank('atc'));
    expect(roleRank('atc')).toBeGreaterThan(roleRank('agent'));
    expect(roleRank('agent')).toBeGreaterThan(roleRank('viewer'));
  });

  it("matches the SQL helper's numeric mapping", () => {
    // Keep these in lockstep with `is_account_member`'s CASE expression
    // in supabase/migrations/017_account_sharing.sql (extended by 037) —
    // any change here means the SQL helper needs the same change.
    expect(roleRank('owner')).toBe(7);
    expect(roleRank('admin')).toBe(6);
    expect(roleRank('gerencia')).toBe(5);
    expect(roleRank('jefe_linea')).toBe(4);
    expect(roleRank('atc')).toBe(3);
    expect(roleRank('agent')).toBe(2);
    expect(roleRank('viewer')).toBe(1);
  });

  it('places the new roles between agent and admin, inclusive of neither boundary', () => {
    // This is the placement that lets every existing agent-gated and
    // admin-gated RLS policy keep working for the new roles with zero
    // SQL changes — see roles.ts's ACCOUNT_ROLES comment.
    for (const role of ['atc', 'jefe_linea', 'gerencia'] as const) {
      expect(roleRank(role)).toBeGreaterThan(roleRank('agent'));
      expect(roleRank(role)).toBeLessThan(roleRank('admin'));
    }
  });
});

describe('hasMinRole', () => {
  it('returns true when role meets the threshold', () => {
    expect(hasMinRole('owner', 'viewer')).toBe(true);
    expect(hasMinRole('admin', 'agent')).toBe(true);
    expect(hasMinRole('agent', 'agent')).toBe(true);
    expect(hasMinRole('gerencia', 'agent')).toBe(true);
  });

  it('returns false when role is below the threshold', () => {
    expect(hasMinRole('viewer', 'agent')).toBe(false);
    expect(hasMinRole('agent', 'admin')).toBe(false);
    expect(hasMinRole('admin', 'owner')).toBe(false);
    expect(hasMinRole('atc', 'admin')).toBe(false);
  });

  // The full matrix — useful as a regression net if anyone reshuffles
  // the rank table.
  it.each<[AccountRole, AccountRole, boolean]>([
    ['owner', 'owner', true],
    ['owner', 'admin', true],
    ['owner', 'gerencia', true],
    ['owner', 'jefe_linea', true],
    ['owner', 'atc', true],
    ['owner', 'agent', true],
    ['owner', 'viewer', true],
    ['admin', 'owner', false],
    ['admin', 'admin', true],
    ['admin', 'gerencia', true],
    ['admin', 'agent', true],
    ['admin', 'viewer', true],
    ['gerencia', 'admin', false],
    ['gerencia', 'gerencia', true],
    ['gerencia', 'jefe_linea', true],
    ['gerencia', 'agent', true],
    ['jefe_linea', 'gerencia', false],
    ['jefe_linea', 'jefe_linea', true],
    ['jefe_linea', 'atc', true],
    ['jefe_linea', 'agent', true],
    ['atc', 'jefe_linea', false],
    ['atc', 'atc', true],
    ['atc', 'agent', true],
    ['atc', 'viewer', true],
    ['agent', 'atc', false],
    ['agent', 'owner', false],
    ['agent', 'admin', false],
    ['agent', 'agent', true],
    ['agent', 'viewer', true],
    ['viewer', 'agent', false],
    ['viewer', 'owner', false],
    ['viewer', 'admin', false],
    ['viewer', 'viewer', true],
  ])('%s vs min %s → %s', (role, min, expected) => {
    expect(hasMinRole(role, min)).toBe(expected);
  });
});

describe('isAccountRole', () => {
  it('accepts every value in ACCOUNT_ROLES', () => {
    for (const role of ACCOUNT_ROLES) {
      expect(isAccountRole(role)).toBe(true);
    }
  });

  it('rejects garbage / case mismatch / non-strings', () => {
    expect(isAccountRole('Owner')).toBe(false);
    expect(isAccountRole('')).toBe(false);
    expect(isAccountRole(null)).toBe(false);
    expect(isAccountRole(undefined)).toBe(false);
    expect(isAccountRole(123)).toBe(false);
    expect(isAccountRole('superuser')).toBe(false);
    expect(isAccountRole('Gerencia')).toBe(false);
  });
});

describe('capability predicates', () => {
  it('canManageMembers: admin+ only — new roles excluded', () => {
    expect(canManageMembers('owner')).toBe(true);
    expect(canManageMembers('admin')).toBe(true);
    expect(canManageMembers('gerencia')).toBe(false);
    expect(canManageMembers('jefe_linea')).toBe(false);
    expect(canManageMembers('atc')).toBe(false);
    expect(canManageMembers('agent')).toBe(false);
    expect(canManageMembers('viewer')).toBe(false);
  });

  it('canEditSettings: admin+ only — new roles excluded', () => {
    expect(canEditSettings('owner')).toBe(true);
    expect(canEditSettings('admin')).toBe(true);
    expect(canEditSettings('gerencia')).toBe(false);
    expect(canEditSettings('jefe_linea')).toBe(false);
    expect(canEditSettings('atc')).toBe(false);
    expect(canEditSettings('agent')).toBe(false);
    expect(canEditSettings('viewer')).toBe(false);
  });

  it('canSendMessages: agent+ only — new roles included', () => {
    expect(canSendMessages('owner')).toBe(true);
    expect(canSendMessages('admin')).toBe(true);
    expect(canSendMessages('gerencia')).toBe(true);
    expect(canSendMessages('jefe_linea')).toBe(true);
    expect(canSendMessages('atc')).toBe(true);
    expect(canSendMessages('agent')).toBe(true);
    expect(canSendMessages('viewer')).toBe(false);
  });

  it('canViewOnly: viewer only', () => {
    expect(canViewOnly('owner')).toBe(false);
    expect(canViewOnly('admin')).toBe(false);
    expect(canViewOnly('gerencia')).toBe(false);
    expect(canViewOnly('jefe_linea')).toBe(false);
    expect(canViewOnly('atc')).toBe(false);
    expect(canViewOnly('agent')).toBe(false);
    expect(canViewOnly('viewer')).toBe(true);
  });

  it('canDeleteAccount: owner only', () => {
    expect(canDeleteAccount('owner')).toBe(true);
    expect(canDeleteAccount('admin')).toBe(false);
    expect(canDeleteAccount('gerencia')).toBe(false);
    expect(canDeleteAccount('agent')).toBe(false);
    expect(canDeleteAccount('viewer')).toBe(false);
  });

  it('canDeleteContacts: gerencia and above; jefe_linea / atc / agent can only edit', () => {
    expect(canDeleteContacts('owner')).toBe(true);
    expect(canDeleteContacts('admin')).toBe(true);
    expect(canDeleteContacts('gerencia')).toBe(true);
    expect(canDeleteContacts('jefe_linea')).toBe(false);
    expect(canDeleteContacts('atc')).toBe(false);
    expect(canDeleteContacts('agent')).toBe(false);
    expect(canDeleteContacts('viewer')).toBe(false);
  });

  it('canCreateSharedTags: owner/admin; atc, agent and the rest get personal tags', () => {
    expect(canCreateSharedTags('owner')).toBe(true);
    expect(canCreateSharedTags('admin')).toBe(true);
    expect(canCreateSharedTags('gerencia')).toBe(false);
    expect(canCreateSharedTags('jefe_linea')).toBe(false);
    expect(canCreateSharedTags('atc')).toBe(false);
    expect(canCreateSharedTags('agent')).toBe(false);
  });

  it('canTransferOwnership: owner only', () => {
    expect(canTransferOwnership('owner')).toBe(true);
    expect(canTransferOwnership('admin')).toBe(false);
    expect(canTransferOwnership('gerencia')).toBe(false);
    expect(canTransferOwnership('agent')).toBe(false);
    expect(canTransferOwnership('viewer')).toBe(false);
  });

  it('canViewTeamMembers: jefe_linea+ — atc/agent/viewer excluded', () => {
    expect(canViewTeamMembers('owner')).toBe(true);
    expect(canViewTeamMembers('admin')).toBe(true);
    expect(canViewTeamMembers('gerencia')).toBe(true);
    expect(canViewTeamMembers('jefe_linea')).toBe(true);
    expect(canViewTeamMembers('atc')).toBe(false);
    expect(canViewTeamMembers('agent')).toBe(false);
    expect(canViewTeamMembers('viewer')).toBe(false);
  });

  it('canAssignConversations: owner/admin/gerencia/jefe_linea/atc only — agent and viewer excluded', () => {
    expect(canAssignConversations('owner')).toBe(true);
    expect(canAssignConversations('admin')).toBe(true);
    expect(canAssignConversations('gerencia')).toBe(true);
    expect(canAssignConversations('jefe_linea')).toBe(true);
    expect(canAssignConversations('atc')).toBe(true);
    expect(canAssignConversations('agent')).toBe(false);
    expect(canAssignConversations('viewer')).toBe(false);
  });

  it('canResumeAi: supervisors only — an Asesor can never hand the thread back to the bot', () => {
    expect(canResumeAi('owner')).toBe(true);
    expect(canResumeAi('admin')).toBe(true);
    expect(canResumeAi('gerencia')).toBe(true);
    expect(canResumeAi('jefe_linea')).toBe(true);
    expect(canResumeAi('atc')).toBe(true);
    expect(canResumeAi('agent')).toBe(false);
    expect(canResumeAi('viewer')).toBe(false);
  });
});

describe('canSendTemplates', () => {
  it.each<[AccountRole, boolean]>([
    ['owner', true],
    ['admin', true],
    ['gerencia', true],
    ['jefe_linea', true],
    ['atc', true],
    ['agent', false],
    ['viewer', false],
  ])('%s -> %s', (role, expected) => {
    expect(canSendTemplates(role)).toBe(expected);
  });
});

describe('canDraftWithAi', () => {
  it.each<[AccountRole, boolean]>([
    ['owner', true],
    ['admin', true],
    ['gerencia', true],
    ['jefe_linea', true],
    ['atc', true],
    ['agent', false],
    ['viewer', false],
    ['analista', false],
    ['community_manager', true],
  ])('%s -> %s', (role, expected) => {
    expect(canDraftWithAi(role)).toBe(expected);
  });
});

describe('analista', () => {
  it('is read-only and only unlocks the Mensajes report', () => {
    expect(isAccountRole('analista')).toBe(true);
    expect(canSendMessages('analista')).toBe(false);
    expect(canViewOnly('analista')).toBe(true);
    expect(canViewMessageUsage('analista')).toBe(true);
    expect(canViewMarketing('analista')).toBe(true);
    expect(canViewMarketing('gerencia')).toBe(false);
    expect(isRouteAllowed(ANALISTA_ROUTES, '/messages')).toBe(true);
    expect(isRouteAllowed(ANALISTA_ROUTES, '/marketing/horarios')).toBe(true);
    expect(canViewMessageUsage('owner')).toBe(true);
    expect(canViewMessageUsage('atc')).toBe(false);
    expect(canViewMessageUsage('agent')).toBe(false);
  });
});

describe('community_manager', () => {
  it('is a valid role ranked like an Asesor (SQL: is_account_member, migration 083)', () => {
    expect(isAccountRole('community_manager')).toBe(true);
    expect(roleRank('community_manager')).toBe(2);
    expect(roleRank('community_manager')).toBe(roleRank('agent'));
    expect(hasMinRole('community_manager', 'agent')).toBe(true);
    expect(hasMinRole('community_manager', 'atc')).toBe(false);
  });

  it('answers, edits contacts, assigns and resumes the AI', () => {
    expect(canSendMessages('community_manager')).toBe(true);
    expect(canViewOnly('community_manager')).toBe(false);
    expect(canAssignConversations('community_manager')).toBe(true);
    expect(canResumeAi('community_manager')).toBe(true);
    expect(canDraftWithAi('community_manager')).toBe(true);
  });

  it('has no supervisor, settings or WhatsApp-only capabilities', () => {
    expect(canSendTemplates('community_manager')).toBe(false);
    expect(canUseQuickActions('community_manager')).toBe(false);
    expect(canDeleteContacts('community_manager')).toBe(false);
    expect(canCreateContacts('community_manager')).toBe(false);
    expect(canEditSettings('community_manager')).toBe(false);
    expect(canManageMembers('community_manager')).toBe(false);
    expect(canViewTeamMembers('community_manager')).toBe(false);
    expect(canCreateSharedTags('community_manager')).toBe(false);
    expect(canViewMessageUsage('community_manager')).toBe(false);
  });

  it('works only Messenger, Instagram and TikTok', () => {
    expect([...COMMUNITY_MANAGER_CHANNELS].sort()).toEqual(['instagram', 'messenger', 'tiktok']);
    expect(COMMUNITY_MANAGER_CHANNELS).not.toContain('whatsapp');
  });

  it('only opens Panel, Bandeja, Contactos, Notificaciones, Agentes IA (Comentarios) and its own Settings', () => {
    expect(restrictedRoutesFor('community_manager')).toBe(COMMUNITY_MANAGER_ROUTES);
    for (const path of ['/dashboard', '/inbox', '/contacts', '/contacts/123', '/notifications', '/agents', '/settings']) {
      expect(isRouteAllowed(COMMUNITY_MANAGER_ROUTES, path)).toBe(true);
    }
    for (const path of ['/broadcasts', '/calls', '/flows', '/messages', '/inboxes']) {
      expect(isRouteAllowed(COMMUNITY_MANAGER_ROUTES, path)).toBe(false);
    }
  });

  it('leaves every other role unrestricted except Analista', () => {
    expect(restrictedRoutesFor('analista')).not.toBeNull();
    for (const role of ['owner', 'admin', 'gerencia', 'jefe_linea', 'atc', 'agent', 'viewer'] as const) {
      expect(restrictedRoutesFor(role)).toBeNull();
    }
    expect(restrictedRoutesFor(null)).toBeNull();
  });
});

describe('canCreateContacts', () => {
  it('matches canSendMessages except for community_manager', () => {
    for (const role of ACCOUNT_ROLES) {
      expect(canCreateContacts(role)).toBe(role !== 'community_manager' && canSendMessages(role));
    }
  });
});

describe('canBeAssignedConversation', () => {
  it('lets a Community Manager own only Messenger/Instagram/TikTok chats', () => {
    expect(canBeAssignedConversation('community_manager', 'messenger')).toBe(true);
    expect(canBeAssignedConversation('community_manager', 'instagram')).toBe(true);
    expect(canBeAssignedConversation('community_manager', 'tiktok')).toBe(true);
    for (const channel of ['whatsapp', null, undefined]) {
      expect(canBeAssignedConversation('community_manager', channel)).toBe(false);
    }
  });

  it('leaves every other role unrestricted on any channel', () => {
    for (const role of ACCOUNT_ROLES.filter((r) => r !== 'community_manager')) {
      for (const channel of ['whatsapp', 'instagram', null]) {
        expect(canBeAssignedConversation(role, channel)).toBe(true);
      }
    }
  });

  it('treats a missing channel as WhatsApp', () => {
    expect(isCommunityManagerChannel(null)).toBe(false);
    expect(isCommunityManagerChannel('')).toBe(false);
  });
});

describe('channelOfRow', () => {
  it('reads channel only when it is a string', () => {
    expect(channelOfRow({ channel: 'instagram' })).toBe('instagram');
    expect(channelOfRow({ id: 'x' })).toBeNull();
    expect(channelOfRow({ channel: 3 })).toBeNull();
    expect(channelOfRow(null)).toBeNull();
  });
});

describe('canUseWhatsAppCalls', () => {
  it('blocks viewer and community_manager only', () => {
    for (const role of ACCOUNT_ROLES) {
      expect(canUseWhatsAppCalls(role)).toBe(role !== 'viewer' && role !== 'community_manager');
    }
    expect(canUseWhatsAppCalls(null)).toBe(false);
  });
});
