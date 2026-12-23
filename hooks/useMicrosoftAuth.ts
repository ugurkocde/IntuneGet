"use client";

import { useMsal, useIsAuthenticated } from "@azure/msal-react";
import {
  InteractionRequiredAuthError,
  InteractionStatus,
  type AccountInfo,
  type IPublicClientApplication,
} from "@azure/msal-browser";
import { graphScopes, getAdminConsentUrl } from "@/lib/msal-config";
import { useCallback, useMemo, useRef, useState } from "react";
import { isTokenExpiringSoon, getTokenExpiryMinutes } from "@/lib/token-utils";

import { useCartStore } from "@/stores/cart-store";

const BLOCKED_POPUP_ERRORS = new Set(["popup_window_error", "empty_window_error"]);

/** True when MSAL could not open its sign-in popup (blocked or unsupported). */
export function isBlockedPopupError(error: unknown): boolean {
  const code = (error as { errorCode?: unknown } | null)?.errorCode;
  return typeof code === "string" && BLOCKED_POPUP_ERRORS.has(code);
}

/**
 * The active account, or null while MSAL is still starting.
 *
 * MSAL throws when its storage is read before initialization has finished.
 * This hook renders before that point on every page load, and a browser that
 * already holds a session has an active account to look up, so an unguarded
 * read crashed the page for returning users.
 */
function readActiveAccount(
  instance: IPublicClientApplication,
  accounts: AccountInfo[],
  isStarting: boolean
): AccountInfo | null {
  if (isStarting) return null;
  try {
    return instance.getActiveAccount() ?? accounts[0] ?? null;
  } catch {
    return accounts[0] ?? null;
  }
}

/**
 * Hook to manage Microsoft authentication and access tokens
 * Provides sign-in, sign-out, and token management functionality
 */
