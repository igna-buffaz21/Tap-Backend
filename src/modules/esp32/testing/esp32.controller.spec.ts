import { Module } from '@nestjs/common';
import { MercadoPagoModule } from '../../mercadopago/mercadopago.module';
import { MercadoPagoService } from '../../mercadopago/mercadopago.service';

@Module({
  providers: [
    {
      provide: MercadoPagoService,
      useValue: {},
    },
  ],
  exports: [MercadoPagoService],
})
class TestMercadoPagoModule {}
import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter } from 'node:events';
import {
  ConflictException,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import { User } from '../../users/entities/user.entity';
import { SetDoorStateDto } from '../types/dto/set-door-state.dto';
import { Esp32Module } from '../esp32.module';
import { DatabaseModule } from '../../../database/database.module';
import { DatabaseService } from '../../../database/database.service';
import { Esp32Controller } from '../esp32.controller';
import { Cm2000Service } from '../services/cm2000.service';
import { DoorService } from '../services/door.service';
import { SerialService } from '../services/serial.service';
import { SensorService } from '../services/sensor.service';
import type { MessageEvent } from '@nestjs/common';

describe('ESP32 controller with the shared reader service', () => {
  let module: TestingModule;
  let controller: Esp32Controller;
  let reader: Cm2000Service;
  const serial = {
    events: new EventEmitter(),
    isConnected: true,
    listPorts: jest.fn(),
    connect: jest.fn(),
  };
  const door = { state: 'open', open: jest.fn(), close: jest.fn() };
  const user = {
    authorization: { userId: 1, businessId: 10, branchIds: [20], roles: [] },
  } as User;

  beforeEach(async () => {
    jest.resetAllMocks();
    serial.isConnected = true;
    module = await Test.createTestingModule({
      imports: [DatabaseModule, Esp32Module.forApi()],
    })
      .overrideModule(MercadoPagoModule)
      .useModule(TestMercadoPagoModule)
      .overrideProvider(DatabaseService)
      .useValue({ query: jest.fn() })
      .overrideProvider(SerialService)
      .useValue(serial)
      .overrideProvider(DoorService)
      .useValue(door)
      .compile();
    controller = module.get(Esp32Controller);
    reader = module.get(Cm2000Service);
    jest.spyOn(reader, 'stopAllOperations').mockResolvedValue(undefined);
    jest.useFakeTimers();
  });

  afterEach(async () => {
    await module.close();
    jest.useRealTimers();
    serial.events.removeAllListeners();
  });

  it.each(['open', 'closed'] as const)(
    'confirms the manual %s command',
    async (state) => {
      await expect(controller.setDoorState({ state })).resolves.toEqual({
        door: state,
      });
      expect(state === 'open' ? door.open : door.close).toHaveBeenCalledTimes(
        1,
      );
    },
  );

  it('rejects invalid door states through DTO validation', async () => {
    const pipe = new ValidationPipe({ transform: true });
    for (const body of [{}, { state: 'invalid' }, { state: null }]) {
      await expect(
        pipe.transform(body, { type: 'body', metatype: SetDoorStateDto }),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it('auto-connects to the only USB device without hardware IDs', async () => {
    serial.isConnected = false;
    serial.listPorts.mockResolvedValue([{ path: '/dev/ttyUSB0' }]);
    await expect(controller.setDoorState({ state: 'open' })).resolves.toEqual({
      door: 'open',
    });
    expect(serial.connect).toHaveBeenCalledWith('/dev/ttyUSB0');
    expect(door.open).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ports: [] },
    { ports: [{ path: '/dev/ttyUSB0' }, { path: '/dev/ttyUSB1' }] },
  ])(
    'does not move the door without a unique USB device: $ports',
    async ({ ports }) => {
      serial.isConnected = false;
      serial.listPorts.mockResolvedValue(ports);
      await expect(
        controller.setDoorState({ state: 'closed' }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(serial.connect).not.toHaveBeenCalled();
      expect(door.close).not.toHaveBeenCalled();
    },
  );

  it('waits for ACK and blocks other door, read and checkout operations', async () => {
    let confirm!: () => void;
    door.open.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          confirm = resolve;
        }),
    );
    const opening = controller.setDoorState({ state: 'open' });
    await jest.advanceTimersByTimeAsync(0);
    await expect(controller.getSensorStatus()).resolves.toMatchObject({
      busy: true,
      ready: false,
    });
    await expect(
      controller.setDoorState({ state: 'closed' }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(controller.readTag()).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(reader.runFlow()).rejects.toBeInstanceOf(ConflictException);
    const checkout = jest.fn();
    await expect(
      reader.runCheckout(user, 'key', checkout),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(checkout).not.toHaveBeenCalled();
    confirm();
    await expect(opening).resolves.toEqual({ door: 'open' });
    await expect(controller.getSensorStatus()).resolves.toMatchObject({
      busy: false,
    });
  });

  it('blocks manual movement while a tag is being read', async () => {
    jest.spyOn(reader, 'startInventory').mockImplementation(() => undefined);
    const reading = controller.readTag();
    await expect(
      controller.setDoorState({ state: 'closed' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(door.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5000);
    await reading;
  });

  it('reports missing ACK without success and releases the manual lock', async () => {
    door.open.mockRejectedValueOnce(new Error('Sin ACK'));
    await expect(
      controller.setDoorState({ state: 'open' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(controller.setDoorState({ state: 'closed' })).resolves.toEqual(
      { door: 'closed' },
    );
  });

  it('returns the unique tag from the module service after five seconds', async () => {
    const tag = { epc: 'E2000017221101441890ABCD', antenna: 4, rssiRaw: 100 };
    jest.spyOn(reader, 'startInventory').mockImplementation(() => {
      reader.events.emit('tag', tag);
    });
    const response = controller.readTag();
    await jest.advanceTimersByTimeAsync(5000);
    await expect(response).resolves.toEqual({ found: true, tag });
  });

  it('returns no tag if more than one EPC is detected', async () => {
    jest.spyOn(reader, 'startInventory').mockImplementation(() => {
      reader.events.emit('tag', { epc: 'ONE', antenna: 4, rssiRaw: 100 });
      reader.events.emit('tag', { epc: 'TWO', antenna: 4, rssiRaw: 100 });
    });
    const response = controller.readTag();
    await jest.advanceTimersByTimeAsync(5000);
    await expect(response).resolves.toEqual({ found: false, tag: null });
  });

  it('exposes concurrent requests as conflict errors', async () => {
    jest.spyOn(reader, 'startInventory').mockImplementation(() => undefined);
    const first = controller.readTag();
    await expect(controller.readTag()).rejects.toBeInstanceOf(
      ConflictException,
    );
    await jest.advanceTimersByTimeAsync(5000);
    await first;
  });

  it('exposes hardware failure as service unavailable', async () => {
    jest.spyOn(reader, 'startInventory').mockImplementation(() => {
      throw new Error('Hardware desconectado');
    });
    await expect(controller.readTag()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('streams the current state, confirms after 1 second and sends a fresh snapshot on reconnect', async () => {
    const events: MessageEvent[] = [];
    const subscription = controller
      .sensorEvents()
      .subscribe((event) => events.push(event));
    await jest.advanceTimersByTimeAsync(0);
    expect(events[0]).toEqual({
      type: 'sensor',
      data: { detected: null, confirmed: false, ready: false, busy: false },
    });
    serial.events.emit('frame', 0x12, Buffer.from([1]));
    expect(events.at(-1)).toEqual({
      type: 'sensor',
      data: { detected: true, confirmed: false, ready: false, busy: false },
    });
    await jest.advanceTimersByTimeAsync(999);
    expect((events.at(-1)!.data as { ready: boolean }).ready).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const ready = {
      type: 'sensor',
      data: { detected: true, confirmed: true, ready: true, busy: false },
    };
    expect(events.at(-1)).toEqual(ready);
    subscription.unsubscribe();
    const reconnected: MessageEvent[] = [];
    const next = controller
      .sensorEvents()
      .subscribe((event) => reconnected.push(event));
    expect(reconnected[0]).toEqual(ready);
    module.get(SensorService).consumeDetection();
    expect(reconnected.at(-1)).toEqual({
      type: 'sensor',
      data: { detected: true, confirmed: true, ready: false, busy: false },
    });
    next.unsubscribe();
  });

  it('does not announce readiness for brief detection and removes each subscriber independently', async () => {
    const sensor = module.get(SensorService);
    const baseline = serial.events.listenerCount('disconnected');
    const first = jest.fn();
    const second = jest.fn();
    const one = controller.sensorEvents().subscribe(first);
    const two = controller.sensorEvents().subscribe(second);
    await jest.advanceTimersByTimeAsync(0);
    serial.events.emit('frame', 0x12, Buffer.from([1]));
    await jest.advanceTimersByTimeAsync(900);
    serial.events.emit('frame', 0x12, Buffer.from([0]));
    one.unsubscribe();
    const calls = first.mock.calls.length;
    await jest.advanceTimersByTimeAsync(100);
    expect(second).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ ready: true }),
      }),
    );
    serial.events.emit('frame', 0x12, Buffer.from([1]));
    await jest.advanceTimersByTimeAsync(1000);
    expect(first).toHaveBeenCalledTimes(calls);
    expect(second).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ ready: true }),
      }),
    );
    two.unsubscribe();
    expect(sensor.events.listenerCount('status')).toBe(0);
    expect(reader.events.listenerCount('flowProgress')).toBe(0);
    expect(serial.events.listenerCount('disconnected')).toBe(baseline);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('streams heartbeat and flow stages without exposing EPCs, and reports availability after a read', async () => {
    const events: MessageEvent[] = [];
    const subscription = controller
      .sensorEvents()
      .subscribe((event) => events.push(event));
    await jest.advanceTimersByTimeAsync(0);
    reader.events.emit('flowProgress', {
      stage: 'reopening',
      epcs: ['PRIVATE-EPC'],
    });
    expect(events.at(-1)).toEqual({
      type: 'flow',
      data: { stage: 'reopening' },
    });
    jest.spyOn(reader, 'startInventory').mockImplementation(() => undefined);
    const reading = controller.readTag();
    await jest.advanceTimersByTimeAsync(0);
    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ busy: true, ready: false }),
      }),
    );
    await jest.advanceTimersByTimeAsync(5000);
    await reading;
    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ busy: false }),
      }),
    );
    await jest.advanceTimersByTimeAsync(10_000);
    expect(events.at(-1)).toEqual({ type: 'heartbeat', data: {} });
    subscription.unsubscribe();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['disconnected', 'transportError'])(
    'closes the stream and clears resources on %s',
    async (event) => {
      const messages: MessageEvent[] = [];
      const complete = jest.fn();
      const subscription = controller
        .sensorEvents()
        .subscribe({ next: (message) => messages.push(message), complete });
      await jest.advanceTimersByTimeAsync(0);
      serial.isConnected = false;
      serial.events.emit(event);
      expect(messages.at(-1)).toEqual(
        expect.objectContaining({ type: 'hardwareError' }),
      );
      expect(complete).toHaveBeenCalledTimes(1);
      expect(subscription.closed).toBe(true);
      expect(module.get(SensorService).events.listenerCount('status')).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('reports connection failure inside the stream and completes', async () => {
    serial.isConnected = false;
    serial.listPorts.mockResolvedValue([]);
    const messages: MessageEvent[] = [];
    const subscription = controller
      .sensorEvents()
      .subscribe((message) => messages.push(message));
    await jest.advanceTimersByTimeAsync(0);
    expect(messages.at(-1)).toEqual(
      expect.objectContaining({ type: 'hardwareError' }),
    );
    expect(subscription.closed).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});
