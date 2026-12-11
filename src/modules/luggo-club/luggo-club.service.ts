import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class LuggoClubService {
  constructor(private readonly config: ConfigService) {}

  async getIntegrationInfo(): Promise<unknown> {
    return this.request('/integrations/me');
  }

  private async request(path: string): Promise<unknown> {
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
        method: 'GET',
        headers: { Accept: 'application/json', 'X-API-Key': apiKey },
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        // Do not propagate remote bodies or the original error/request.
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
