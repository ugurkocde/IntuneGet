/**
 * Microsoft Graph API Client
 * Handles authentication and API requests to Microsoft Graph
 */

import { Readable } from 'node:stream';
import { ConfidentialClientApplication } from '@azure/msal-node';
import { ManagedIdentityCredential, type TokenCredential } from '@azure/identity';
import { PackagerConfig } from './config.js';
import { ProxyMsalNetwork } from './proxy-msal.js';
import { createLogger, Logger } from './logger.js';

const GRAPH_ENDPOINT = 'https://graph.microsoft.com/beta';
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';

interface TokenCache {
  token: string;
  expiresAt: number;
}

// Never include the approval header value or Graph diagnostics in logs or job results.
export class ApprovalRequired extends Error {
  constructor() { super('Intune administrator approval is required. Resolve the pending request before redeploying.'); }
}

const approvalMarker = /approval[\s_-]*(?:is[\s_-]*)?required|x-msft-approval-(?:code|justification)|request[\s_-]*approval|awaiting[\s_-]*approval|multi[\s_-]*admin[\s_-]*approval|pending[\s_-]*approval|approval[\s_-]*pending/i;

async function checkGraphFailure(response: import('node-fetch').Response): Promise<void> {
  const body = response.body;
  try {
    if (response.headers.get('x-msft-approval-code') != null || response.headers.get('x-msft-approval-justification') != null) {
      throw new ApprovalRequired();
    }
    if (!body) return;
    // Do not infer a definite refusal from an incomplete diagnostic.
    let diagnostic = '';
    for await (const chunk of body) {
      diagnostic += Buffer.from(chunk).toString();
      if (approvalMarker.test(diagnostic)) throw new ApprovalRequired();
      if (diagnostic.length > 65536) throw new Error('Graph error response exceeded the diagnostic limit');
    }
  } finally {
    if (body instanceof Readable) body.destroy();
  }
}

export class GraphTokenError extends Error {}

export class GraphClient {
  private config: PackagerConfig;
  private tenantId: string;
  // Exactly one of these is set, depending on the auth mode.
  private msalClient: ConfidentialClientApplication | null = null;
  private managedIdentity: TokenCredential | null = null;
  private tokenCache: TokenCache | null = null;
  private logger: Logger;

  constructor(config: PackagerConfig, tenantId: string) {
    this.config = config;
    this.tenantId = tenantId;
    this.logger = createLogger('GraphClient');

    if (config.azure.useManagedIdentity) {
      // Managed identity: authenticate AS the identity via @azure/identity - no
      // secret, nothing stored. The identity must hold the Graph app roles.
      this.managedIdentity = config.azure.managedIdentityClientId
        ? new ManagedIdentityCredential({ clientId: config.azure.managedIdentityClientId })
        : new ManagedIdentityCredential();
    } else {
      this.msalClient = new ConfidentialClientApplication({
        ...(config.proxy?.agentFor(new URL(`https://login.microsoftonline.com/${tenantId}`))
          ? { system: { networkClient: new ProxyMsalNetwork(config.proxy) } } : {}),
        auth: {
          clientId: config.azure.clientId,
          clientSecret: config.azure.clientSecret,
          authority: `https://login.microsoftonline.com/${tenantId}`,
        },
      });
    }
  }

  /**
   * Get access token (with caching)
   */
  private async getAccessToken(): Promise<string> {
    // Check cache
    if (this.tokenCache && this.tokenCache.expiresAt > Date.now() + 60000) {
      return this.tokenCache.token;
    }

    try {
      let token: string;
      let expiresAt: number;

      if (this.managedIdentity) {
        const result = await this.managedIdentity.getToken(GRAPH_SCOPE);
        if (!result?.token) {
          throw new Error('Failed to acquire access token from managed identity');
        }
        token = result.token;
        expiresAt = result.expiresOnTimestamp || Date.now() + 3600000;
      } else {
        const result = await this.msalClient!.acquireTokenByClientCredential({
          scopes: [GRAPH_SCOPE],
        });
        if (!result || !result.accessToken) {
          throw new Error('Failed to acquire access token');
        }
        token = result.accessToken;
        expiresAt = result.expiresOn ? result.expiresOn.getTime() : Date.now() + 3600000;
      }

      this.tokenCache = { token, expiresAt };
      this.logger.debug('Acquired new access token', { tenantId: this.tenantId });
      return token;
    } catch (error) {
      this.logger.error('Failed to acquire access token', {
        tenantId: this.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async request<T>(method: string, path: string, body?: unknown, deadline?: number): Promise<T> {
    if (!path.startsWith('/')) throw new Error('Invalid Graph path');
    // Only the upload's own append operations may reuse a throttled body.
    // Replacing live app state requires a fresh read by the caller.
    const uploadPost = method === 'POST' && (path === '/deviceAppManagement/mobileApps' ||
      /\/microsoft\.graph\.win32LobApp\/contentVersions(?:\/[^/]+\/files(?:\/[^/]+\/(?:commit|renewUpload))?)?$/.test(path));
    const fetch = this.config.proxy?.fetch.bind(this.config.proxy) ?? (await import('node-fetch')).default;
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline === undefined ? 30000 : deadline - Date.now();
      if (remaining <= 0) throw new Error('ESP lease deadline exceeded');
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      let delay = 1000 * 2 ** attempt;
      const send = async () => {
        const token = await this.getAccessToken().catch(error => {
          throw new GraphTokenError(error instanceof Error ? error.message : String(error), { cause: error });
        });
        controller.signal.throwIfAborted();
        // Token acquisition can finish after the lease, even before a delayed timer runs.
        if (deadline !== undefined && Date.now() >= deadline) throw new Error('ESP lease deadline exceeded');
        const response = await fetch(GRAPH_ENDPOINT + path, {
          method, signal: controller.signal, redirect: 'error',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (!response.ok) {
          await checkGraphFailure(response);
          const guidance = response.headers.get('retry-after');
          if (guidance) {
            const ms = /^\d+$/.test(guidance) ? Number(guidance) * 1000 : Date.parse(guidance) - Date.now();
            if (!Number.isNaN(ms)) delay = Math.max(0, ms);
          }
          throw new GraphError(method, response.status, guidance ? delay : undefined);
        }
        const text = await response.text();
        return (text ? JSON.parse(text) : {}) as T;
      };
      try {
        return await Promise.race([send(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Graph API ${method} timed out`));
            controller.abort();
          }, Math.min(30000, remaining));
        })]);
      } catch (error) {
        if (error instanceof ApprovalRequired) throw error;
        const status = error instanceof GraphError ? error.status : 0;
        const retry = (status === 429 && uploadPost) ||
          (method === 'GET' && (!status || status === 408 || status === 429 || status >= 500));
        if (!retry || attempt >= 2 || delay > 30000 || (deadline !== undefined && Date.now() + delay >= deadline)) throw error;
      } finally {
        clearTimeout(timer);
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  get<T = unknown>(path: string, deadline?: number): Promise<T> {
    return this.request('GET', path, undefined, deadline);
  }

  post<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request('POST', path, body);
  }

  patch<T = unknown>(path: string, body: unknown, deadline?: number): Promise<T> {
    return this.request('PATCH', path, body, deadline);
  }

  async delete(path: string): Promise<void> {
    await this.request('DELETE', path);
  }
}

export class GraphError extends Error {
  constructor(method: string, readonly status: number, readonly retryAfterMs?: number) {
    super(`Graph API ${method} failed: ${status}`);
  }
}
