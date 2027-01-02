'use client';

import { useCallback, useEffect, useState } from 'react';
import { T, Var } from 'gt-next';
import { Loader2, Search, Users, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useMicrosoftAuth } from '@/hooks/useMicrosoftAuth';
import type { EntraIDGroup } from '@/types/intune';

interface DeployAccess {
  canDeploy: boolean;
  isAdministrator: boolean;
  group: { id: string; name: string | null } | null;
  managedByEnvironment: boolean;
  configurable: boolean;
}

/** Shows who may deploy to the signed-in tenant. Administrators choose the deployer group. */
export function DeployAccessCard() {
  const { getAccessToken } = useMicrosoftAuth();
  const [access, setAccess] = useState<DeployAccess | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<EntraIDGroup[] | null>(null);

  const request = useCallback(async (url: string, init: RequestInit = {}) => {
    const token = await getAccessToken();
    if (!token) throw new Error('Sign in again to continue.');
    const response = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || 'The request failed. Please try again.');
    return data;
  }, [getAccessToken]);

  useEffect(() => {
    let cancelled = false;
    request('/api/tenant/deployer-group')
      .then((data) => {
        if (cancelled) return;
        setError(null);
        setAccess(data);
      })
      .catch((err: Error) => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [request]);

  const canEdit = Boolean(access?.isAdministrator && access.configurable);

  useEffect(() => {
    const term = query.trim();
    if (!canEdit || term.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      request(`/api/intune/groups?search=${encodeURIComponent(term)}`)
        .then((data) => {
          if (cancelled) return;
          setError(null);
          setResults((data.groups as EntraIDGroup[]).filter((group) => group.securityEnabled !== false));
        })
        .catch((err: Error) => { if (!cancelled) setError(err.message); });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [canEdit, query, request]);

  async function save(groupId: string | null) {
    setSaving(true);
    setError(null);
    try {
      const data = await request('/api/tenant/deployer-group', groupId
        ? { method: 'PUT', body: JSON.stringify({ groupId }) }
        : { method: 'DELETE' });
      setAccess((current) => current && { ...current, group: data.group });
      setQuery('');
      setResults(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The request failed. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="glass-light rounded-xl p-6 border border-overlay/5" aria-labelledby="deploy-access-heading">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-10 h-10 flex-shrink-0 rounded-lg bg-accent-cyan/10 flex items-center justify-center">
          <Users className="w-5 h-5 text-accent-cyan" />
        </div>
        <div>
          <h2 id="deploy-access-heading" className="text-lg font-semibold text-text-primary"><T>Who can deploy</T></h2>
          <p className="text-sm text-text-muted"><T>Accounts that can deploy and change apps in your organization</T></p>
        </div>
      </div>

      <p className="text-sm text-text-secondary">
        <T>Global Administrators, Privileged Role Administrators and Intune Administrators can always deploy. Members of the deployer group can deploy too.</T>
      </p>

      {!access && !error && <Loader2 className="mt-4 w-5 h-5 animate-spin text-text-muted" aria-label="Loading" />}

      {access && (
        <>
          <div className="mt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-overlay/10 p-3">
            <div className="min-w-0">
              <p className="text-xs text-text-muted"><T>Deployer group</T></p>
              <p className="text-sm font-medium text-text-primary break-words">
                {access.group ? access.group.name ?? access.group.id : <T>No group chosen</T>}
              </p>
            </div>
            {canEdit && access.group && (
              <Button variant="outline" size="sm" className="w-full sm:w-auto" disabled={saving} onClick={() => void save(null)}>
                <X /> <T>Remove group</T>
              </Button>
            )}
          </div>

          {access.managedByEnvironment && (
            <p className="mt-2 text-xs text-text-muted"><T>This group is set in the server configuration.</T></p>
          )}
          {access.isAdministrator && !access.managedByEnvironment && !access.configurable && (
            <p className="mt-2 text-xs text-text-muted">
              <T>To allow a group on this server, set <Var>INTUNEGET_DEPLOYER_GROUP_ID</Var> in the server configuration.</T>
            </p>
          )}
          {!access.isAdministrator && (
            <p className="mt-2 text-sm text-text-secondary">
              {access.canDeploy
                ? <T>You can deploy because you are a member of the deployer group. Only an administrator can change the group.</T>
                : <T>You cannot deploy at the moment. Ask an administrator for one of these roles or to add you to the deployer group.</T>}
            </p>
          )}

          {canEdit && (
            <div className="mt-4">
              <label htmlFor="deployer-group-search" className="text-sm text-text-secondary">
                {access.group ? <T>Choose a different group</T> : <T>Choose a group</T>}
              </label>
              <div className="relative mt-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
                <Input
                  id="deployer-group-search"
                  className="pl-9"
                  value={query}
                  disabled={saving}
                  onChange={(event) => { setQuery(event.target.value); setResults(null); }}
                />
              </div>
              <p className="mt-1 text-xs text-text-muted">
                <T>Use a security group with assigned members. Everyone who can manage its members decides who can deploy.</T>
              </p>
              {results && (
                <ul className="mt-2 max-h-60 overflow-y-auto rounded-lg border border-overlay/10">
                  {results.length === 0 && <li className="p-3 text-sm text-text-muted"><T>No matching security groups</T></li>}
                  {results.map((group) => (
                    <li key={group.id}>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void save(group.id)}
                        className="w-full p-3 text-left text-sm text-text-primary break-words hover:bg-overlay/5 disabled:opacity-50"
                      >
                        {group.displayName}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}

      {error && <p role="alert" className="mt-3 text-sm text-status-error">{error}</p>}
    </section>
  );
}
