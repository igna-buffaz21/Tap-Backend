import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { LuggoClubModule } from '../luggo-club.module';
import { LuggoClubService } from '../luggo-club.service';

describe('LuggoClubService', () => {
  const apiKey = 'private-test-key';
  let settings: Record<string, string>;
  let service: LuggoClubService;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    settings = {
      LUGGO_CLUB_API_URL: 'http://localhost:3000',
      LUGGO_CLUB_API_KEY: apiKey,
    };
    const config = { get: (key: string) => settings[key] };
    service = new LuggoClubService(config as ConfigService);
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => jest.restoreAllMocks());

  it('exports the service for other modules without contacting Luggo Club', async () => {
    const module = await Test.createTestingModule({
      imports: [LuggoClubModule],
    }).compile();
    try {
      expect(module.get(LuggoClubService)).toBeInstanceOf(LuggoClubService);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  });

  it('requests integration info with the API key and a five second timeout', async () => {
    const info = { integration: { name: 'Test integration' } };
    fetchMock.mockResolvedValue(Response.json(info));
    const timeout = jest.spyOn(AbortSignal, 'timeout');

    await expect(service.getIntegrationInfo()).resolves.toEqual(info);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/integrations/me',
      {
        method: 'GET',
        headers: { Accept: 'application/json', 'X-API-Key': apiKey },
        signal: expect.any(AbortSignal),
        redirect: 'error',
      },
    );
    expect(timeout).toHaveBeenCalledWith(5000);
  });

  it('preserves API prefixes and removes trailing slashes', async () => {
    settings.LUGGO_CLUB_API_URL = 'https://club.example/api///';
    fetchMock.mockResolvedValue(Response.json({}));
    await service.getIntegrationInfo();
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://club.example/api/integrations/me',
    );
  });

  it.each(['LUGGO_CLUB_API_URL', 'LUGGO_CLUB_API_KEY'])(
    'rejects missing %s without sending a request',
    async (setting) => {
      settings[setting] = '  ';
      await expect(service.getIntegrationInfo()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    'invalid-url',
    'ftp://club.example',
    `https://user:${apiKey}@club.example`,
    `https://club.example?key=${apiKey}`,
    `https://club.example#${apiKey}`,
  ])('rejects unsafe URL configuration without disclosing it', async (url) => {
    settings.LUGGO_CLUB_API_URL = url;
    const error = await service.getIntegrationInfo().catch((value) => value);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(JSON.stringify(error)).not.toContain(apiKey);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 500])(
    'sanitizes HTTP %s errors without exposing the remote body',
    async (status) => {
      fetchMock.mockResolvedValue(
        new Response(`remote-sensitive-data ${apiKey}`, { status }),
      );
      const error = await service.getIntegrationInfo().catch((value) => value);
      expect(error).toBeInstanceOf(BadGatewayException);
      expect((error as HttpException).getStatus()).toBe(502);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(JSON.stringify(error)).not.toContain(apiKey);
      expect(JSON.stringify(error)).not.toContain('remote-sensitive-data');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('sanitizes network errors, including nested request information', async () => {
    fetchMock.mockRejectedValue(
      new Error(`network failure ${apiKey}`, { cause: { apiKey } }),
    );
    const error = await service.getIntegrationInfo().catch((value) => value);
    expect(error).toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify(error)).not.toContain(apiKey);
    expect(error.cause).toBeUndefined();
  });

  it('rejects invalid JSON without exposing the response', async () => {
    fetchMock.mockResolvedValue(new Response(`invalid JSON ${apiKey}`));
    const error = await service.getIntegrationInfo().catch((value) => value);
    expect(error).toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify(error)).not.toContain(apiKey);
  });

  it.each(['connection', 'response body'])(
    'maps a timeout during %s to 504',
    async (phase) => {
      const controller = new AbortController();
      jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
      const abort = () => {
        controller.abort();
        throw new DOMException('Request timed out', 'TimeoutError');
      };
      if (phase === 'connection') {
        fetchMock.mockImplementation(abort);
      } else {
        fetchMock.mockResolvedValue({ ok: true, json: abort });
      }
      await expect(service.getIntegrationInfo()).rejects.toBeInstanceOf(
        GatewayTimeoutException,
      );
    },
  );
});
