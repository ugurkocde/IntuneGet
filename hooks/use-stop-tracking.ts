'use client';

import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMicrosoftAuth } from './useMicrosoftAuth';
import { useMspOptional } from './useMspOptional';

export function useStopTracking(wingetId: string, expectedJobId: string | null, onSuccess: (running: boolean) => void) {
  const { getAccessToken, user } = useMicrosoftAuth();
  const { isMspUser, selectedTenantId } = useMspOptional();
  const tenant = isMspUser ? selectedTenantId : null;
  const client = useQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ code: string; message?: string }>();
  const request = useRef<object | null>(null);
  useEffect(() => {
    setPending(false);
    setError(undefined);
    return () => { request.current = null; };
  }, [user?.id, user?.tenantId, tenant, wingetId]);

  async function stop() {
    if (request.current) return;
    const attempt = {};
    request.current = attempt;
    setPending(true);
    setError(undefined);
    try {
      const token = await getAccessToken();
      if (request.current !== attempt) return;
      if (!token) throw new Error('Authentication required');
      const params = new URLSearchParams({ wingetId, expectedJobId: expectedJobId ?? '' });
      const response = await fetch('/api/intune/apps/deployed/config?' + params, {
        method: 'DELETE', headers: {
          Authorization: 'Bearer ' + token, ...(tenant ? { 'X-MSP-Tenant-Id': tenant } : {}),
        },
      });
      const body = await response.json();
      if (request.current !== attempt) return;
      if (response.ok || body.code === 'REMOVAL_INCOMPLETE') {
        client.removeQueries({ queryKey: ['catalog', 'deployed-config', wingetId] });
        for (const queryKey of [['catalog', 'deployed'], ['availableUpdates'], ['updatePolicies']]) {
          void client.invalidateQueries({ queryKey });
        }
      }
      if (response.ok) onSuccess(!!body.updateInProgress);
      else setError({ code: body.code, message: response.status === 403 ? body.error : undefined });
    } catch {
      if (request.current === attempt) setError({ code: 'NETWORK' });
    } finally {
      if (request.current === attempt) {
        request.current = null;
        setPending(false);
      }
    }
  }

  return { stop, pending, error, clearError: () => setError(undefined) };
}
