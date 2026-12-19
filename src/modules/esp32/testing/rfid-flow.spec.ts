import { Subject } from 'rxjs';
import type { MessageEvent } from '@nestjs/common';
import { MercadoPagoService } from '../../mercadopago/mercadopago.service';
import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Esp32Controller } from '../esp32.controller';
import { ProductIdentificationsService } from '../../product-identifications/product-identifications.service';
import { ProductIdentificationsRepository } from '../../product-identifications/product-identifications.repository';
import { User } from '../../users/entities/user.entity';
import { Cm2000Service } from '../services/cm2000.service';
import { DoorService } from '../services/door.service';
import { SerialService } from '../services/serial.service';
import { SensorService } from '../services/sensor.service';

jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn() }));

describe('RFID flow endpoint', () => {
  const serial = {
    events: new EventEmitter(),
    isConnected: true,
    listPorts: jest.fn(),
    connect: jest.fn(),
  };
  const sensor = new SensorService(serial as unknown as SerialService);
  const door = { open: jest.fn(), close: jest.fn(), state: 'open' };
  const reader = Object.assign(
    new Cm2000Service(
      serial as unknown as SerialService,
      door as unknown as DoorService,
      sensor,
    ),
    {
      stopAllOperations: jest.fn(),
      selectAntenna: jest.fn(),
      inventory: jest.fn(),
      startInventory: jest.fn(),
    },
  );
  const repository = { findProductsByRfidValuesForBusiness: jest.fn() };
  const identifications = new ProductIdentificationsService(
    repository as unknown as ProductIdentificationsRepository,
  );
  const controller = new Esp32Controller(reader, identifications, {
    createRfidCheckout: (
      _user: unknown,
      _branch: unknown,
      _key: unknown,
      scan: () => Promise<unknown>,
    ) => scan(),
  } as unknown as MercadoPagoService);
  const user = { authorization: { businessId: 7 } } as User;
  const product = { id: '12', business_id: '7', name: 'Café' };
  const tag = { epc: 'CAFE00000001000000000002', antenna: 4, rssiRaw: 100 };

  function detect(state: boolean) {
    const onFrame = Reflect.get(sensor, 'onFrame') as (
      type: number,
      data: Buffer,
    ) => void;
    onFrame.call(sensor, 0x12, Buffer.from([state ? 1 : 0]));
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.resetAllMocks();
    Reflect.get(reader, 'checkoutSubscription')?.unsubscribe();
    Reflect.set(reader, 'checkoutSubscription', null);
    Reflect.set(reader, 'mercadoPago', undefined);
    Reflect.set(reader, 'checkoutKey', null);
    serial.events.removeAllListeners();
    reader.events.removeAllListeners();
    serial.isConnected = true;
    Reflect.set(sensor, 'detected', null);
    Reflect.set(sensor, 'consumed', false);
    detect(true);
    sensor.events.removeAllListeners();
    repository.findProductsByRfidValuesForBusiness.mockResolvedValue([
      { ...product, identification_value: '00000001' },
    ]);
    serial.listPorts.mockResolvedValue([{ path: '/dev/ttyUSB0' }]);
    serial.connect.mockResolvedValue(undefined);
    door.open.mockResolvedValue(undefined);
    door.close.mockResolvedValue(undefined);
    reader.stopAllOperations.mockResolvedValue(undefined);
    reader.selectAntenna.mockResolvedValue(undefined);
    reader.inventory.mockImplementation(async () => {
      reader.events.emit('tag', tag);
      reader.events.emit('tag', tag);
      return [tag];
    });
    jest.mocked(delay).mockImplementation(
      (ms, value, options) =>
        new Promise((resolve, reject) => {
          const signal = options?.signal;
          const abort = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            reject(signal?.reason);
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve(value);
          }, ms);
          signal?.addEventListener('abort', abort, { once: true });
          if (signal?.aborted) abort();
        }) as ReturnType<typeof delay>,
    );
    await jest.advanceTimersByTimeAsync(1000);
  });

  afterEach(() => jest.useRealTimers());

  it('runs the complete sequence and returns deduplicated EPCs only after the final opening ACK', async () => {
    let confirmOpening!: () => void;
    door.open.mockResolvedValueOnce(undefined).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          confirmOpening = resolve;
        }),
    );
    const finished = controller.runFlow(user);
    let completed = false;
    void finished.then(() => {
      completed = true;
    });
    await jest.advanceTimersByTimeAsync(2999);
    expect(door.close).not.toHaveBeenCalled();
    expect(reader.inventory).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(door.close).toHaveBeenCalledTimes(1);
    expect(reader.selectAntenna).toHaveBeenCalledWith(4);
    reader.events.emit('tag', { ...tag, epc: 'SECOND' });
    await jest.advanceTimersByTimeAsync(5999);
    expect(door.open).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(door.open).toHaveBeenCalledTimes(2);
    expect(completed).toBe(false);
    confirmOpening();
    await expect(finished).resolves.toEqual({
      products: [
        { epc: tag.epc, product },
        { epc: 'SECOND', product: null },
      ],
      total: 2,
      door: 'open',
    });
    expect(reader.events.listenerCount('tag')).toBe(0);
    expect(serial.events.eventNames()).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps the checkout door closed after reading and blocks another flow or tag registration', async () => {
    const detectedAt = new Date(Date.now() - 1000);
    const finished = reader.runFlow(undefined, {
      sensorTriggered: true,
      checkoutKey: '22222222-2222-4222-8222-222222222222',
    });
    await jest.advanceTimersByTimeAsync(9500);
    await expect(finished).resolves.toMatchObject({
      door: 'closed',
      cart_detected_at: detectedAt,
    });
    expect(door.open).toHaveBeenCalledTimes(1);
    expect(door.close).toHaveBeenCalledTimes(1);
    await expect(reader.readSingleTag()).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(reader.runFlow()).rejects.toBeInstanceOf(ConflictException);
    await expect(controller.getSensorStatus()).resolves.toMatchObject({
      busy: true,
      ready: false,
    });
  });

  it('opens the checkout door on a reading error and returns an error to the interface', async () => {
    reader.inventory.mockRejectedValueOnce(new Error('Falló la lectura RFID'));
    const assertion = expect(
      controller.runFlow(
        user,
        { branch_id: 2 },
        '22222222-2222-4222-8222-222222222222',
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    await jest.advanceTimersByTimeAsync(4000);
    await assertion;
    expect(door.close).toHaveBeenCalledTimes(1);
    expect(door.open).toHaveBeenCalledTimes(2);
    await expect(controller.getSensorStatus()).resolves.toMatchObject({
      busy: false,
    });
  });

  it.each(['accredited', 'failed', 'expired', 'stream error'])(
    'finishes a checkout on %s, opens once and reports its result',
    async (state) => {
      const updates = new Subject<MessageEvent>();
      const mp = {
        observeOrder: jest.fn().mockResolvedValue(updates),
        cancelRfidCheckout: jest.fn().mockResolvedValue(undefined),
      };
      Reflect.set(reader, 'mercadoPago', mp);
      const front = jest.fn();
      reader.events.on('checkout', front);
      const key = '22222222-2222-4222-8222-222222222222';
      const finished = reader.runCheckout(user, key, async () => {
        await reader.runFlow(undefined, {
          sensorTriggered: true,
          checkoutKey: key,
        });
        return {
          products: [],
          total: 1,
          payment_order: { id: 'local-order' },
        } as Awaited<ReturnType<MercadoPagoService['createRfidCheckout']>>;
      });
      await jest.advanceTimersByTimeAsync(9500);
      await finished;
      expect(door.open).toHaveBeenCalledTimes(1);
      updates.next({
        type: 'payment',
        data: { status: 'created', checkout: { success: false } },
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(door.open).toHaveBeenCalledTimes(1);
      if (state === 'stream error') updates.error(new Error('connection lost'));
      else
        updates.next({
          type: 'payment',
          data: {
            status: state === 'accredited' ? 'processed' : state,
            checkout: { success: state === 'accredited' },
          },
        });
      await jest.advanceTimersByTimeAsync(0);
      expect(door.open).toHaveBeenCalledTimes(2);
      expect(front).toHaveBeenLastCalledWith(
        expect.objectContaining({
          stage: state === 'accredited' ? 'completed' : 'error',
          door: 'open',
          order_id: 'local-order',
          message: expect.any(String),
        }),
      );
      expect(mp.cancelRfidCheckout).toHaveBeenCalledTimes(
        state === 'accredited' ? 0 : 1,
      );
      expect(Reflect.get(reader, 'checkoutKey')).toBeNull();
      updates.next({ type: 'payment', data: { checkout: { success: true } } });
      await jest.advanceTimersByTimeAsync(0);
      expect(door.open).toHaveBeenCalledTimes(2);
      expect(updates.observed).toBe(false);
    },
  );

  it('cancels and opens if preparing the order fails after reading', async () => {
    const mp = { cancelRfidCheckout: jest.fn().mockResolvedValue(undefined) };
    Reflect.set(reader, 'mercadoPago', mp);
    const front = jest.fn();
    reader.events.on('checkout', front);
    const key = '22222222-2222-4222-8222-222222222222';
    const result = reader.runCheckout(user, key, async () => {
      await reader.runFlow(undefined, {
        sensorTriggered: true,
        checkoutKey: key,
      });
      throw new Error('Cannot create order');
    });
    const assertion = expect(result).rejects.toMatchObject({
      response: { code: 'RFID_CHECKOUT_ERROR', door: 'open' },
    });
    await jest.advanceTimersByTimeAsync(9500);
    await assertion;
    expect(mp.cancelRfidCheckout).toHaveBeenCalledWith(key, user);
    expect(door.open).toHaveBeenCalledTimes(2);
    expect(front).toHaveBeenLastCalledWith(
      expect.objectContaining({ stage: 'error', door: 'open' }),
    );
    expect(Reflect.get(reader, 'checkoutKey')).toBeNull();
  });

  it.each([
    {
      error: new BadRequestException('Insufficient stock for RFID checkout'),
      reason: 'Insufficient stock for RFID checkout',
      statusCode: 400,
    },
    {
      error: new BadRequestException({ message: ['Invalid product', 'Invalid price'] }),
      reason: 'Invalid product; Invalid price',
      statusCode: 400,
    },
    {
      error: new Error('Internal database details must not be exposed'),
      reason: 'No se pudo completar la compra.',
      statusCode: 503,
    },
  ])('returns the safe checkout reason: $reason', async ({ error, reason, statusCode }) => {
    const mp = { cancelRfidCheckout: jest.fn().mockResolvedValue(undefined) };
    Reflect.set(reader, 'mercadoPago', mp);
    const front = jest.fn();
    reader.events.on('checkout', front);
    const key = '22222222-2222-4222-8222-222222222222';
    const result = reader.runCheckout(user, key, async () => {
      await reader.runFlow(undefined, {
        sensorTriggered: true,
        checkoutKey: key,
      });
      throw error;
    });
    const assertion = expect(result).rejects.toMatchObject({
      status: statusCode,
      response: {
        statusCode,
        message: `${reason} La compra fue cancelada y la puerta fue abierta.`,
        reason,
        code: 'RFID_CHECKOUT_ERROR',
        door: 'open',
      },
    });
    await jest.advanceTimersByTimeAsync(9500);
    await assertion;
    expect(front).toHaveBeenLastCalledWith(
      expect.objectContaining({ stage: 'error', message: reason, door: 'open' }),
    );
    expect(mp.cancelRfidCheckout).toHaveBeenCalledWith(key, user);
  });

  it('reports detection readiness and rejects a flow until the full stable second', async () => {
    detect(false);
    await expect(controller.getSensorStatus()).resolves.toEqual({
      detected: false,
      confirmed: false,
      ready: false,
      busy: false,
    });
    await expect(controller.runFlow(user)).rejects.toBeInstanceOf(
      ConflictException,
    );
    detect(true);
    await jest.advanceTimersByTimeAsync(900);
    detect(false);
    detect(true);
    await jest.advanceTimersByTimeAsync(999);
    await expect(controller.getSensorStatus()).resolves.toEqual({
      detected: true,
      confirmed: false,
      ready: false,
      busy: false,
    });
    await expect(controller.runFlow(user)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(door.open).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await expect(controller.getSensorStatus()).resolves.toEqual({
      detected: true,
      confirmed: true,
      ready: true,
      busy: false,
    });
    const finished = controller.runFlow(user);
    await expect(controller.getSensorStatus()).resolves.toEqual({
      detected: true,
      confirmed: true,
      ready: false,
      busy: true,
    });
    await jest.advanceTimersByTimeAsync(9000);
    await finished;
    await expect(controller.getSensorStatus()).resolves.toEqual({
      detected: true,
      confirmed: true,
      ready: false,
      busy: false,
    });
    await expect(controller.runFlow(user)).rejects.toBeInstanceOf(
      ConflictException,
    );
    detect(false);
    detect(true);
    await jest.advanceTimersByTimeAsync(1000);
    await expect(controller.getSensorStatus()).resolves.toEqual({
      detected: true,
      confirmed: true,
      ready: true,
      busy: false,
    });
  });

  it('returns 503 if sensor polling cannot connect', async () => {
    serial.isConnected = false;
    serial.listPorts.mockResolvedValue([]);
    await expect(controller.getSensorStatus()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(door.open).not.toHaveBeenCalled();
  });

  it('does not operate the hardware for a user without a business', async () => {
    await expect(
      controller.runFlow({ authorization: {} } as User),
    ).rejects.toThrow();
    expect(door.open).not.toHaveBeenCalled();
  });

  it('waits for the closing ACK before selecting an antenna or reading', async () => {
    let confirmClosing!: () => void;
    door.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          confirmClosing = resolve;
        }),
    );
    const finished = controller.runFlow(user);
    await jest.advanceTimersByTimeAsync(9000);
    expect(reader.selectAntenna).not.toHaveBeenCalled();
    expect(reader.inventory).not.toHaveBeenCalled();
    confirmClosing();
    await jest.advanceTimersByTimeAsync(6000);
    await finished;
  });

  it('rejects overlapping flow and read-tag requests throughout the hold without disturbing the active operation', async () => {
    const finished = controller.runFlow(user);
    await jest.advanceTimersByTimeAsync(1000);
    await expect(controller.runFlow(user)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(controller.readTag()).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(reader.stopAllOperations).toHaveBeenCalledTimes(1);
    expect(door.open).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(9000);
    await finished;
  });

  it('rejects a flow while read-tag is active', async () => {
    const finished = controller.readTag();
    await jest.advanceTimersByTimeAsync(0);
    await expect(controller.runFlow(user)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await jest.advanceTimersByTimeAsync(5000);
    await finished;
    expect(door.close).not.toHaveBeenCalled();
  });

  it('releases the reservation after failure so the next flow can finish', async () => {
    door.open.mockRejectedValueOnce(new Error('Sin ACK'));
    await expect(controller.runFlow(user)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    detect(false);
    detect(true);
    await jest.advanceTimersByTimeAsync(1000);
    const finished = controller.runFlow(user);
    await jest.advanceTimersByTimeAsync(9000);
    await expect(finished).resolves.toEqual({
      products: [{ epc: tag.epc, product }],
      total: 1,
      door: 'open',
    });
  });

  it.each(['disconnected', 'transportError', 'abort'])(
    'cleans up on %s during the hold without closing or reopening',
    async (event) => {
      const cancellation = new AbortController();
      const finished = reader.runFlow(cancellation.signal);
      const assertion = expect(finished).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await jest.advanceTimersByTimeAsync(1000);
      if (event === 'abort') cancellation.abort();
      else serial.events.emit(event);
      await assertion;
      expect(door.open).toHaveBeenCalledTimes(1);
      expect(door.close).not.toHaveBeenCalled();
      expect(reader.events.listenerCount('tag')).toBe(0);
      expect(serial.events.eventNames()).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each(['closing', 'inventory', 'final opening'])(
    'returns 503 instead of success on failed %s',
    async (stage) => {
      if (stage === 'closing')
        door.close.mockRejectedValueOnce(new Error('Sin ACK'));
      if (stage === 'inventory')
        reader.inventory.mockRejectedValueOnce(
          new Error('Inventario incompleto'),
        );
      if (stage === 'final opening')
        door.open
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error('Sin ACK'));
      const assertion = expect(controller.runFlow(user)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await jest.advanceTimersByTimeAsync(9000);
      await assertion;
      expect(reader.events.listenerCount('tag')).toBe(0);
      if (stage !== 'final opening') expect(door.open).toHaveBeenCalledTimes(1);
    },
  );
});
