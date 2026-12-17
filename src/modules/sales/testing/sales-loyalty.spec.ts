import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  NotFoundException,
} from '@nestjs/common';
import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import { LuggoClubService } from '../../luggo-club/luggo-club.service';
import type { User } from '../../users/entities/user.entity';
import { SalesRepository } from '../sales.repository';
import { SalesService } from '../sales.service';
import { DatabaseService } from '../../../database/database.service';
import { SaleItemsRepository } from '../../sale-items/sale-items.repository';
import { StockMovementsRepository } from '../../stock-movements/stock-movements.repository';

describe('SalesService loyalty', () => {
  const user = {
    authorization: { userId: 7, businessId: 1, branchIds: [2], roles: [] },
  } as unknown as User;
  const claim = {
    id: 'claim-1',
    external_reference: '10',
    status: 'PENDING',
    qr_data: 'claim-qr-data',
    expires_at: '2026-12-15T12:00:00.000Z',
  };
  const repository = {
    findByIdForBusiness: jest.fn(),
    isFullyPaidForBusiness: jest.fn(),
    withTransaction: jest.fn(),
    lockForLoyaltySync: jest.fn(),
    upsertLoyaltyCustomer: jest.fn(),
    attachLoyaltyCustomer: jest.fn(),
  };
  const club = { createClaim: jest.fn(), getClaimStatus: jest.fn() };
  const service = new SalesService(
    repository as unknown as SalesRepository,
    new AuthorizationScopeService(),
    club as unknown as LuggoClubService,
  );
  let sale: {
    id: number;
    business_id: number;
    branch_id: number;
    status: string;
    total_amount: number;
  };

  beforeEach(() => {
    jest.resetAllMocks();
    sale = {
      id: 10,
      business_id: 1,
      branch_id: 2,
      status: 'COMPLETED',
      total_amount: 1250.75,
    };
    repository.findByIdForBusiness.mockResolvedValue(sale);
    repository.isFullyPaidForBusiness.mockResolvedValue(true);
    club.createClaim.mockResolvedValue(claim);
    club.getClaimStatus.mockResolvedValue({
      id: 'claim-1',
      external_reference: '10',
      status: 'PENDING',
      points_earned: null,
      customer: null,
      completed_at: null,
    });
  });

  describe('customer synchronization', () => {
    const completed = {
      id: '2',
      external_reference: '10',
      status: 'COMPLETED',
      points_earned: 155,
      completed_at: '2026-12-11T19:11:28.575Z',
      customer: {
        id: '158',
        name: 'Juan Pérez',
        phone: '5493531234567',
        email: null,
      },
    };
    const client = {};
    beforeEach(() => {
      club.getClaimStatus.mockResolvedValue(completed);
      repository.withTransaction.mockImplementation((work) => work(client));
      repository.lockForLoyaltySync.mockResolvedValue(sale);
      repository.upsertLoyaltyCustomer.mockResolvedValue('48');
      repository.attachLoyaltyCustomer.mockResolvedValue(true);
    });

    it.each([
      null,
      'whatsapp-5493531234567@local.invalid',
      'Fake@LOCAL.INVALID',
      'juan@example.com',
    ])(
      'maps the external customer and normalizes contact email %s',
      async (email) => {
        club.getClaimStatus.mockResolvedValue({
          ...completed,
          customer: { ...completed.customer, email },
        });
        await expect(
          service.syncLoyaltyForBusiness('10', user),
        ).resolves.toEqual({
          sale_id: '10',
          customer_id: '48',
          status: 'COMPLETED',
          points_earned: 155,
        });
        expect(club.getClaimStatus).toHaveBeenCalledWith('10');
        expect(repository.lockForLoyaltySync).toHaveBeenCalledWith(
          client,
          10,
          1,
          [2],
        );
        expect(repository.upsertLoyaltyCustomer).toHaveBeenCalledWith(
          client,
          1,
          {
            external_reference: '158',
            name: 'Juan Pérez',
            phone: '5493531234567',
            email: email === 'juan@example.com' ? email : null,
          },
        );
        expect(repository.attachLoyaltyCustomer).toHaveBeenCalledWith(
          client,
          10,
          1,
          '48',
        );
      },
    );

    it.each(['PENDING', 'EXPIRED'])(
      'rejects %s without writes',
      async (status) => {
        club.getClaimStatus.mockResolvedValue({ ...completed, status });
        await expect(
          service.syncLoyaltyForBusiness('10', user),
        ).rejects.toThrow(ConflictException);
        expect(repository.withTransaction).not.toHaveBeenCalled();
      },
    );

    it('rejects a mismatched sale reference', async () => {
      club.getClaimStatus.mockResolvedValue({
        ...completed,
        external_reference: '126',
      });
      await expect(service.syncLoyaltyForBusiness('10', user)).rejects.toThrow(
        BadGatewayException,
      );
      expect(repository.withTransaction).not.toHaveBeenCalled();
    });

    it.each([
      null,
      { ...completed.customer, id: '' },
      { ...completed.customer, name: 'x'.repeat(201) },
    ])('rejects invalid completed customer data', async (customer) => {
      club.getClaimStatus.mockResolvedValue({ ...completed, customer });
      await expect(service.syncLoyaltyForBusiness('10', user)).rejects.toThrow(
        BadGatewayException,
      );
      expect(repository.withTransaction).not.toHaveBeenCalled();
    });

    it('rechecks payment under the lock', async () => {
      repository.isFullyPaidForBusiness
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      await expect(service.syncLoyaltyForBusiness('10', user)).rejects.toThrow(
        ConflictException,
      );
      expect(repository.upsertLoyaltyCustomer).not.toHaveBeenCalled();
    });

    it('rejects a sale no longer accessible under the lock', async () => {
      repository.lockForLoyaltySync.mockResolvedValue(null);
      await expect(service.syncLoyaltyForBusiness('10', user)).rejects.toThrow(
        NotFoundException,
      );
      expect(repository.upsertLoyaltyCustomer).not.toHaveBeenCalled();
    });

    it('throws within the transaction if another customer is associated', async () => {
      repository.attachLoyaltyCustomer.mockResolvedValue(false);
      await expect(service.syncLoyaltyForBusiness('10', user)).rejects.toThrow(
        ConflictException,
      );
    });

    it('rejects unauthorized branches and unpaid sales before calling the provider', async () => {
      sale.branch_id = 3;
      await expect(service.syncLoyaltyForBusiness('10', user)).rejects.toThrow(
        ForbiddenException,
      );
      expect(club.getClaimStatus).not.toHaveBeenCalled();
      sale.branch_id = 2;
      repository.isFullyPaidForBusiness.mockResolvedValue(false);
      await expect(service.syncLoyaltyForBusiness('10', user)).rejects.toThrow(
        ConflictException,
      );
      expect(club.getClaimStatus).not.toHaveBeenCalled();
    });
  });

  it('uses the persisted total and string sale ID for an authorized paid sale', async () => {
    await expect(
      service.requestLoyaltyForBusiness('10', user),
    ).resolves.toEqual(claim);
    expect(repository.findByIdForBusiness).toHaveBeenCalledWith(
      10,
      1,
      undefined,
    );
    expect(repository.isFullyPaidForBusiness).toHaveBeenCalledWith(10, 1);
    expect(club.createClaim).toHaveBeenCalledWith('10', 1250.75);
  });

  it.each(['0', '-1', 'invalid', '1.5', '9007199254740992'])(
    'rejects invalid sale ID %s before querying',
    async (id) => {
      await expect(service.requestLoyaltyForBusiness(id, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(repository.findByIdForBusiness).not.toHaveBeenCalled();
      expect(club.createClaim).not.toHaveBeenCalled();
    },
  );

  it('returns 404 for a missing or foreign sale', async () => {
    repository.findByIdForBusiness.mockResolvedValue(null);
    await expect(service.requestLoyaltyForBusiness('10', user)).rejects.toThrow(
      NotFoundException,
    );
    expect(club.createClaim).not.toHaveBeenCalled();
  });

  it('rejects a foreign business hint before querying', async () => {
    await expect(
      service.requestLoyaltyForBusiness('10', user, '9'),
    ).rejects.toThrow(ForbiddenException);
    expect(repository.findByIdForBusiness).not.toHaveBeenCalled();
    expect(club.createClaim).not.toHaveBeenCalled();
  });

  it('rejects a sale from an unassigned branch in the same business', async () => {
    sale.branch_id = 3;
    await expect(service.requestLoyaltyForBusiness('10', user)).rejects.toThrow(
      ForbiddenException,
    );
    expect(repository.isFullyPaidForBusiness).not.toHaveBeenCalled();
    expect(club.createClaim).not.toHaveBeenCalled();
  });

  it('does not treat an empty branch assignment as access to all branches', async () => {
    const unassigned = {
      ...user,
      authorization: { ...user.authorization!, branchIds: [] },
    };
    await expect(
      service.requestLoyaltyForBusiness('10', unassigned),
    ).rejects.toThrow(ForbiddenException);
    expect(club.createClaim).not.toHaveBeenCalled();
  });

  it.each(['OPEN', 'CANCELLED'])(
    'rejects a %s sale without contacting Luggo Club',
    async (status) => {
      sale.status = status;
      await expect(
        service.requestLoyaltyForBusiness('10', user),
      ).rejects.toThrow(ConflictException);
      expect(club.createClaim).not.toHaveBeenCalled();
    },
  );

  it('rejects unpaid, partially paid or refunded sales', async () => {
    repository.isFullyPaidForBusiness.mockResolvedValue(false);
    await expect(service.requestLoyaltyForBusiness('10', user)).rejects.toThrow(
      ConflictException,
    );
    expect(club.createClaim).not.toHaveBeenCalled();
  });

  it.each([0, -1, NaN, Infinity])(
    'rejects an invalid total %s',
    async (total) => {
      sale.total_amount = total;
      await expect(
        service.requestLoyaltyForBusiness('10', user),
      ).rejects.toThrow(ConflictException);
      expect(club.createClaim).not.toHaveBeenCalled();
    },
  );

  it.each([{ amount: 1 }, { external_reference: 'another-sale' }, []])(
    'rejects client supplied claim data',
    async (body) => {
      await expect(
        service.requestLoyaltyForBusiness('10', user, undefined, body),
      ).rejects.toThrow(BadRequestException);
      expect(repository.findByIdForBusiness).not.toHaveBeenCalled();
      expect(club.createClaim).not.toHaveBeenCalled();
    },
  );

  it('accepts an empty JSON body', async () => {
    await expect(
      service.requestLoyaltyForBusiness('10', user, undefined, {}),
    ).resolves.toEqual(claim);
  });

  it('propagates communication failures and leaves the paid sale untouched', async () => {
    const original = { ...sale };
    club.createClaim.mockRejectedValue(new GatewayTimeoutException());
    await expect(service.requestLoyaltyForBusiness('10', user)).rejects.toThrow(
      GatewayTimeoutException,
    );
    expect(sale).toEqual(original);
    expect(club.createClaim).toHaveBeenCalledTimes(1);
  });

  it.each(['PENDING', 'COMPLETED', 'EXPIRED'])(
    'reads loyalty status %s by sale reference without creating a claim or changing the sale',
    async (status) => {
      const response = {
        id: 'claim-1',
        external_reference: '10',
        status,
        points_earned: status === 'COMPLETED' ? 125 : null,
        customer: null,
        completed_at: status === 'COMPLETED' ? '2026-12-14T12:00:00Z' : null,
      };
      const original = { ...sale };
      club.getClaimStatus.mockResolvedValue(response);
      await expect(service.getLoyaltyForBusiness('10', user)).resolves.toEqual(
        response,
      );
      expect(repository.findByIdForBusiness).toHaveBeenCalledWith(
        10,
        1,
        undefined,
      );
      expect(repository.isFullyPaidForBusiness).toHaveBeenCalledWith(10, 1);
      expect(club.getClaimStatus).toHaveBeenCalledWith('10');
      expect(club.createClaim).not.toHaveBeenCalled();
      expect(sale).toEqual(original);
    },
  );

  it('rejects an invalid sale ID before reading loyalty status', async () => {
    await expect(
      service.getLoyaltyForBusiness('invalid', user),
    ).rejects.toThrow(BadRequestException);
    expect(repository.findByIdForBusiness).not.toHaveBeenCalled();
    expect(club.getClaimStatus).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing or foreign sale without reading loyalty status', async () => {
    repository.findByIdForBusiness.mockResolvedValue(null);
    await expect(service.getLoyaltyForBusiness('10', user)).rejects.toThrow(
      NotFoundException,
    );
    expect(club.getClaimStatus).not.toHaveBeenCalled();
  });

  it('rejects another business before reading loyalty status', async () => {
    await expect(
      service.getLoyaltyForBusiness('10', user, '9'),
    ).rejects.toThrow(ForbiddenException);
    expect(repository.findByIdForBusiness).not.toHaveBeenCalled();
    expect(club.getClaimStatus).not.toHaveBeenCalled();
  });

  it('rejects an unassigned branch before reading loyalty status', async () => {
    sale.branch_id = 3;
    await expect(service.getLoyaltyForBusiness('10', user)).rejects.toThrow(
      ForbiddenException,
    );
    expect(club.getClaimStatus).not.toHaveBeenCalled();
  });

  it.each(['OPEN', 'CANCELLED'])(
    'rejects a %s sale before reading loyalty status',
    async (status) => {
      sale.status = status;
      await expect(service.getLoyaltyForBusiness('10', user)).rejects.toThrow(
        ConflictException,
      );
      expect(club.getClaimStatus).not.toHaveBeenCalled();
    },
  );

  it('rejects an unpaid sale before reading loyalty status', async () => {
    repository.isFullyPaidForBusiness.mockResolvedValue(false);
    await expect(service.getLoyaltyForBusiness('10', user)).rejects.toThrow(
      ConflictException,
    );
    expect(club.getClaimStatus).not.toHaveBeenCalled();
  });

  it.each([new NotFoundException(), new GatewayTimeoutException()])(
    'propagates missing claims and communication errors without creating a claim',
    async (error) => {
      const original = { ...sale };
      club.getClaimStatus.mockRejectedValue(error);
      await expect(service.getLoyaltyForBusiness('10', user)).rejects.toBe(
        error,
      );
      expect(club.createClaim).not.toHaveBeenCalled();
      expect(sale).toEqual(original);
    },
  );
});

describe('SalesRepository loyalty payment check', () => {
  const database = { query: jest.fn() };
  const repository = new SalesRepository(
    database as unknown as DatabaseService,
    {} as SaleItemsRepository,
    {} as StockMovementsRepository,
  );

  it('scopes the payment check to the business and counts only completed payments', async () => {
    database.query.mockResolvedValue({ rows: [{ paid: true }] });
    await expect(repository.isFullyPaidForBusiness(10, 1)).resolves.toBe(true);
    const [sql, values] = database.query.mock.calls.at(-1)!;
    expect(values).toEqual([10, 1]);
    expect(sql).toContain('s.id = $1 AND s.business_id = $2');
    expect(sql).toContain("s.status = 'COMPLETED'");
    expect(sql).toContain("p.status = 'COMPLETED'");
    expect(sql).toContain('SUM(p.amount)');
  });

  it.each([{ rows: [] }, { rows: [{ paid: false }] }])(
    'denies a missing or unpaid sale',
    async ({ rows }) => {
      database.query.mockResolvedValue({ rows });
      await expect(repository.isFullyPaidForBusiness(10, 1)).resolves.toBe(
        false,
      );
    },
  );
});
