import { describe, expect, it } from 'vitest';

import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import {
  SWITCH_FLAG_COOKIE,
  checkSwitchTarget,
  sameOrigin,
  hasSwitchFlag,
  openSwitchPayload,
  sealSwitchPayload,
  switchCookieOptions,
  switchMatchesCurrentUser,
  type SwitchMember,
  type SwitchPayload,
} from './account-switch';
import { ACCOUNT_ROLES, canSwitchAccount } from './roles';

const NOW = 1_800_000_000_000;
const payload: SwitchPayload = {
  v: 1,
  adminUserId: 'admin-1',
  accountId: 'acc-1',
  targetUserId: 'user-2',
  refreshToken: 'refresh-abc',
  exp: NOW + 60_000,
};

describe('canSwitchAccount', () => {
  it('only owner and admin', () => {
    const allowed = ACCOUNT_ROLES.filter((r) => canSwitchAccount(r));
    expect(allowed.sort()).toEqual(['admin', 'owner']);
  });
});

describe('switch cookie', () => {
  it('round-trips through encryption', () => {
    const sealed = sealSwitchPayload(payload, encrypt);
    expect(sealed).not.toContain('refresh-abc');
    expect(openSwitchPayload(sealed, NOW, decrypt)).toEqual(payload);
  });

  it('rejects tampered, garbage, empty and expired values', () => {
    const sealed = sealSwitchPayload(payload, encrypt);
    const [iv, ct, tag] = sealed.split(':');
    const flipped = `${iv}:${ct.slice(0, -2)}${ct.endsWith('00') ? '11' : '00'}:${tag}`;
    expect(openSwitchPayload(flipped, NOW, decrypt)).toBeNull();
    expect(openSwitchPayload('nope', NOW, decrypt)).toBeNull();
    expect(openSwitchPayload('', NOW, decrypt)).toBeNull();
    expect(openSwitchPayload(undefined, NOW, decrypt)).toBeNull();
    expect(openSwitchPayload(sealed, payload.exp, decrypt)).toBeNull();
  });

  it('rejects payloads with missing fields or wrong version', () => {
    const bad = (p: object) => encrypt(JSON.stringify(p));
    expect(openSwitchPayload(bad({ ...payload, v: 2 }), NOW, decrypt)).toBeNull();
    expect(openSwitchPayload(bad({ ...payload, refreshToken: '' }), NOW, decrypt)).toBeNull();
    expect(openSwitchPayload(bad({ ...payload, exp: 'x' }), NOW, decrypt)).toBeNull();
  });

  it('is bound to the impersonated member', () => {
    expect(switchMatchesCurrentUser(payload, 'user-2')).toBe(true);
    expect(switchMatchesCurrentUser(payload, 'someone-else')).toBe(false);
    expect(switchMatchesCurrentUser(payload, null)).toBe(false);
    expect(switchMatchesCurrentUser(null, 'user-2')).toBe(false);
  });

  it('uses httpOnly / Secure / Lax for the sealed cookie', () => {
    expect(switchCookieOptions(true)).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    expect(switchCookieOptions(false).httpOnly).toBe(false);
  });

  it('detects the readable flag', () => {
    expect(hasSwitchFlag(`a=1; ${SWITCH_FLAG_COOKIE}=1`)).toBe(true);
    expect(hasSwitchFlag(`${SWITCH_FLAG_COOKIE}=`)).toBe(false);
    expect(hasSwitchFlag('')).toBe(false);
  });
});

describe('checkSwitchTarget', () => {
  const admin: SwitchMember = { user_id: 'admin-1', account_id: 'acc-1', account_role: 'admin', status: 'active' };
  const agent: SwitchMember = { user_id: 'user-2', account_id: 'acc-1', account_role: 'agent', status: 'active' };

  it('allows an admin into a member of the same account', () => {
    expect(checkSwitchTarget(admin, agent, 'admin-1')).toBeNull();
    expect(checkSwitchTarget({ ...admin, account_role: 'owner' }, agent, 'admin-1')).toBeNull();
  });

  it('denies non-admins (even gerencia / jefe_linea)', () => {
    for (const role of ['gerencia', 'jefe_linea', 'atc', 'agent', 'viewer']) {
      expect(checkSwitchTarget({ ...admin, account_role: role }, agent, 'admin-1')).toBe('not_admin');
    }
    expect(checkSwitchTarget({ ...admin, account_role: null }, agent, 'admin-1')).toBe('not_admin');
  });

  it('denies other accounts, inactive users, self and the current session', () => {
    expect(checkSwitchTarget(admin, { ...agent, account_id: 'acc-2' }, 'admin-1')).toBe('other_account');
    expect(checkSwitchTarget(admin, null, 'admin-1')).toBe('other_account');
    expect(checkSwitchTarget(admin, { ...agent, status: 'inactive' }, 'admin-1')).toBe('target_inactive');
    expect(checkSwitchTarget({ ...admin, status: 'inactive' }, agent, 'admin-1')).toBe('admin_inactive');
    expect(checkSwitchTarget(admin, admin, 'user-2')).toBe('target_is_admin_self');
    expect(checkSwitchTarget(admin, agent, 'user-2')).toBe('already_current');
  });

  it('never switches into a higher role (admin -> owner)', () => {
    const owner: SwitchMember = { user_id: 'owner-1', account_id: 'acc-1', account_role: 'owner', status: 'active' };
    const otherAdmin: SwitchMember = { ...admin, user_id: 'admin-2' };
    expect(checkSwitchTarget(admin, owner, 'admin-1')).toBe('target_outranks');
    expect(checkSwitchTarget(admin, otherAdmin, 'admin-1')).toBeNull();
    expect(checkSwitchTarget(owner, admin, 'owner-1')).toBeNull();
    expect(checkSwitchTarget(admin, { ...agent, account_role: null }, 'admin-1')).toBe('target_outranks');
  });
});

describe('sameOrigin', () => {
  const req = (h: Record<string, string>) => new Request('https://app.test/api/account/switch', { method: 'POST', headers: h });
  it('accepts same host or no Origin, rejects others', () => {
    expect(sameOrigin(req({ host: 'app.test', origin: 'https://app.test' }))).toBe(true);
    expect(sameOrigin(req({ host: 'app.test' }))).toBe(true);
    expect(sameOrigin(req({ host: 'app.test', origin: 'https://evil.test' }))).toBe(false);
    expect(sameOrigin(req({ host: 'internal:3000', 'x-forwarded-host': 'app.test', origin: 'https://app.test' }))).toBe(true);
  });
});
