import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  LuggoClubClaim,
  LuggoClubClaimStatusResponse,
  LuggoClubCustomerPoints,
} from './types/luggo-club.types';

@Injectable()
export class LuggoClubService {
  constructor(private readonly config: ConfigService) {}

  async getIntegrationInfo(): Promise<unknown> {
    return this.request('GET', '/integrations/me');
  }

  async getCustomerPoints(customerId: string): Promise<LuggoClubCustomerPoints> {
    const data = await this.request(
      'GET',
      `/integrations/customers/${encodeURIComponent(customerId)}/points`,
      undefined,
      'Luggo Club customer not found for business',
    );
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new BadGatewayException('Invalid Luggo Club customer points response');
    }
    const points = data as Record<string, unknown>;
    if (
      points.customer_id !== customerId ||
      typeof points.balance !== 'number' ||
      !Number.isFinite(points.balance)
    ) {
      throw new BadGatewayException('Invalid Luggo Club customer points response');
    }
    return { customer_id: customerId, balance: points.balance };
  }

  async createClaim(
    externalReference: string,
    amount: number,
  ): Promise<LuggoClubClaim> {
    const data = await this.request('POST', '/integrations/claims', {
      external_reference: externalReference,
      amount,
    });
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new BadGatewayException('Invalid Luggo Club claim response');
    }
    const claim = data as Record<string, unknown>;
    if (
      !(
        (typeof claim.id === 'string' && claim.id.length > 0) ||
        (typeof claim.id === 'number' && Number.isFinite(claim.id))
      ) ||
      claim.external_reference !== externalReference ||
      typeof claim.status !== 'string' ||
      typeof claim.qr_data !== 'string' ||
      typeof claim.expires_at !== 'string'
    ) {
      throw new BadGatewayException('Invalid Luggo Club claim response');
    }
    // Return only the public claim fields, never arbitrary provider metadata.
    return {
      id: claim.id,
      external_reference: externalReference,
      status: claim.status,
      qr_data: claim.qr_data,
      expires_at: claim.expires_at,
    };
  }

  async getClaimStatus(
    externalReference: string,
  ): Promise<LuggoClubClaimStatusResponse> {
    const data = await this.request(
      'GET',
      `/integrations/claims/${encodeURIComponent(externalReference)}`,
      undefined,
      'Luggo Club claim not found',
    );
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new BadGatewayException('Invalid Luggo Club claim status response');
    }
    const claim = data as Record<string, unknown>;
    if (
      typeof claim.id !== 'string' ||
      !claim.id ||
      claim.external_reference !== externalReference ||
      (claim.status !== 'PENDING' &&
        claim.status !== 'COMPLETED' &&
        claim.status !== 'EXPIRED') ||
      (claim.points_earned !== null &&
        (typeof claim.points_earned !== 'number' ||
          !Number.isFinite(claim.points_earned))) ||
      (claim.completed_at !== null && typeof claim.completed_at !== 'string')
    ) {
      throw new BadGatewayException('Invalid Luggo Club claim status response');
    }
    let customer: LuggoClubClaimStatusResponse['customer'] = null;
    if (claim.customer !== null) {
      if (
        !claim.customer ||
        typeof claim.customer !== 'object' ||
        Array.isArray(claim.customer)
      ) {
        throw new BadGatewayException(
          'Invalid Luggo Club claim status response',
        );
      }
      const value = claim.customer as Record<string, unknown>;
      if (
        typeof value.id !== 'string' ||
        !value.id ||
        (value.name !== null && typeof value.name !== 'string') ||
        (value.phone !== null && typeof value.phone !== 'string') ||
        (value.email !== null && typeof value.email !== 'string')
      ) {
        throw new BadGatewayException(
          'Invalid Luggo Club claim status response',
        );
      }
      customer = {
        id: value.id,
        name: value.name,
        phone: value.phone,
        email: value.email,
      };
    }
    return {
      id: claim.id,
      external_reference: externalReference,
      status: claim.status,
      points_earned: claim.points_earned,
      customer,
      completed_at: claim.completed_at,
    };
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    notFoundMessage?: string,
  ): Promise<unknown> {
    const baseUrl = this.config.get<string>('LUGGO_CLUB_API_URL')?.trim();
    const apiKey = this.config.get<string>('LUGGO_CLUB_API_KEY')?.trim();
    if (!baseUrl || !apiKey) {
      throw new ServiceUnavailableException(
        'Luggo Club integration is not configured',
      );
    }

    // Reject credentials and parameters in the URL without exposing its value.
    try {
      const url = new URL(baseUrl);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        throw new Error('Invalid URL');
      }
    } catch {
      throw new ServiceUnavailableException(
        'Invalid Luggo Club API URL configuration',
      );
    }

    const signal = AbortSignal.timeout(5000);
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          'X-API-Key': apiKey,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        // Do not propagate remote bodies or the original error/request.
        if (response.status === 404 && notFoundMessage) {
          throw new NotFoundException(notFoundMessage);
        }
        throw new BadGatewayException(
          `Luggo Club rejected the request (HTTP ${response.status})`,
        );
      }
      const data: unknown = await response.json();
      return data;
    } catch (error) {
      if (signal.aborted) {
        throw new GatewayTimeoutException('Luggo Club request timed out');
      }
      if (error instanceof HttpException) throw error;
      throw new BadGatewayException('Could not communicate with Luggo Club');
    }
  }
}
