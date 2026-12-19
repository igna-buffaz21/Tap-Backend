import {
  ConflictException,
  Injectable,
  OnModuleDestroy,
  ServiceUnavailableException,
  Optional,
  HttpException,
  ForbiddenException,
} from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Observable, Subscription } from 'rxjs';
import type { User } from '../../users/entities/user.entity';
import { CM2000, ESP32 } from '../types/esp32.constants';
import type {
  AntennaPowers,
  EpcWriteOptions,
  InventoryOptions,
  RfidFlowResult,
  RfidFlowOptions,
  SensorStatus,
  SensorStreamEvent,
  RfidFlowProgress,
  SingleTagReadResult,
  TagReading,
  TagRecord,
  TemperatureReading,
} from '../types/esp32.types';
import { SerialService } from './serial.service';
import { DoorService } from './door.service';
import { SensorService } from './sensor.service';
import { MercadoPagoService } from '../../mercadopago/mercadopago.service';

@Injectable()
export class Cm2000Service implements OnModuleDestroy {
  // Events: tag, round, running, stopped, diagnostic, operationError,
  // powerValues, powerApplied, temperatureValue, temperatureError,
  // temperatureAlert, writeProgress, writeSuccess, writeUnchanged, writeError.
  readonly events = new EventEmitter();
  private readonly responses = new EventEmitter();
  private buffer: Buffer = Buffer.alloc(0);
  private invalidFrames = 0;
  private unsafe = false;
  private operations: Promise<unknown> = Promise.resolve();
  private pendingOperations = 0;
  private inventoryTask: Promise<void> | null = null;
  private stopRequested = false;
  private pause: AbortController | null = null;
  private antenna = 1;
  private powers: AntennaPowers | null = null;
  private records = new Map<string, TagRecord>();
  private instants: number[] = [];
  private total = 0;
  private rounds = 0;
  private history: TemperatureReading[] = [];
  private threshold: number | null = null;
  private temperatureAlert = false;
  private temperatureTimer: ReturnType<typeof setTimeout> | null = null;
  private temperatureGeneration = 0;
  private destroyed = false;
  private singleReadActive = false;
  private manualDoorActive = false;
  private flowCancellation: AbortController | null = null;
  private connectionGeneration = 0;
  private checkoutKey: string | null = null;
  private checkoutSubscription: Subscription | null = null;
  private checkoutStarting = false;
  private checkoutFinishing = false;
  private checkoutOrderId: string | null = null;
  private checkoutUser: User | null = null;

  private readonly onData = (data: Buffer) => this.decode(data);
  private readonly onConnected = () => {
    this.connectionGeneration++;
    this.buffer = Buffer.alloc(0);
    this.unsafe = false;
    this.powers = null;
  };
  private readonly onDisconnected = () => {
    this.connectionGeneration++;
    this.unsafe = true;
    this.stopRequested = true;
    this.pause?.abort();
    this.stopTemperatureMonitoring();
    this.responses.emit('failure', new Error('Conexión serial perdida.'));
    if (this.checkoutKey && !this.flowCancellation)
      void this.finishCheckout(
        this.checkoutKey,
        'Se perdió la conexión con el ESP32.',
      );
  };

  constructor(
    private readonly serial: SerialService,
    private readonly door: DoorService,
    private readonly sensor: SensorService,
    @Optional() private readonly mercadoPago?: MercadoPagoService,
  ) {
    serial.events.on('rfid', this.onData);
    serial.events.on('connected', this.onConnected);
    serial.events.on('disconnected', this.onDisconnected);
    serial.events.on('transportError', this.onDisconnected);
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    this.checkoutSubscription?.unsubscribe();
    this.checkoutSubscription = null;
    this.events.emit('destroyed');
    this.flowCancellation?.abort(new Error('El servicio está detenido.'));
    this.stopTemperatureMonitoring();
    this.onDisconnected();
    await this.stopInventory();
    await this.operations;
    this.serial.events.off('rfid', this.onData);
    this.serial.events.off('connected', this.onConnected);
    this.serial.events.off('disconnected', this.onDisconnected);
    this.serial.events.off('transportError', this.onDisconnected);
  }

  async setDoorState(state: 'open' | 'closed') {
    if (this.sensorStatus.busy) {
      throw new ConflictException(
        'El dispositivo está ocupado o hay una compra en curso.',
      );
    }
    this.manualDoorActive = true;
    this.events.emit('availability');
    try {
      await this.ensureConnected();
      if (state === 'open') await this.door.open();
      else await this.door.close();
      return { door: state };
    } catch {
      throw new ServiceUnavailableException(
        'No se pudo confirmar la orden de la puerta.',
      );
    } finally {
      this.manualDoorActive = false;
      this.events.emit('availability');
    }
  }

