import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from '../../auth/auth.service';
import { ClerkAuthGuard } from '../../auth/guards/clerk-auth.guard';
import { AnalyticsController } from '../analytics.controller';

describe('Analytics route authentication', () => {
  it.each([
    'overview',
    'revenue',
    'topProducts',
    'salesByHour',
    'checkoutTime',
  ] as const)(
    'requires authentication for %s through the existing global guard',
    async (method) => {
      const auth = {
        authenticate: jest
          .fn()
          .mockRejectedValue(new UnauthorizedException('Missing token')),
      };
      const guard = new ClerkAuthGuard(
        auth as unknown as AuthService,
        new Reflector(),
      );
      const context = {
        getHandler: () => AnalyticsController.prototype[method],
        getClass: () => AnalyticsController,
        switchToHttp: () => ({
          getRequest: () => ({ headers: {}, params: {}, query: {} }),
        }),
      } as unknown as ExecutionContext;
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(auth.authenticate).toHaveBeenCalledWith(undefined);
    },
  );
});
