import { describe, it, expect, vi, afterEach } from 'vitest';
import { SynapseApiClient } from '../src/api.js';
import { SyncPayload } from '../src/types.js';

describe('SynapseApiClient URL Normalization and Auto-Healing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it('normalizes URLs without protocol to http://', () => {
    expect(SynapseApiClient.normalizeUrl('192.168.1.8:8080')).toBe('http://192.168.1.8:8080');
    expect(SynapseApiClient.normalizeUrl('192.168.1.8:8080/')).toBe('http://192.168.1.8:8080');
    expect(SynapseApiClient.normalizeUrl('localhost:8080')).toBe('http://localhost:8080');
  });

  it('preserves existing http and https protocols while stripping trailing slashes', () => {
    expect(SynapseApiClient.normalizeUrl('http://192.168.1.8:8080/')).toBe('http://192.168.1.8:8080');
    expect(SynapseApiClient.normalizeUrl('https://synapse.home.lan///')).toBe('https://synapse.home.lan');
  });

  it('defaults empty string to http://localhost:8080', () => {
    expect(SynapseApiClient.normalizeUrl('')).toBe('http://localhost:8080');
  });

  it('auto-switches from https to http when https fails with network/SSL error', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.startsWith('https://')) {
        return Promise.reject(new TypeError('SSL_ERROR_RX_RECORD_TOO_LONG'));
      }
      if (url.startsWith('http://')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ status: 'healthy', redis: 'connected' }),
        });
      }
      return Promise.reject(new Error('Unknown url'));
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await SynapseApiClient.testConnection('https://192.168.1.8:8080', 'secret123');
    expect(result.ok).toBe(true);
    expect(result.effectiveUrl).toBe('http://192.168.1.8:8080');
    expect(result.autoSwitchedProtocol).toBe(true);
    expect(result.status).toBe('healthy');
  });

  it('auto-switches from http to https when http fails but https succeeds', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.startsWith('http://')) {
        return Promise.reject(new TypeError('NetworkError when attempting to fetch resource'));
      }
      if (url.startsWith('https://')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ status: 'healthy', redis: 'connected' }),
        });
      }
      return Promise.reject(new Error('Unknown url'));
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await SynapseApiClient.testConnection('http://secure.synapsetab.org', 'secret123');
    expect(result.ok).toBe(true);
    expect(result.effectiveUrl).toBe('https://secure.synapsetab.org');
    expect(result.autoSwitchedProtocol).toBe(true);
  });

  it('deleteRemoteWorkspaces sends DELETE /api/v1/sync with auth and user headers', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedInit = init;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', deleted: true, message: 'Workspaces deleted' }),
      });
    });

    vi.stubGlobal('fetch', fetchMock);

    const res = await SynapseApiClient.deleteRemoteWorkspaces({
      backendUrl: 'http://localhost:8080',
      syncSecret: 'test-secret',
      clientId: 'client-1',
      userId: 'custom-user',
      pollIntervalSeconds: 15,
    });

    expect(res.status).toBe('ok');
    expect(capturedUrl).toBe('http://localhost:8080/api/v1/sync');
    expect(capturedInit?.method).toBe('DELETE');
    expect((capturedInit?.headers as any)?.Authorization).toBe('Bearer test-secret');
    expect((capturedInit?.headers as any)?.['X-User-Id']).toBe('custom-user');
  });

  it('does not downgrade https:// to http:// on TLS/network error in fetchRemoteState', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('SSL_ERROR_RX_RECORD_TOO_LONG'));
    vi.stubGlobal('fetch', fetchMock);

    const settings = {
      backendUrl: 'https://synapse.example.com:8443',
      syncSecret: 'super-secret-token',
      clientId: 'client-1',
      userId: 'default',
      pollIntervalSeconds: 15,
    };

    await expect(SynapseApiClient.fetchRemoteState(settings)).rejects.toThrow('SSL_ERROR_RX_RECORD_TOO_LONG');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://synapse.example.com:8443/api/v1/sync');
    expect(settings.backendUrl).toBe('https://synapse.example.com:8443');
  });

  it('testConnection does not send Authorization header to /api/v1/health', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedInit = init;
      return Promise.resolve({
        ok: true,
        json: async () => ({ status: 'healthy', redis: 'connected' }),
      });
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await SynapseApiClient.testConnection('https://synapse.example.com', 'top-secret-bearer');

    expect(result.ok).toBe(true);
    expect(capturedUrl).toBe('https://synapse.example.com/api/v1/health');
    const headers = capturedInit?.headers as Record<string, string> | undefined;
    expect(headers?.Authorization).toBeUndefined();
    expect(headers?.authorization).toBeUndefined();
  });

  it('pushLocalState strips internal localTabId property from tabs before JSON serialization', async () => {
    let capturedBody = '';

    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = String(init?.body || '');
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', updated_at: 1700000000, version: 2 }),
      });
    });

    vi.stubGlobal('fetch', fetchMock);

    const payload: SyncPayload = {
      version: 1,
      updated_at: 1700000000,
      client_id: 'client-1',
      active_workspace_id: 'ws-1',
      workspaces: [
        {
          id: 'ws-1',
          name: 'Work',
          order: 0,
          tabs: [
            {
              uuid: 'tab-uuid-1',
              url: 'https://example.com',
              title: 'Example',
              pinned: false,
              index: 0,
              localTabId: 42,
            },
          ],
        },
      ],
    };

    const res = await SynapseApiClient.pushLocalState(
      {
        backendUrl: 'https://synapse.example.com',
        syncSecret: 'test-secret',
        clientId: 'client-1',
        userId: 'default',
        pollIntervalSeconds: 15,
      },
      payload
    );

    expect(res.status).toBe('ok');
    const serialized = JSON.parse(capturedBody);
    expect(serialized.workspaces[0].tabs).toHaveLength(1);
    expect(serialized.workspaces[0].tabs[0].uuid).toBe('tab-uuid-1');
    expect(serialized.workspaces[0].tabs[0].url).toBe('https://example.com');
    expect('localTabId' in serialized.workspaces[0].tabs[0]).toBe(false);
  });
});
