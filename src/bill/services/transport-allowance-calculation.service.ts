import { Injectable } from '@nestjs/common';
import { Prisma, StatusOperation, YES_NO } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { TransportAllowanceService } from 'src/transport-allowance/transport-allowance.service';
import {
  formatColombianISODate,
  toColombianDateOnly,
} from 'src/common/utils/dateColombia';

export interface TransportAllowanceShare {
  /** Día del servicio (YYYY-MM-DD) */
  date: string;
  /** Valor diario del auxilio del año del servicio (TransportAllowance.value / 30) */
  dailyValue: number;
  /** Servicios con auxilio que hizo el trabajador ese día */
  servicesInDay: number;
  /** Parte del auxilio que asume este servicio = dailyValue / servicesInDay */
  amount: number;
}

/**
 * Auxilio de transporte: se paga 1 sola vez al día al trabajador. Si ese día hizo
 * varios servicios con tarifa transport_allowance = YES, el valor del día se reparte
 * en partes iguales entre esos servicios (ej. 3 servicios → valor / 3 cada uno).
 */
@Injectable()
export class TransportAllowanceCalculationService {
  constructor(
    private prisma: PrismaService,
    private transportAllowanceService: TransportAllowanceService,
  ) {}

  /** Valor diario del auxilio de un año (Configuraciones > Auxilio transporte por año); 0 si no está registrado */
  async getDailyValue(year: number): Promise<number> {
    const allowance = await this.transportAllowanceService.findByYear(year);
    if (!allowance || 'status' in allowance) return 0;
    return allowance.dailyValue;
  }

  /**
   * Parte del auxilio de transporte que asume cada Operation_Worker recibido.
   * Los que no tienen auxilio (tarifa NO, sin tarifa u operación cancelada) no aparecen en el mapa.
   */
  async getSharesByOperationWorker(
    operationWorkerIds: number[],
  ): Promise<Map<number, TransportAllowanceShare>> {
    const result = new Map<number, TransportAllowanceShare>();
    const ids = [...new Set(operationWorkerIds.filter((id) => Number.isFinite(id)))];
    if (!ids.length) return result;

    // Si el servicio ya se facturó manda el valor congelado en la Bill
    // (BillTariffSnapshot); si todavía no tiene Bill con snapshot, la tarifa vigente.
    const hasAllowance: Prisma.Operation_WorkerWhereInput = {
      OR: [
        {
          billDetail: {
            some: { bill: { tariffSnapshot: { is: { transport_allowance: YES_NO.YES } } } },
          },
        },
        {
          tariff: { transport_allowance: YES_NO.YES },
          billDetail: { none: { bill: { tariffSnapshot: { isNot: null } } } },
        },
      ],
    };

    const targets = await this.prisma.operation_Worker.findMany({
      where: {
        id: { in: ids },
        ...hasAllowance,
        operation: { status: { not: StatusOperation.CANCELED } },
      },
      select: {
        id: true,
        id_worker: true,
        dateStart: true,
        operation: { select: { dateStart: true } },
      },
    });
    if (!targets.length) return result;

    const dayOf = (ow: { dateStart: Date | null; operation: { dateStart: Date } }) =>
      formatColombianISODate(ow.dateStart ?? ow.operation.dateStart);

    const days = [...new Set(targets.map(dayOf))].sort();
    const workerIds = [...new Set(targets.map((t) => t.id_worker))];
    const minDay = toColombianDateOnly(days[0]);
    const maxDay = toColombianDateOnly(days[days.length - 1]);

    // Todos los servicios con auxilio de esos trabajadores en el rango de días
    const sameDayServices = await this.prisma.operation_Worker.findMany({
      where: {
        id_worker: { in: workerIds },
        operation: { status: { not: StatusOperation.CANCELED } },
        AND: [
          hasAllowance,
          {
            OR: [
              { dateStart: { gte: minDay, lte: maxDay } },
              { dateStart: null, operation: { dateStart: { gte: minDay, lte: maxDay } } },
            ],
          },
        ],
      },
      select: {
        id: true,
        id_worker: true,
        dateStart: true,
        operation: { select: { dateStart: true } },
      },
    });

    const servicesByWorkerDay = new Map<string, Set<number>>();
    for (const ow of [...sameDayServices, ...targets]) {
      const key = `${ow.id_worker}-${dayOf(ow)}`;
      if (!servicesByWorkerDay.has(key)) servicesByWorkerDay.set(key, new Set());
      servicesByWorkerDay.get(key)!.add(ow.id);
    }

    const dailyValueByYear = new Map<number, number>();
    for (const ow of targets) {
      const date = dayOf(ow);
      const year = Number(date.slice(0, 4));
      if (!dailyValueByYear.has(year)) {
        dailyValueByYear.set(year, await this.getDailyValue(year));
      }
      const dailyValue = dailyValueByYear.get(year)!;
      const servicesInDay = servicesByWorkerDay.get(`${ow.id_worker}-${date}`)?.size || 1;
      result.set(ow.id, {
        date,
        dailyValue,
        servicesInDay,
        amount: Number((dailyValue / servicesInDay).toFixed(2)),
      });
    }

    return result;
  }
}