  async readSingleTag(
    portPath?: string,
    signal?: AbortSignal,
  ): Promise<SingleTagReadResult> {
    if (this.checkoutKey || this.checkoutFinishing)
      throw new ConflictException(
        'Hay una compra esperando la liberación de la puerta.',
      );
    if (
      this.manualDoorActive ||
      this.singleReadActive ||
      this.flowCancellation !== null ||
      this.isInventoryRunning ||
      this.pendingOperations > 0
    ) {
      throw new ConflictException('El lector RFID está ocupado.');
    }
    this.singleReadActive = true;
    this.events.emit('availability');
    try {
      signal?.throwIfAborted();
      await this.ensureConnected(portPath, signal);

      await this.stopAllOperations();
      signal?.throwIfAborted();
      // No hay sensor de posición: null requiere enviar nuevamente la apertura.
      if (this.door.state !== 'open') await this.door.open();
      signal?.throwIfAborted();
      const tag = await new Promise<TagReading | null>((resolve, reject) => {
        const readings = new Map<string, TagReading>();
        const deadline = performance.now() + 5000;
        const cleanup = () => {
          clearTimeout(timer);
          this.events.off('tag', onTag);
          this.events.off('operationError', onError);
          this.serial.events.off('disconnected', onDisconnect);
          this.serial.events.off('transportError', onDisconnect);
          signal?.removeEventListener('abort', onAbort);
        };
        const onTag = (reading: TagReading) => {
          if (performance.now() >= deadline) return;
          readings.set(reading.epc, { ...reading });
        };
        const onError = (message: string) => {
          cleanup();
          reject(new Error(message));
        };
        const onDisconnect = () =>
          onError('Se perdió la conexión con el ESP32.');
        const onAbort = () => onError('Lectura cancelada.');
        const timer = setTimeout(() => {
          cleanup();
          resolve(readings.size === 1 ? [...readings.values()][0] : null);
        }, 5000);

        this.events.on('tag', onTag);
        this.events.on('operationError', onError);
        this.serial.events.on('disconnected', onDisconnect);
        this.serial.events.on('transportError', onDisconnect);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        try {
          this.startInventory({ antenna: 4 });
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
      return { found: tag !== null, tag };
    } catch (error) {
      throw new ServiceUnavailableException(
        error instanceof Error ? error.message : 'Error de lectura RFID.',
      );
    } finally {
      // Esperar la ronda pendiente permite cerrar el puerto sin truncar respuestas.
      try {
        await this.stopAllOperations();
      } finally {
        this.singleReadActive = false;
        this.events.emit('availability');
      }
    }
  }

  async ensureConnected(
    portPath?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (this.destroyed) throw new Error('El servicio está detenido.');
    if (this.serial.isConnected) return;
    if (portPath === undefined) {
      const candidates = (await this.serial.listPorts()).filter(
        (port) =>
          port.vendorId || /^(\/dev\/(ttyUSB|ttyACM)|COM\d+$)/i.test(port.path),
      );
      if (candidates.length !== 1) {
        throw new Error(
          'Se necesita un único puerto USB serial disponible para conectar el ESP32.',
        );
      }
      portPath = candidates[0].path;
    }
    signal?.throwIfAborted();
    await this.serial.connect(portPath);
  }

  async getSensorStatus(): Promise<SensorStatus> {
    try {
      await this.ensureConnected();
    } catch {
      throw new ServiceUnavailableException(
        'No se pudo conectar con el ESP32.',
      );
    }
    return this.sensorStatus;
  }

  private get sensorStatus(): SensorStatus {
    const busy =
      this.manualDoorActive ||
      this.checkoutKey !== null ||
      this.checkoutStarting ||
      this.checkoutFinishing ||
      this.singleReadActive ||
      this.flowCancellation !== null ||
      this.isInventoryRunning ||
      this.pendingOperations > 0;
    return {
      detected: this.sensor.state,
      confirmed: this.sensor.confirmed,
      ready: this.serial.isConnected && !busy && this.sensor.ready,
      busy,
    };
  }

  observeSensor(): Observable<SensorStreamEvent> {
    return new Observable((subscriber) => {
      let previousStatus = '';
      const snapshot = () => {
        const status = this.sensorStatus;
        const serialized = JSON.stringify(status);
        if (serialized === previousStatus) return;
        previousStatus = serialized;
        subscriber.next({ type: 'sensor', data: status });
      };
      const onCheckout = (
        data: Extract<SensorStreamEvent, { type: 'checkout' }>['data'],
      ) => subscriber.next({ type: 'checkout', data });
      const onFlow = (progress: RfidFlowProgress) =>
        subscriber.next({ type: 'flow', data: { stage: progress.stage } });
      const onFailure = () => {
        subscriber.next({
          type: 'hardwareError',
          data: {
            message: 'No hay comunicación con el ESP32. Reconectá el stream.',
          },
        });
        subscriber.complete();
      };
      const complete = () => subscriber.complete();
      this.sensor.events.on('status', snapshot);
      this.events.on('availability', snapshot);
      this.events.on('flowProgress', onFlow);
      this.events.on('checkout', onCheckout);
      this.events.on('destroyed', complete);
      this.serial.events.on('connected', snapshot);
      this.serial.events.on('disconnected', onFailure);
      this.serial.events.on('transportError', onFailure);
      // Publicar el estado actual en cada conexión; no se depende de otro cambio físico.
      snapshot();
      void this.ensureConnected()
        .then(() => {
          if (!subscriber.closed) snapshot();
        })
        .catch(() => {
          if (!subscriber.closed) onFailure();
        });
      const heartbeat = setInterval(() => {
        subscriber.next({ type: 'heartbeat', data: {} });
      }, 15_000);
      return () => {
        clearInterval(heartbeat);
        this.sensor.events.off('status', snapshot);
        this.events.off('availability', snapshot);
        this.events.off('flowProgress', onFlow);
        this.events.off('checkout', onCheckout);
        this.events.off('destroyed', complete);
        this.serial.events.off('connected', snapshot);
        this.serial.events.off('disconnected', onFailure);
        this.serial.events.off('transportError', onFailure);
      };
    });
  }

  async runFlow(
    signal?: AbortSignal,
    options: RfidFlowOptions = {},
  ): Promise<RfidFlowResult> {
    if (this.checkoutKey || this.checkoutFinishing)
      throw new ConflictException(
        'Hay una compra esperando la liberación de la puerta.',
      );
    if (
      this.manualDoorActive ||
      this.singleReadActive ||
      this.flowCancellation ||
      this.isInventoryRunning ||
      this.pendingOperations > 0
    ) {
      throw new ConflictException('El lector RFID está ocupado.');
    }
    signal?.throwIfAborted();
    const cartDetectedAt = options.sensorTriggered
      ? this.sensor.consumeDetection()
      : undefined;
    const flow = new AbortController();
    this.flowCancellation = flow;
    if (options.checkoutKey) this.checkoutKey = options.checkoutKey;
    this.events.emit('availability');
    const abort = () => flow.abort(signal?.reason);
    const transportFailed = () =>
      flow.abort(new Error('Se perdió la comunicación con el ESP32.'));
    const epcs = new Set<string>();
    let readingUntil = 0;
    const onTag = (tag: TagReading) => {
      if (!flow.signal.aborted && performance.now() < readingUntil)
        epcs.add(tag.epc);
    };
    const progress = (state: RfidFlowProgress) =>
      this.events.emit('flowProgress', state);
    signal?.addEventListener('abort', abort, { once: true });
    this.serial.events.on('disconnected', transportFailed);
    this.serial.events.on('transportError', transportFailed);
    this.events.on('tag', onTag);
    try {
      signal?.throwIfAborted();
      await this.ensureConnected(undefined, flow.signal);
      await this.stopAllOperations();
      flow.signal.throwIfAborted();
      if (options.sensorTriggered && !this.sensor.confirmed)
        throw new Error(
          'El sensor dejó de detectar el objeto antes del inicio.',
        );
      progress({ stage: 'opening' });
      await this.door.open();
      flow.signal.throwIfAborted();
      if (!options.sensorTriggered) {
        progress({ stage: 'waitingForObject' });
        await this.sensor.waitForObject(flow.signal, options.requireClear);
      }
      flow.signal.throwIfAborted();
      progress({ stage: 'holding' });
      await delay(3000, undefined, { signal: flow.signal });
      flow.signal.throwIfAborted();
      progress({ stage: 'closing' });
      await this.door.close();
      flow.signal.throwIfAborted();
      progress({ stage: 'reading' });
      await this.selectAntenna(4);
      flow.signal.throwIfAborted();
      readingUntil = performance.now() + 6000;
      while (performance.now() < readingUntil) {
        flow.signal.throwIfAborted();
        // Finish the round before reopening, even if the reading window ends.
        await this.inventory();
        flow.signal.throwIfAborted();
        const remaining = readingUntil - performance.now();
        if (remaining > 0)
          await delay(Math.min(150, remaining), undefined, {
            signal: flow.signal,
          });
      }
      readingUntil = 0;
      flow.signal.throwIfAborted();
      if (options.checkoutKey) {
        progress({ stage: 'awaitingPayment' });
        return {
          epcs: [...epcs],
          total: epcs.size,
          door: 'closed',
          cart_detected_at: cartDetectedAt,
        };
      }
      progress({ stage: 'reopening', epcs: [...epcs] });
      await this.door.open();
      flow.signal.throwIfAborted();
      progress({ stage: 'completed' });
      return { epcs: [...epcs], total: epcs.size, door: 'open' };
    } catch (error) {
      progress({ stage: 'failed' });
      if (options.checkoutKey) {
        try {
          await this.door.open();
          this.checkoutKey = null;
          this.events.emit('checkout', {
            stage: 'error',
            message:
              'Falló la lectura RFID. La operación fue cancelada y la puerta fue abierta.',
            order_id: null,
            door: 'open',
          });
        } catch {
          this.events.emit('checkout', {
            stage: 'error',
            message:
              'Falló la lectura y no se pudo confirmar la apertura de la puerta. Contactá al operador.',
            order_id: null,
            door: 'unknown',
          });
          this.checkoutKey = null;
          throw new ServiceUnavailableException(
            'Falló la lectura y no se pudo confirmar la apertura de la puerta. Contactá al operador.',
          );
        }
      }
      throw new ServiceUnavailableException(
        error instanceof Error
          ? error.message
          : 'No se pudo completar el flujo RFID.',
      );
    } finally {
      readingUntil = 0;
      this.events.off('tag', onTag);
      this.serial.events.off('disconnected', transportFailed);
      this.serial.events.off('transportError', transportFailed);
      signal?.removeEventListener('abort', abort);
      try {
        await this.stopAllOperations();
      } finally {
        this.flowCancellation = null;
        this.events.emit('availability');
      }
    }
  }

  async runCheckout(
    user: User,
    keyValue: unknown,
    operation: () => ReturnType<MercadoPagoService['createRfidCheckout']>,
  ) {
    const key = typeof keyValue === 'string' ? keyValue.toLowerCase() : null;
    if (
      this.manualDoorActive ||
      this.checkoutStarting ||
      this.checkoutFinishing ||
      (this.checkoutKey && this.checkoutKey !== key)
    ) {
      throw new ConflictException('Hay otra compra en curso.');
    }
    if (
      this.checkoutUser &&
      (this.checkoutUser.authorization?.businessId !==
        user.authorization?.businessId ||
        this.checkoutUser.authorization?.userId !== user.authorization?.userId)
    ) {
      throw new ForbiddenException('La compra pertenece a otro usuario.');
    }
    this.checkoutStarting = true;
    this.checkoutUser = user;
    this.events.emit('availability');
    try {
      const result = await operation();
      if (
        key &&
        this.checkoutKey === key &&
        this.mercadoPago &&
        !this.checkoutSubscription
      ) {
        this.checkoutOrderId = result.payment_order.id;
        const stream = await this.mercadoPago.observeOrder(
          result.payment_order.id,
          user,
        );
        this.checkoutSubscription = stream.subscribe({
          next: (event) => {
            const data = event.data as {
              status?: string;
              checkout?: { success?: boolean; status?: string; error?: string };
              message?: string;
            };
            if (event.type === 'payment' && data.checkout?.success) {
              void this.finishCheckout(key);
            } else if (
              event.type === 'paymentError' ||
              (event.type === 'payment' &&
                (['failed', 'expired', 'canceled', 'refunded'].includes(
                  data.status ?? '',
                ) ||
                  ['error', 'cancelled', 'refunded'].includes(
                    data.checkout?.status ?? '',
                  )))
            ) {
              void this.finishCheckout(
                key,
                data.checkout?.error ??
                  data.message ??
                  'El pago no se completó. La operación fue cancelada.',
              );
            }
          },
          error: () => {
            void this.finishCheckout(
              key,
              'No se pudo seguir el estado del pago.',
            );
          },
        });
      }
      return { ...result, door: this.door.state ?? 'unknown' };
    } catch (error) {
      if (key && this.checkoutKey === key) {
        const statusCode =
          error instanceof HttpException ? error.getStatus() : 503;
        const response =
          error instanceof HttpException ? error.getResponse() : null;
        const detail =
          typeof response === 'string'
            ? response
            : (response as { message?: unknown } | null)?.message;
        let reason = 'No se pudo completar la compra.';
        if (typeof detail === 'string' && detail.trim()) {
          reason = detail;
        } else if (
          Array.isArray(detail) &&
          detail.length &&
          detail.every((message) => typeof message === 'string')
        ) {
          reason = detail.join('; ');
        }
        await this.finishCheckout(key, reason);
        throw new HttpException(
          {
            statusCode,
            message: `${reason} ${
              this.door.state === 'open'
                ? 'La compra fue cancelada y la puerta fue abierta.'
                : 'La compra falló y no se pudo confirmar la apertura de la puerta. Contactá al operador.'
            }`,
            reason,
            code: 'RFID_CHECKOUT_ERROR',
            door: this.door.state ?? 'unknown',
          },
          statusCode,
        );
      }
      throw error;
    } finally {
      this.checkoutStarting = false;
      if (!this.checkoutKey) this.checkoutUser = null;
      this.events.emit('availability');
    }
  }

  private async finishCheckout(key: string, message?: string): Promise<void> {
    if (this.checkoutKey !== key || this.checkoutFinishing || this.destroyed)
      return;
    this.checkoutFinishing = true;
    this.checkoutSubscription?.unsubscribe();
    this.checkoutSubscription = null;
    const orderId = this.checkoutOrderId;
    if (message)
      this.events.emit('checkout', {
        stage: 'error',
        message,
        order_id: orderId,
        door: this.door.state ?? 'unknown',
      });
    try {
      const [cancel, opening] = await Promise.allSettled([
        message && this.mercadoPago && this.checkoutUser
          ? this.mercadoPago.cancelRfidCheckout(key, this.checkoutUser)
          : Promise.resolve(),
        this.openCheckoutDoor(key),
      ]);
      const opened = opening.status === 'fulfilled' && opening.value;
      const failed = !!message || !opened || cancel.status === 'rejected';
      this.events.emit('checkout', {
        stage: failed ? 'error' : 'completed',
        order_id: orderId,
        door: opened ? 'open' : 'unknown',
        message: !opened
          ? 'No se pudo confirmar la apertura de la puerta. Contactá al operador.'
          : cancel.status === 'rejected'
            ? 'La puerta fue abierta, pero no se pudo confirmar la cancelación del pago. Contactá al operador.'
            : (message ?? 'Compra completada. Puerta abierta.'),
      });
    } finally {
      (this.checkoutSubscription as Subscription | null)?.unsubscribe();
      this.checkoutSubscription = null;
      this.checkoutKey = null;
      this.checkoutOrderId = null;
      this.checkoutUser = null;
      this.checkoutFinishing = false;
      this.events.emit('availability');
    }
  }

  private async openCheckoutDoor(key: string): Promise<boolean> {
    if (this.destroyed) return false;
    if (!this.checkoutKey) return this.door.state === 'open';
    if (
      this.checkoutKey !== key ||
      this.flowCancellation ||
      this.singleReadActive
    )
      return false;
    await this.ensureConnected();
    await this.stopAllOperations();
    if (
      this.checkoutKey !== key ||
      this.flowCancellation ||
      this.singleReadActive ||
      this.destroyed
    )
      return false;
    this.events.emit('flowProgress', { stage: 'reopening', epcs: [] });
    await this.door.open();
    this.events.emit('flowProgress', { stage: 'completed' });
    return true;
  }

  get isInventoryRunning(): boolean {
    return this.inventoryTask !== null;
  }

  async selectAntenna(antenna: number): Promise<void> {
    this.validateAntenna(antenna);
    this.requireIdle();
    return this.exclusive(async () => {
      await this.confirm(CM2000.antenna, Buffer.from([antenna - 1]));
      this.antenna = antenna;
    });
  }

  startInventory(options: InventoryOptions = {}): void {
    this.requireIdle();
    const antenna = options.antenna ?? 1;
    const pauseMs = options.pauseMs ?? 150;
    this.validateAntenna(antenna);
    if (!Number.isInteger(pauseMs) || pauseMs < 0 || pauseMs > 5000) {
      throw new Error('La pausa debe estar entre 0 y 5000 ms.');
    }
    this.stopRequested = false;
    this.inventoryTask = (async () => {
      await this.exclusive(async () => {
        await this.confirm(CM2000.antenna, Buffer.from([antenna - 1]));
        this.antenna = antenna;
      });
      this.events.emit('running', true);
      while (!this.stopRequested) {
        // Se termina la ronda actual aun si se solicita detener el inventario.
        await this.exclusive(() => this.inventoryRound());
        if (this.stopRequested) break;
        this.pause = new AbortController();
        await delay(pauseMs, undefined, { signal: this.pause.signal }).catch(
          () => undefined,
        );
        this.pause = null;
      }
    })()
      .catch((error: Error) => {
        this.unsafe = true;
        this.events.emit('operationError', error.message);
      })
      .finally(() => {
        this.inventoryTask = null;
        this.events.emit('stopped');
        this.events.emit('availability');
      });
    this.events.emit('availability');
  }

  async stopInventory(): Promise<void> {
    this.stopRequested = true;
    this.pause?.abort();
    await this.inventoryTask;
  }

  async stopAllOperations(): Promise<void> {
    this.stopTemperatureMonitoring();
    await this.stopInventory();
    // Una consulta de temperatura ya enviada puede seguir esperando respuesta.
    await this.operations;
  }

  inventory(): Promise<TagReading[]> {
    this.requireIdle();
    return this.exclusive(() => this.inventoryRound());
  }

  getPower(): Promise<AntennaPowers> {
    this.requireIdle();
    return this.exclusive(() => this.readPower());
  }

  setPower(antenna: number, powerDbm: number): Promise<AntennaPowers> {
    this.validateAntenna(antenna);
    if (
      !Number.isInteger(powerDbm) ||
      powerDbm < CM2000.minPower ||
      powerDbm > CM2000.maxPower
    ) {
      throw new Error('La potencia debe estar entre 5 y 30 dBm.');
    }
    this.requireIdle();
    return this.exclusive(async () => {
      const current = await this.readPower();
      const expected: AntennaPowers = [...current];
      expected[antenna - 1] = powerDbm;
      if (current[antenna - 1] !== powerDbm) {
        await this.confirm(CM2000.setPower, Buffer.from(expected), 3000);
        await delay(200);
        const verified = await this.readPower();
        if (verified.some((value, index) => value !== expected[index])) {
          throw new Error(
            'La lectura posterior no confirma las potencias solicitadas.',
          );
        }
      }
      this.events.emit('powerApplied', { antenna, powerDbm });
      return expected;
    });
  }

  getFilter(): Promise<string | null> {
    this.requireIdle();
    return this.exclusive(() => this.readFilter());
  }

  setFilter(epc: string): Promise<void> {
    const normalized = this.validateHex(epc, 24, 'EPC');
    this.requireIdle();
    return this.exclusive(() => this.applyFilter(normalized));
  }

  clearFilter(): Promise<void> {
    this.requireIdle();
    return this.exclusive(() => this.removeFilter());
  }

  getTemperature(antenna = this.antenna): Promise<TemperatureReading> {
    this.validateAntenna(antenna);
    return this.exclusive(async () => {
      try {
        const frames = await this.send(CM2000.temperature);
        if (frames.length !== 1)
          throw new Error(
            'Sin respuesta única a 0x7B; compatibilidad no confirmada.',
          );
        const frame = frames[0];
        if (frame.length === 6) {
          throw new Error(
            `Consulta 0x7B rechazada: 0x${frame[4].toString(16)}; no es una temperatura.`,
          );
        }
        if (frame.length !== 7 || (frame[4] !== 0 && frame[4] !== 1)) {
          throw new Error('Formato o signo de temperatura no reconocido.');
        }
        const reading: TemperatureReading = {
          date: new Date(),
          celsius: frame[4] === 1 ? -frame[5] : frame[5],
          inventoryActive: this.isInventoryRunning,
          antenna,
          powerDbm: this.powers?.[antenna - 1] ?? null,
        };
        this.history.push(reading);
        this.evaluateTemperature(reading.celsius);
        this.events.emit('temperatureValue', {
          ...reading,
          date: new Date(reading.date),
        });
        return { ...reading, date: new Date(reading.date) };
      } catch (error) {
        this.stopTemperatureMonitoring();
        this.events.emit('temperatureError', (error as Error).message);
        throw error;
      } finally {
        if (this.buffer.length >= 4 && this.buffer[3] === CM2000.temperature)
          this.buffer = Buffer.alloc(0);
      }
    });
  }

  startTemperatureMonitoring(
    intervalSeconds = 5,
    antenna = this.antenna,
  ): void {
    this.validateAntenna(antenna);
    if (
      !Number.isFinite(intervalSeconds) ||
      intervalSeconds < 1 ||
      intervalSeconds * 1000 > 2_147_483_647
    ) {
      throw new Error(
        'El intervalo de temperatura debe ser de al menos un segundo.',
      );
    }
    if (this.destroyed) throw new Error('El servicio está detenido.');
    this.stopTemperatureMonitoring();
    const generation = this.temperatureGeneration;
    const measure = async () => {
      if (generation !== this.temperatureGeneration) return;
      if (
        this.pendingOperations === 0 ||
        (this.isInventoryRunning && !this.stopRequested)
      ) {
        try {
          await this.getTemperature(antenna);
        } catch {
          return;
        }
      }
      if (generation === this.temperatureGeneration) {
        this.temperatureTimer = setTimeout(() => {
          void measure();
        }, intervalSeconds * 1000);
      }
    };
    void measure();
  }

  stopTemperatureMonitoring(): void {
    this.temperatureGeneration++;
    if (this.temperatureTimer) clearTimeout(this.temperatureTimer);
    this.temperatureTimer = null;
  }

  setTemperatureThreshold(celsius: number | null): void {
    if (celsius !== null && !Number.isFinite(celsius))
      throw new Error('Umbral de temperatura inválido.');
    this.threshold = celsius;
    this.evaluateTemperature(this.history.at(-1)?.celsius ?? null);
  }

  getTemperatureHistory(): TemperatureReading[] {
    return this.history.map((reading) => ({
      ...reading,
      date: new Date(reading.date),
    }));
  }

  getRecords(): TagRecord[] {
    return [...this.records.values()]
      .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())
      .map((record) => ({
        ...record,
        firstSeen: new Date(record.firstSeen),
        lastSeen: new Date(record.lastSeen),
      }));
  }

  getStatistics() {
    const cutoff = performance.now() - 5000;
    this.instants = this.instants.filter((instant) => instant >= cutoff);
    return {
      unique: this.records.size,
      total: this.total,
      rounds: this.rounds,
      readsPerSecond: this.instants.length / 5,
    };
  }

  clearReadings(): void {
    this.records.clear();
    this.instants = [];
    this.total = 0;
    this.rounds = 0;
  }

  exportReadingsCsv(): string {
    const rows = this.getRecords().map((r) =>
      [
        r.epc,
        r.count,
        r.antenna,
        r.rssiRaw,
        `0x${r.rssiRaw.toString(16).padStart(2, '0').toUpperCase()}`,
        r.firstSeen.toISOString(),
        r.lastSeen.toISOString(),
      ].join(','),
    );
    return (
      '\uFEFFEPC,Count,Antena,RSSI_bruto,RSSI_hex,Primera_lectura,Ultima_lectura\r\n' +
      rows.join('\r\n')
    );
  }

  exportTemperatureCsv(): string {
    const rows = this.history.map((r) =>
      [
        r.date.toISOString(),
        r.celsius,
        r.inventoryActive ? 'activo' : 'detenido',
        r.antenna,
        r.powerDbm ?? '',
      ].join(','),
    );
    return (
      '\uFEFFFecha_hora,Temperatura_interna_C,Inventario,Antena,Potencia_dBm_ultima_consultada\r\n' +
      rows.join('\r\n')
    );
  }

  async writeEpc(options: EpcWriteOptions): Promise<TagReading> {
    let current = this.validateHex(options.currentEpc, 24, 'EPC actual');
    const next = this.validateHex(options.newEpc, 24, 'Nuevo EPC');
    const password = Buffer.from(
      this.validateHex(options.password ?? '00000000', 8, 'Access Password'),
      'hex',
    );
    this.validateAntenna(options.antenna);
    // Detener espera el resumen de la última ronda; nunca interrumpirla para escribir.
    try {
      await this.stopInventory();
      return await this.exclusive(async () => {
        const changes: number[] = [];
        for (let i = 0; i < 6; i++)
          if (current.slice(i * 4, i * 4 + 4) !== next.slice(i * 4, i * 4 + 4))
            changes.push(i);
        let lastVerified: string | null = null;
        let attempts = 0;
        let word: number | null = null;
        let result: TagReading | undefined;
        let failure: Error | null = null;
        try {
          await this.confirm(
            CM2000.antenna,
            Buffer.from([options.antenna - 1]),
          );
          this.antenna = options.antenna;
          await this.removeFilter();
          await this.verifyUnique(current);
          lastVerified = current;
          this.events.emit('writeProgress', {
            completed: 0,
            total: changes.length,
            epc: current,
          });
          for (const [index, position] of changes.entries()) {
            word = position + 2;
            await this.verifyUnique(current);
            await this.applyFilter(current);
            const replacement = next.slice(position * 4, position * 4 + 4);
            const expected =
              current.slice(0, position * 4) +
              replacement +
              current.slice(position * 4 + 4);
            attempts++;
            let statuses: Array<number | null> = [];
            try {
              // Exactamente UN intento: contraseña + banco EPC + Word + cantidad + dato.
              const frames = await this.send(
                CM2000.write,
                Buffer.concat([
                  password,
                  Buffer.from([1, word, 1]),
                  Buffer.from(replacement, 'hex'),
                ]),
              );
              statuses = frames.map((frame) => this.writeStatus(frame));
            } catch {
              // Aun sin ACK, verificar el estado real sin repetir la escritura.
              this.events.emit(
                'diagnostic',
                'Respuesta 0x82 fallida/ambigua; verificando por inventario, sin reintentos.',
              );
            }
            await this.removeFilter();
            const found = await this.inventoryRound();
            if (found.length === 1) lastVerified = found[0].epc;
            const rejected = statuses.find(
              (status) => status !== null && status !== 0x10,
            );
            if (rejected !== undefined) {
              const descriptions = {
                0x33: 'error de escritura',
                0x40: 'error de acceso/contraseña',
                0x36: 'etiqueta no encontrada',
                0x37: 'acceso fallido',
              };
              throw new Error(
                `Escritura rechazada: 0x${rejected!.toString(16)} (${descriptions[rejected!] ?? 'estado desconocido'}).`,
              );
            }
            if (found.length !== 1 || found[0].epc !== expected)
              throw new Error(
                `Inventario posterior no confirma EPC intermedio ${expected}.`,
              );
            if (statuses.length !== 1 || statuses[0] !== 0x10) {
              this.events.emit(
                'diagnostic',
                'Respuesta 0x82 ambigua/timeout; modificación confirmada por inventario, sin reintentos.',
              );
            }
            current = expected;
            this.events.emit('writeProgress', {
              completed: index + 1,
              total: changes.length,
              word,
              epc: current,
            });
          }
          result = await this.verifyUnique(next);
          lastVerified = next;
        } catch (error) {
          failure = new Error(
            `${word === null ? 'Preparación' : `Word ${word}`}: ${(error as Error).message} Último EPC verificado: ${lastVerified ?? 'ninguno'}.${attempts ? ' La etiqueta podría estar parcialmente modificada. No se reintentó la escritura.' : ''}`,
          );
        } finally {
          try {
            await this.removeFilter();
          } catch {
            failure = new Error(
              `${failure?.message ?? ''} Limpieza final del filtro no confirmada. Último EPC verificado: ${lastVerified ?? 'ninguno'}.`,
            );
          }
        }
        if (failure) {
          this.events.emit('writeError', failure.message);
          throw failure;
        }
        this.events.emit(changes.length ? 'writeSuccess' : 'writeUnchanged', {
          originalEpc: options.currentEpc.toUpperCase(),
          reading: result,
        });
        return result!;
      });
    } finally {
      password.fill(0);
    }
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingOperations++;
    this.events.emit('availability');
    const generation = this.connectionGeneration;
    const pending = this.operations.then(async () => {
      if (
        this.destroyed ||
        generation !== this.connectionGeneration ||
        !this.serial.isConnected ||
        this.unsafe
      ) {
        throw new Error(
          'Conexión RFID no disponible o ronda insegura; reconectá el puerto.',
        );
      }
      return operation();
    });
    this.operations = pending
      .catch(() => undefined)
      .finally(() => {
        this.pendingOperations--;
        this.events.emit('availability');
      });
    return pending;
  }

  private requireIdle(): void {
    if (this.isInventoryRunning)
      throw new Error('Detené el inventario antes de esta operación.');
  }

  private validateAntenna(antenna: number): void {
    if (!Number.isInteger(antenna) || antenna < 1 || antenna > 4)
      throw new Error('La antena debe estar entre 1 y 4.');
  }

  private validateHex(value: string, length: number, name: string): string {
    if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(value))
      throw new Error(
        `${name}: se requieren ${length} caracteres hexadecimales.`,
      );
    return value.toUpperCase();
  }

  private async readPower(): Promise<AntennaPowers> {
    const frames = await this.send(CM2000.readPower);
    const frame = frames[0];
    let values: AntennaPowers;
    if (frames.length === 1 && frame.length === 6 && frame[4] <= 33) {
      values = [frame[4], frame[4], frame[4], frame[4]];
    } else if (
      frames.length === 1 &&
      frame.length === 9 &&
      [...frame.subarray(4, 8)].every((value) => value <= 33)
    ) {
      values = [frame[4], frame[5], frame[6], frame[7]];
    } else throw new Error('Respuesta de potencia 0x77 inesperada.');
    this.powers = [...values];
    this.events.emit('powerValues', [...values]);
    return values;
  }

  private async confirm(
    command: number,
    data: Buffer,
    timeoutMs: number = ESP32.timeoutMs,
  ): Promise<void> {
    const frames = await this.send(command, data, timeoutMs);
    if (
      frames.length !== 1 ||
      frames[0].length !== 6 ||
      frames[0][4] !== 0x10
    ) {
      throw new Error(`No se confirmó el comando 0x${command.toString(16)}.`);
    }
  }

  private async readFilter(): Promise<string | null> {
    const frames = await this.send(CM2000.readFilter);
    if (frames.length !== 1)
      throw new Error('No se pudo consultar el filtro EPC.');
    const frame = frames[0];
    if (
      [6, 7].includes(frame.length) &&
      frame[4] === 1 &&
      (frame.length === 6 || frame[5] === 0)
    )
      return null;
    if (frame.length >= 7 && frame[4] === 0 && frame.length === frame[5] + 7)
      return frame.subarray(6, -1).toString('hex').toUpperCase();
    throw new Error('Respuesta de filtro EPC inválida.');
  }

  private async removeFilter(): Promise<void> {
    await this.confirm(CM2000.filter, Buffer.from([1, 0]));
    if ((await this.readFilter()) !== null)
      throw new Error('El filtro EPC sigue activo.');
  }

  private async applyFilter(epc: string): Promise<void> {
    await this.confirm(
      CM2000.filter,
      Buffer.concat([Buffer.from([0, 12]), Buffer.from(epc, 'hex')]),
    );
    if ((await this.readFilter()) !== epc)
      throw new Error('El filtro consultado no coincide con el EPC esperado.');
  }

  private async inventoryRound(): Promise<TagReading[]> {
    const frames = await this.send(
      CM2000.inventory,
      Buffer.from([1]),
      CM2000.roundTimeoutMs,
    );
    const readings = new Map<string, TagReading>();
    for (const frame of frames) {
      if (frame[1] === 4) {
        this.unsafe = true;
        throw new Error(
          `Error de inventario 0x89: 0x${frame[4].toString(16)}.`,
        );
      }
      if ([8, 10].includes(frame[1])) continue;
      const tag = this.extractReading(frame);
      if (!tag) throw new Error('Inventario con respuesta no reconocida.');
      readings.set(tag.epc, tag);
    }
    this.rounds++;
    this.events.emit('round');
    return [...readings.values()];
  }

  private async verifyUnique(expected: string): Promise<TagReading> {
    const tags = await this.inventoryRound();
    if (tags.length !== 1 || tags[0].epc !== expected) {
      throw new Error(
        `Se esperaba únicamente ${expected}; detectados: ${tags.map((tag) => tag.epc).join(', ') || 'ninguno'}.`,
      );
    }
    return tags[0];
  }

  private writeStatus(frame: Buffer): number | null {
    if (frame.length < 6 || frame[3] !== CM2000.write) return null;
    if (frame.length === 6) return frame[4];
    const offset = 7 + frame[6];
    return frame.length >= 11 && offset + 4 === frame.length
      ? frame[offset]
      : null;
  }

  private extractReading(frame: Buffer): TagReading | null {
    if (
      frame.length < 11 ||
      frame[3] !== CM2000.inventory ||
      [4, 8, 10].includes(frame[1])
    )
      return null;
    const length = ((frame.readUInt16BE(5) >> 11) & 0x1f) * 2;
    if (length <= 0 || length > 62 || 7 + length !== frame.length - 2)
      return null;
    return {
      epc: frame
        .subarray(7, 7 + length)
        .toString('hex')
        .toUpperCase(),
      antenna: (frame[4] & 3) + 1,
      rssiRaw: frame[frame.length - 2],
    };
  }

  private recordTag(tag: TagReading): void {
    const now = new Date();
    const previous = this.records.get(tag.epc);
    this.records.set(tag.epc, {
      ...tag,
      count: (previous?.count ?? 0) + 1,
      firstSeen: previous?.firstSeen ?? now,
      lastSeen: now,
    });
    this.total++;
    this.instants.push(performance.now());
    if (this.instants.length > 1000) {
      const cutoff = performance.now() - 5000;
      this.instants = this.instants.filter((instant) => instant >= cutoff);
    }
    this.events.emit('tag', { ...tag });
  }

  private evaluateTemperature(celsius: number | null): void {
    const active =
      this.threshold !== null && celsius !== null && celsius > this.threshold;
    if (active !== this.temperatureAlert) {
      this.temperatureAlert = active;
      this.events.emit('temperatureAlert', {
        active,
        celsius,
        threshold: this.threshold,
      });
    }
  }

  private diagnostic(frame: Buffer, outgoing = false): string {
    // El eco 0x82 también contiene contraseña y checksum derivado de ella.
    if (frame[3] === CM2000.write && (outgoing || frame.length === 14)) {
      return `${frame.subarray(0, 4).toString('hex')} ** ** ** ** ${frame.subarray(8, -1).toString('hex')} **`;
    }
    return frame.toString('hex').toUpperCase();
  }

  private send(
    command: number,
    data: Buffer = Buffer.alloc(0),
    timeoutMs: number = ESP32.timeoutMs,
  ): Promise<Buffer[]> {
    if (data.length + 3 > 255)
      return Promise.reject(new Error('Datos demasiado largos para A0.'));
    if (command !== CM2000.temperature) this.buffer = Buffer.alloc(0);
    const body = Buffer.concat([
      Buffer.from([0xa0, data.length + 3, CM2000.address, command]),
      data,
    ]);
    const checksum = -body.reduce((sum, byte) => sum + byte, 0) & 0xff;
    const tx = Buffer.concat([body, Buffer.from([checksum])]);
    this.events.emit('diagnostic', `TX: ${this.diagnostic(tx, true)}`);
    return new Promise<Buffer[]>((resolve, reject) => {
      const frames: Buffer[] = [];
      const invalidBefore = this.invalidFrames;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let written = false;
      let complete = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.responses.off('frames', onFrames);
        this.responses.off('failure', onFailure);
        // Borrar copias que contienen la contraseña una vez completado el envío.
        if (command === CM2000.write) {
          tx.fill(0);
          body.fill(0);
          data.fill(0);
        }
        if (error) reject(error);
        else resolve(frames);
      };
      const onFailure = () => finish(new Error('Error de transporte RFID.'));
      const onFrames = (batch: Buffer[]) => {
        for (const frame of batch) {
          if (frame[2] !== CM2000.address || frame[3] !== command) continue;
          frames.push(frame);
          if (command !== CM2000.inventory || [4, 8, 10].includes(frame[1]))
            complete = true;
        }
        if (complete && written) {
          finish(
            this.invalidFrames !== invalidBefore
              ? new Error('Checksum inválido; operación no confirmada.')
              : undefined,
          );
        }
      };
      this.responses.on('frames', onFrames);
      this.responses.on('failure', onFailure);
      void this.serial
        .sendRfid(tx, command !== CM2000.temperature)
        .then(() => {
          if (settled) return;
          written = true;
          if (complete) {
            finish(
              this.invalidFrames !== invalidBefore
                ? new Error('Checksum inválido; operación no confirmada.')
                : undefined,
            );
            return;
          }
          timer = setTimeout(() => {
            // Sin IDs de transacción, una respuesta tardía no debe confirmar
            // otra configuración. Escritura se verifica por inventario;
            // temperatura no debe bloquear las lecturas EPC.
            if (command !== CM2000.write && command !== CM2000.temperature)
              this.unsafe = true;
            finish(
              new Error(
                command === CM2000.inventory
                  ? 'Inventario incompleto: no llegó el fin de ronda 0x89; reconectá el puerto.'
                  : `Sin respuesta a 0x${command.toString(16)}; operación no confirmada.`,
              ),
            );
          }, timeoutMs);
        })
        .catch(onFailure);
    });
  }

  private decode(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    const frames: Buffer[] = [];
    while (this.buffer.length) {
      const start = this.buffer.indexOf(0xa0);
      if (start < 0) {
        this.buffer = Buffer.alloc(0);
        break;
      }
      this.buffer = this.buffer.subarray(start);
      if (this.buffer.length < 2) break;
      const length = this.buffer[1] + 2;
      if (length < 5) {
        this.invalidFrames++;
        this.buffer = this.buffer.subarray(1);
        continue;
      }
      if (this.buffer.length < length) break;
      const frame = Buffer.from(this.buffer.subarray(0, length));
      if ((frame.reduce((sum, byte) => sum + byte, 0) & 0xff) !== 0) {
        this.invalidFrames++;
        this.buffer = this.buffer.subarray(1);
        continue;
      }
      this.buffer = this.buffer.subarray(length);
      this.events.emit('diagnostic', `RX: ${this.diagnostic(frame)}`);
      if (frame[2] !== CM2000.address) continue;
      const tag = this.extractReading(frame);
      if (tag) this.recordTag(tag);
      frames.push(frame);
    }
    if (frames.length) this.responses.emit('frames', frames);
  }
}
