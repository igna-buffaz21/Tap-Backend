import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { LuggoClubModule } from '../luggo-club.module';
import { LuggoClubService } from '../luggo-club.service';

describe('LuggoClubService', () => {
  const apiKey = 'private-test-key';
  const pendingClaimStatus = {
    id: '48',
    external_reference: '125',
    status: 'PENDING',
    points_earned: null,
    customer: null,
    completed_at: null,
  };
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

  it.each([450, 0])(
    'reads customer points with balance %s and returns only public fields',
    async (balance) => {
      fetchMock.mockResolvedValue(
        Response.json({
          customer_id: '158',
          balance,
          private_metadata: apiKey,
        }),
      );
      await expect(service.getCustomerPoints('158')).resolves.toEqual({
        customer_id: '158',
        balance,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:3000/integrations/customers/158/points',
        {
          method: 'GET',
          headers: { Accept: 'application/json', 'X-API-Key': apiKey },
          signal: expect.any(AbortSignal),
          redirect: 'error',
        },
      );
    },
  );

  it('encodes the external customer ID and preserves the configured URL prefix', async () => {
    settings.LUGGO_CLUB_API_URL = 'https://club.example/api/';
    fetchMock.mockResolvedValue(
      Response.json({ customer_id: '158/x', balance: 450 }),
    );
    await service.getCustomerPoints('158/x');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://club.example/api/integrations/customers/158%2Fx/points',
    );
  });

  it.each([
    null,
    [],
    {},
    { customer_id: '48', balance: 450 },
    { customer_id: '158', balance: '450' },
    { customer_id: '158', balance: null },
  ])('rejects invalid or mismatched points responses', async (data) => {
    fetchMock.mockResolvedValue(Response.json(data));
    await expect(service.getCustomerPoints('158')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('returns a sanitized 404 for a missing or foreign Club customer', async () => {
    fetchMock.mockResolvedValue(
      new Response(`private ${apiKey}`, { status: 404 }),
    );
    const error = await service
      .getCustomerPoints('158')
      .catch((value) => value);
    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.message).toBe('Luggo Club customer not found for business');
    expect(JSON.stringify(error)).not.toContain(apiKey);
  });

  it.each([401, 403, 500])(
    'sanitizes HTTP %s while reading points',
    async (status) => {
      fetchMock.mockResolvedValue(
        new Response(`private ${apiKey}`, { status }),
      );
      const error = await service
        .getCustomerPoints('158')
        .catch((value) => value);
      expect(error).toBeInstanceOf(BadGatewayException);
      expect(JSON.stringify(error)).not.toContain(apiKey);
    },
  );

  it('returns 504 when the points query times out', async () => {
    const controller = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    fetchMock.mockImplementation(() => {
      controller.abort();
      throw new DOMException('Request timed out', 'TimeoutError');
    });
    await expect(service.getCustomerPoints('158')).rejects.toBeInstanceOf(
      GatewayTimeoutException,
    );
  });

  it('posts a claim with authentication and returns only the public fields', async () => {
    const claim = {
      id: 'claim-1',
      external_reference: '10',
      status: 'PENDING',
      qr_data: 'loyalty-qr-data',
      expires_at: '2026-12-15T12:00:00.000Z',
    };
    fetchMock.mockResolvedValue(
      Response.json({
        ...claim,
        api_key: apiKey,
        internal_metadata: 'private',
      }),
    );

    await expect(service.createClaim('10', 1250.75)).resolves.toEqual(claim);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/integrations/claims',
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'X-API-Key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ external_reference: '10', amount: 1250.75 }),
        signal: expect.any(AbortSignal),
        redirect: 'error',
      },
    );
  });

  it.each([
    null,
    [],
    {},
    {
      id: 'claim-1',
      external_reference: 'another-sale',
      status: 'PENDING',
      qr_data: 'qr',
      expires_at: '2026-12-15T12:00:00.000Z',
    },
  ])('rejects malformed or mismatched claim responses', async (data) => {
    fetchMock.mockResolvedValue(Response.json(data));
    await expect(service.createClaim('10', 1250.75)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('sanitizes a rejected claim without leaking provider credentials', async () => {
    fetchMock.mockResolvedValue(
      new Response(`secret ${apiKey}`, { status: 500 }),
    );
    const error = await service
      .createClaim('10', 1250.75)
      .catch((value) => value);
    expect(error).toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify(error)).not.toContain(apiKey);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['PENDING', 'COMPLETED', 'EXPIRED'])(
    'reads claim status %s by external reference, not internal claim ID',
    async (status) => {
      const claimStatus = {
        id: '48',
        external_reference: '125',
        status,
        points_earned: status === 'COMPLETED' ? 155 : null,
        customer:
          status === 'COMPLETED'
            ? { id: '89', name: 'Juan', phone: null, email: null }
            : null,
        completed_at:
          status === 'COMPLETED' ? '2026-12-14T12:00:00.000Z' : null,
      };
      fetchMock.mockResolvedValue(
        Response.json({
          ...claimStatus,
          api_key: apiKey,
          customer: claimStatus.customer
            ? { ...claimStatus.customer, private_metadata: apiKey }
            : null,
        }),
      );
      await expect(service.getClaimStatus('125')).resolves.toEqual(claimStatus);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:3000/integrations/claims/125',
        {
          method: 'GET',
          headers: { Accept: 'application/json', 'X-API-Key': apiKey },
          signal: expect.any(AbortSignal),
          redirect: 'error',
        },
      );
    },
  );

  it('preserves API prefixes and URL-encodes the external reference', async () => {
    settings.LUGGO_CLUB_API_URL = 'https://club.example/api/';
    fetchMock.mockResolvedValue(
      Response.json({
        id: '48',
        external_reference: 'sale/125?x=1',
        status: 'PENDING',
        points_earned: null,
        customer: null,
        completed_at: null,
      }),
    );
    await service.getClaimStatus('sale/125?x=1');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://club.example/api/integrations/claims/sale%2F125%3Fx%3D1',
    );
  });

  it('returns a sanitized 404 for a nonexistent claim', async () => {
    fetchMock.mockResolvedValue(
      new Response(`private ${apiKey}`, { status: 404 }),
    );
    const error = await service.getClaimStatus('125').catch((value) => value);
    expect(error).toBeInstanceOf(NotFoundException);
    expect(JSON.stringify(error)).not.toContain(apiKey);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves the existing error handling for claim creation', async () => {
    fetchMock.mockResolvedValue(new Response('not found', { status: 404 }));
    await expect(service.createClaim('125', 100)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it.each([401, 403, 500])(
    'sanitizes HTTP %s while reading claim status',
    async (status) => {
      fetchMock.mockResolvedValue(
        new Response(`private ${apiKey}`, { status }),
      );
      const error = await service.getClaimStatus('125').catch((value) => value);
      expect(error).toBeInstanceOf(BadGatewayException);
      expect(JSON.stringify(error)).not.toContain(apiKey);
    },
  );

  it('sanitizes connection errors while reading claim status', async () => {
    fetchMock.mockRejectedValue(new Error(`private ${apiKey}`));
    const error = await service.getClaimStatus('125').catch((value) => value);
    expect(error).toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify(error)).not.toContain(apiKey);
  });

  it('returns 504 on a claim status timeout', async () => {
    const controller = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    fetchMock.mockImplementation(() => {
      controller.abort();
      throw new DOMException('Request timed out', 'TimeoutError');
    });
    await expect(service.getClaimStatus('125')).rejects.toBeInstanceOf(
      GatewayTimeoutException,
    );
  });

  it.each([
    null,
    [],
    {},
    { ...pendingClaimStatus, external_reference: 'another-sale' },
    { ...pendingClaimStatus, status: 'UNKNOWN' },
    { ...pendingClaimStatus, points_earned: '155' },
    { ...pendingClaimStatus, customer: [] },
    { ...pendingClaimStatus, customer: { id: '89' } },
    { ...pendingClaimStatus, completed_at: 123 },
  ])(
    'rejects invalid or mismatched claim status responses',
    async (invalid) => {
      fetchMock.mockResolvedValue(Response.json(invalid));
      await expect(service.getClaimStatus('125')).rejects.toBeInstanceOf(
        BadGatewayException,
      );
    },
  );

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
