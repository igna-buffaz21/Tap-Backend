import {
  BadGatewayException,
  ForbiddenException,
  GatewayTimeoutException,
  NotFoundException,
} from '@nestjs/common';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { LuggoClubService } from '../../luggo-club/luggo-club.service';
import type { User } from '../../users/entities/user.entity';
import { CustomersRepository } from '../customers.repository';
import { CustomersService } from '../customers.service';

describe('Customer detail with Luggo Club points', () => {
  const user = {
    authorization: { userId: 7, businessId: 1, branchIds: [2], roles: [] },
  } as unknown as User;
  const customer = {
    id: '48',
    business_id: '1',
    external_reference: '158',
    name: 'Juan Pérez',
    phone: '5493531234567',
    email: null,
    status: 'ACTIVE',
    created_at: new Date('2026-12-16T12:00:00Z'),
    updated_at: new Date('2026-12-16T12:00:00Z'),
  };
  const repository = {
    findByIdForBusiness: jest.fn(),
    findPageForBusiness: jest.fn(),
  };
  const club = { getCustomerPoints: jest.fn() };
  const service = new CustomersService(
    repository as unknown as CustomersRepository,
    new AuthorizationScopeService(),
    club as unknown as LuggoClubService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    repository.findByIdForBusiness.mockResolvedValue(customer);
  });

  it.each([450, 0])(
    'returns all local fields with balance %s using the stored external ID',
    async (balance) => {
      club.getCustomerPoints.mockResolvedValue({ customer_id: '158', balance });
      await expect(service.findOneForBusiness(48, user)).resolves.toEqual({
        ...customer,
        balance,
      });
      expect(repository.findByIdForBusiness).toHaveBeenCalledWith(48, 1);
      expect(club.getCustomerPoints).toHaveBeenCalledWith('158');
      expect(customer).not.toHaveProperty('balance');
    },
  );

  it('returns null balance without calling Club for a customer without an external reference', async () => {
    repository.findByIdForBusiness.mockResolvedValue({
      ...customer,
      external_reference: null,
    });
    await expect(service.findOneForBusiness(48, user)).resolves.toMatchObject({
      balance: null,
    });
    expect(club.getCustomerPoints).not.toHaveBeenCalled();
  });

  it('rejects a foreign business before querying either source', async () => {
    await expect(service.findOneForBusiness(48, user, 2)).rejects.toThrow(
      ForbiddenException,
    );
    expect(repository.findByIdForBusiness).not.toHaveBeenCalled();
    expect(club.getCustomerPoints).not.toHaveBeenCalled();
  });

  it('does not query Club for a missing local customer', async () => {
    repository.findByIdForBusiness.mockResolvedValue(null);
    await expect(service.findOneForBusiness(48, user)).rejects.toThrow(
      NotFoundException,
    );
    expect(club.getCustomerPoints).not.toHaveBeenCalled();
  });

  it.each([
    new NotFoundException(),
    new BadGatewayException(),
    new GatewayTimeoutException(),
  ])(
    'propagates integration errors instead of returning a zero balance',
    async (error) => {
      club.getCustomerPoints.mockRejectedValue(error);
      await expect(service.findOneForBusiness(48, user)).rejects.toBe(error);
    },
  );

  it('keeps the list response and pagination without querying Club', async () => {
    repository.findPageForBusiness.mockResolvedValue({
      data: [customer],
      total: 1,
    });
    await expect(service.findAllForBusiness(user)).resolves.toEqual({
      data: [customer],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
    });
    expect(club.getCustomerPoints).not.toHaveBeenCalled();
  });
});
