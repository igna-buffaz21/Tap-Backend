import { AuthorizationScopeService } from '../../auth/authorization-scope.service';
import type { MercadoPagoOrder } from '../../mercadopago/types/mercadopago.types';
import { SalesService } from '../../sales/sales.service';
import type { User } from '../../users/entities/user.entity';
import { PaymentsRepository } from '../payments.repository';
import { PaymentsService } from '../payments.service';
import type { RfidCheckout } from '../types/rfid-checkout.types';

describe('RFID payment reconciliation', () => {
  const client = {} as never;
  const repository = {
    findRfidCheckout: jest.fn(),
    setProviderPaymentStatus: jest.fn(),
    withTransaction: jest.fn(),
    createRfidPayment: jest.fn(),
  };
  const sales = {
    completePaidCheckout: jest.fn(),
    cancelUnpaidCheckout: jest.fn(),
    createPendingCheckout: jest.fn(),
  };
  const service = new PaymentsService(
    repository as unknown as PaymentsRepository,
    new AuthorizationScopeService(),
    sales as unknown as SalesService,
  );
  const order = {
    id: 'local-order',
    business_id: '1',
    status: 'processed',
    status_detail: 'accredited',
    requested_amount: '1000.00',
    accredited_amount: '1000.00',
  } as MercadoPagoOrder;
  let checkout: RfidCheckout;

  beforeEach(() => {
    jest.resetAllMocks();
    checkout = {
      cart_detected_at: null,
      accredited_at: null,
      duration_seconds: null,
      payment_id: 3,
      sale_id: 4,
      branch_id: 2,
      created_by: 7,
      payment_status: 'PENDING',
      sale_status: 'OPEN',
      amount: '1000.00',
      items: [],
    };
    sales.completePaidCheckout.mockImplementation(async () => {
      checkout.sale_status = 'COMPLETED';
    });
    sales.cancelUnpaidCheckout.mockImplementation(async () => {
      checkout.sale_status = 'CANCELLED';
    });
    repository.findRfidCheckout.mockImplementation(async () => ({
      ...checkout,
    }));
    repository.setProviderPaymentStatus.mockImplementation(
      async (_client, _business, _orderId, status) => {
        checkout.payment_status = status;
      },
    );
  });

  it('prepares a sale and pending payment without RFID tags through the existing workflow', async () => {
    const sale = {
      branch_id: 2,
      customer_id: null,
      discount_amount: 0,
      notes: null,
      items: [{ product_id: 12, quantity: 2, unit_price: 500, subtotal: 1000 }],
    };
    repository.findRfidCheckout.mockResolvedValueOnce(null);
    sales.createPendingCheckout.mockResolvedValue({ id: 4 });
    await service.prepareRfidCheckout(client, order, sale, 7, true);
    expect(sales.createPendingCheckout).toHaveBeenCalledWith(
      client,
      1,
      7,
      sale,
    );
    expect(repository.createRfidPayment).toHaveBeenCalledWith(
      client,
      1,
      4,
      order.id,
    );
    expect(repository.setProviderPaymentStatus).not.toHaveBeenCalled();
  });

  it('records one completed sale and payment for duplicate accredited notifications', async () => {
    await service.reconcileMercadoPago(client, order);
    await service.reconcileMercadoPago(client, order);
    expect(sales.completePaidCheckout).toHaveBeenCalledTimes(1);
    expect(sales.completePaidCheckout).toHaveBeenCalledWith(
      client,
      1,
      4,
      '1000.00',
    );
    expect(repository.setProviderPaymentStatus).toHaveBeenCalledTimes(1);
    expect(checkout.payment_status).toBe('COMPLETED');
  });

  it('does not mark payment completed if completing the sale fails', async () => {
    sales.completePaidCheckout.mockRejectedValueOnce(
      new Error('Insufficient stock'),
    );
    await expect(service.reconcileMercadoPago(client, order)).rejects.toThrow(
      'Insufficient stock',
    );
    expect(repository.setProviderPaymentStatus).not.toHaveBeenCalled();
  });

  it('rejects an amount mismatch before changing sale or payment', async () => {
    checkout.amount = '999.00';
    await expect(service.reconcileMercadoPago(client, order)).rejects.toThrow(
      'amount does not match',
    );
    expect(sales.completePaidCheckout).not.toHaveBeenCalled();
  });

  it.each([
    ['canceled', 'CANCELLED'],
    ['expired', 'CANCELLED'],
    ['failed', 'FAILED'],
  ])(
    'closes an unpaid %s checkout without recording a sale',
    async (status, paymentStatus) => {
      await service.reconcileMercadoPago(client, { ...order, status });
      expect(sales.cancelUnpaidCheckout).toHaveBeenCalledWith(client, 1, 4);
      expect(checkout.payment_status).toBe(paymentStatus);
      expect(sales.completePaidCheckout).not.toHaveBeenCalled();
    },
  );

  it('does not reopen a cancelled checkout after a late accreditation', async () => {
    checkout.payment_status = 'CANCELLED';
    checkout.sale_status = 'CANCELLED';
    await service.reconcileMercadoPago(client, order);
    expect(checkout.payment_status).toBe('COMPLETED');
    expect(checkout.sale_status).toBe('CANCELLED');
    expect(sales.completePaidCheckout).not.toHaveBeenCalled();
  });

  it('leaves standalone Mercado Pago orders independent', async () => {
    repository.findRfidCheckout.mockResolvedValueOnce(null);
    await service.reconcileMercadoPago(client, order);
    expect(sales.completePaidCheckout).not.toHaveBeenCalled();
  });

  it('prevents confirming a provider-controlled sale through the manual payment endpoint', async () => {
    const tx = {
      lockTarget: jest.fn().mockResolvedValue({
        total_price: 1000,
        status: 'OPEN',
        has_mercadopago_order: true,
      }),
      insert: jest.fn(),
    };
    repository.withTransaction.mockImplementation(async (_access, work) =>
      work(tx),
    );
    const user = { authorization: { userId: 7, businessId: 1 } } as User;
    await expect(
      service.createForBusiness({ sale_id: 4, amount: 1000 }, user),
    ).rejects.toThrow('Manage this payment');
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('prevents deleting a pending provider-controlled payment', async () => {
    const tx = {
      findPayment: jest.fn().mockResolvedValue({
        id: 3,
        status: 'PENDING',
        mercadopago_order_id: 'local-order',
      }),
      remove: jest.fn(),
    };
    repository.withTransaction.mockImplementation(async (_access, work) =>
      work(tx),
    );
    const user = { authorization: { userId: 7, businessId: 1 } } as User;
    await expect(service.removeForBusiness(3, user)).rejects.toThrow(
      'cannot be deleted manually',
    );
    expect(tx.remove).not.toHaveBeenCalled();
  });
});