export function useMicrosoftAuth() {
  const { instance, accounts, inProgress } = useMsal();
  const isAuthenticated = useIsAuthenticated();
  const isStarting = inProgress === InteractionStatus.Startup;
  const rawActive = readActiveAccount(instance, accounts, isStarting);
  const activeKey = rawActive ? JSON.stringify([rawActive.homeAccountId, rawActive.localAccountId, rawActive.tenantId]) : null;
  // MSAL can return a new object for the same account on every lookup.
  const active = useMemo(() => readActiveAccount(instance, accounts, isStarting), [instance, accounts, activeKey, isStarting]);

  // Track sign-out in progress to prevent auth guard redirects
  const [isSigningOut, setIsSigningOut] = useState(false);

  // Cache the current token to check expiry
  const cachedTokenRef = useRef<string | null>(null);
  const tokenExpiryRef = useRef<number | null>(null);

  /**
   * Force refresh the token, bypassing cache
   */
  const refreshToken = useCallback(async (): Promise<string | null> => {
    if (!active) {
      return null;
    }
    const account = active;

    try {
      const tokenResponse = await instance.acquireTokenSilent({
        scopes: graphScopes,
        account,
        forceRefresh: true,
      });

      cachedTokenRef.current = tokenResponse.accessToken;
      tokenExpiryRef.current = tokenResponse.expiresOn?.getTime() || null;

      return tokenResponse.accessToken;
    } catch (error) {
      if (error instanceof InteractionRequiredAuthError) {
        try {
          const tokenResponse = await instance.acquireTokenPopup({
            scopes: graphScopes,
            account,
          });

          cachedTokenRef.current = tokenResponse.accessToken;
          tokenExpiryRef.current = tokenResponse.expiresOn?.getTime() || null;

          return tokenResponse.accessToken;
        } catch {
          return null;
        }
      }
      return null;
    }
  }, [instance, active]);

  /**
   * Get an access token. Background requests can opt out of interactive sign-in.
   */
  const getAccessToken = useCallback(async (options?: { silentOnly?: boolean }): Promise<string | null> => {
    if (!active) {
      return null;
    }
    const account = active;

    // silentOnly relies on acquireTokenSilent to renew expiring tokens.
    // Check if we have a cached token that's expiring soon (< 5 minutes)
    if (
      !options?.silentOnly &&
      cachedTokenRef.current &&
      isTokenExpiringSoon(cachedTokenRef.current, 5)
    ) {
      // Force refresh the token
      return await refreshToken();
    }

    try {
      const tokenResponse = await instance.acquireTokenSilent({
        scopes: graphScopes,
        account,
      });

      cachedTokenRef.current = tokenResponse.accessToken;
      tokenExpiryRef.current = tokenResponse.expiresOn?.getTime() || null;

      return tokenResponse.accessToken;
    } catch (error) {
      if (!options?.silentOnly && error instanceof InteractionRequiredAuthError) {
        try {
          const tokenResponse = await instance.acquireTokenPopup({
            scopes: graphScopes,
            account,
          });

          cachedTokenRef.current = tokenResponse.accessToken;
          tokenExpiryRef.current = tokenResponse.expiresOn?.getTime() || null;

          return tokenResponse.accessToken;
        } catch {
          return null;
        }
      }
      return null;
    }
  }, [instance, active, refreshToken]);

  /**
   * Check if the current token is expiring soon
   */
  const isTokenExpiring = useCallback(
    (thresholdMinutes: number = 5): boolean => {
      if (!cachedTokenRef.current) return true;
      return isTokenExpiringSoon(cachedTokenRef.current, thresholdMinutes);
    },
    []
  );

  /**
   * Get remaining minutes until token expires
   */
  const getTokenExpiryTime = useCallback((): number | null => {
    if (!cachedTokenRef.current) return null;
    return getTokenExpiryMinutes(cachedTokenRef.current);
  }, []);

  /**
   * Sign in with Microsoft popup
   */
  const signIn = useCallback(async (options?: { selectAccount?: boolean }) => {
    // selectAccount shows the Microsoft account picker even when a session
    // exists, for pages where the current account is the wrong one.
    const prompt = options?.selectAccount ? { prompt: 'select_account' as const } : {};
    try {
      const result = await instance.loginPopup({ scopes: graphScopes, ...prompt });
      if (result?.account) {
        // Pin the account we just signed in with so subsequent silent token
        // calls target it instead of blindly using accounts[0], which breaks
        // when multiple Microsoft accounts are signed in.
        instance.setActiveAccount(result.account);
        document.cookie = 'msal-auth-hint=1; path=/; SameSite=Lax; max-age=86400';
      }
      return !!result;
    } catch (error) {
      // Popup blockers and embedded browsers cannot open the sign-in window.
      // Fall back to a full-page redirect instead of failing silently; the
      // /redirect bridge returns to this page and MsalProvider completes it.
      if (isBlockedPopupError(error)) {
        try {
          document.cookie = 'msal-auth-hint=1; path=/; SameSite=Lax; max-age=86400';
          await instance.loginRedirect({ scopes: graphScopes, ...prompt });
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }, [instance]);

  /**
   * Sign in with Microsoft redirect
   */
  const signInRedirect = useCallback(async () => {
    try {
      document.cookie = 'msal-auth-hint=1; path=/; SameSite=Lax; max-age=86400';
      await instance.loginRedirect({ scopes: graphScopes });
      return true;
    } catch {
      return false;
    }
  }, [instance]);

  /**
   * Sign out and redirect to home
   */
  const signOut = useCallback(async () => {
    try {
      // Signal sign-out in progress to prevent auth guard redirects
      setIsSigningOut(true);
      useCartStore.getState().resetForSignOut();

      // Clear auth hint cookie so middleware blocks dashboard access
      document.cookie = 'msal-auth-hint=; path=/; SameSite=Lax; max-age=0';

      // Clear local cached tokens first
      cachedTokenRef.current = null;
      tokenExpiryRef.current = null;

      // Get the active account for promptless logout
      const account = instance.getActiveAccount();

      await instance.logoutRedirect({
        account: account || undefined,
        postLogoutRedirectUri: window.location.origin,
      });
      return true;
    } catch {
      setIsSigningOut(false);
      return false;
    }
  }, [instance]);

  /**
   * Get user information from the current account
   */
  const getUserInfo = useCallback(() => {
    const account = active;
    if (!account) return null;

    return {
      id: account.localAccountId,
      name: account.name || null,
      email: account.username || null,
      tenantId: account.tenantId,
    };
  }, [active]);

  /**
   * Redirect to admin consent page
   * Only Global Admins or Privileged Role Admins can grant consent
   */
  const requestAdminConsent = useCallback(() => {
    const userInfo = getUserInfo();
    const consentUrl = getAdminConsentUrl(userInfo?.tenantId);
    window.location.href = consentUrl;
  }, [getUserInfo]);

  /**
   * Get a shareable admin consent URL for the user's tenant
   * Users can send this to their Global Admin
   */
  const getShareableConsentUrl = useCallback((): string | null => {
    const userInfo = getUserInfo();
    if (!userInfo?.tenantId) return null;
    return getAdminConsentUrl(userInfo.tenantId);
  }, [getUserInfo]);

  return {
    isInitializing: inProgress === InteractionStatus.Startup || inProgress === InteractionStatus.HandleRedirect,
    isAuthenticated,
    isSigningOut,
    account: active,
    user: getUserInfo(),
    getAccessToken,
    refreshToken,
    isTokenExpiring,
    getTokenExpiryTime,
    signIn,
    signInRedirect,
    signOut,
    requestAdminConsent,
    getShareableConsentUrl,
  };
}
