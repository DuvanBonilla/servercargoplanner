import { Injectable } from '@nestjs/common';
import { Prisma, TariffRate } from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PassThrough } from 'stream';
import { PrismaService } from 'src/prisma/prisma.service';
import { describeRates, resolveRate } from './tariff-rates';
import { colombianDayOf } from './tariff-version.resolver';
import { removeScheduledVersion } from './tariff-history.recorder';
import {
  addColombianDays,
  formatColombianISODate,
  getColombianEndOfDay,
  getColombianStartOfDay,
  toColombianDateOnly,
} from 'src/common/utils/dateColombia';
import {
  ExportTariffHistoryDto,
  FilterTariffHistoryDto,
} from './dto/filter-tariff-history.dto';

const BATCH = 500;

const COLUMNS = [
  { header: 'ID', key: 'id', width: 8 },
  { header: 'Vigente desde', key: 'valid_from', width: 14 },
  { header: 'Vigente hasta', key: 'valid_to', width: 14 },
  { header: 'Código', key: 'code', width: 12 },
  { header: 'Servicio', key: 'subTaskName', width: 40 },
  { header: 'Cliente', key: 'clientName', width: 28 },
  { header: 'Código centro de costo', key: 'costCenterCode', width: 22 },
  { header: 'Centro de costo', key: 'costCenterName', width: 28 },
  { header: 'Subsede', key: 'subSiteName', width: 18 },
  { header: 'Unidad nómina', key: 'unitOfMeasureName', width: 16 },
  { header: 'Unidad facturación', key: 'facturationUnitName', width: 18 },
  { header: 'Tarifa Nómina', key: 'paysheet_tariff', width: 16 },
  { header: 'Tarifa Facturación', key: 'facturation_tariff', width: 18 },
  { header: 'Fin vigencia nómina', key: 'paysheet_end_date', width: 22 },
  { header: 'Fin vigencia facturación', key: 'facturation_end_date', width: 26 },
  { header: 'Horas pactadas', key: 'agreed_hours', width: 14 },
  { header: 'Unidades de pago', key: 'pay_units', width: 16 },
  { header: 'Recargo festivo', key: 'holiday_surcharge', width: 14 },
  { header: 'Tarifa completa', key: 'full_tariff', width: 19 },
  { header: 'Compensatorio', key: 'compensatory', width: 17 },
  { header: 'Confirmar', key: 'isSpecial', width: 13 },
  { header: 'Pago alternativo', key: 'alternative_paid_service', width: 20 },
  { header: 'Tarifa grupal', key: 'group_tariff', width: 17 },
  { header: 'Liquidar pago', key: 'settle_payment', width: 17 },
  { header: 'Festivo', key: 'holiday', width: 11 },
  { header: 'Auxilio de transporte', key: 'transport_allowance', width: 25 },
  { header: 'OD', key: 'OD', width: 10 },
  { header: 'ON', key: 'ON', width: 10 },
  { header: 'ED', key: 'ED', width: 10 },
  { header: 'EN', key: 'EN', width: 10 },
  { header: 'FOD', key: 'FOD', width: 10 },
  { header: 'FON', key: 'FON', width: 10 },
  { header: 'FED', key: 'FED', width: 10 },
  { header: 'FEN', key: 'FEN', width: 10 },
  { header: 'FAC_OD', key: 'FAC_OD', width: 10 },
  { header: 'FAC_ON', key: 'FAC_ON', width: 10 },
  { header: 'FAC_ED', key: 'FAC_ED', width: 10 },
  { header: 'FAC_EN', key: 'FAC_EN', width: 10 },
  { header: 'FAC_FOD', key: 'FAC_FOD', width: 10 },
  { header: 'FAC_FON', key: 'FAC_FON', width: 10 },
  { header: 'FAC_FED', key: 'FAC_FED', width: 10 },
  { header: 'FAC_FEN', key: 'FAC_FEN', width: 10 },
  { header: 'Estado', key: 'status', width: 13 },
];

const FLAG_FIELDS = ['full_tariff', 'compensatory', 'isSpecial', 'alternative_paid_service', 'group_tariff', 'settle_payment', 'holiday', 'transport_allowance'];
const NUMBER_FIELDS = [
  'paysheet_tariff', 'facturation_tariff', 'agreed_hours', 'pay_units', 'holiday_surcharge',
  'OD', 'ON', 'ED', 'EN', 'FOD', 'FON', 'FED', 'FEN',
  'FAC_OD', 'FAC_ON', 'FAC_ED', 'FAC_EN', 'FAC_FOD', 'FAC_FON', 'FAC_FED', 'FAC_FEN',
];

export interface SiteScope {
  siteId?: number;
  subsiteId?: number | null;
}

@Injectable()
export class TariffHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  /** Siempre limitado a la sede (y subsede) del usuario. */
  private scopeWhere({ siteId, subsiteId }: SiteScope): Prisma.TariffHistoryWhereInput {
    return {
      ...(siteId ? { id_site: siteId } : {}),
      ...(typeof subsiteId === 'number' ? { id_subsite: subsiteId } : {}),
    };
  }

  private buildWhere(
    filters: ExportTariffHistoryDto,
    scope: SiteScope,
  ): Prisma.TariffHistoryWhereInput {
    const where: Prisma.TariffHistoryWhereInput = this.scopeWhere(scope);
    const and: Prisma.TariffHistoryWhereInput[] = [];

    if (filters.id_client) where.id_client = filters.id_client;
    if (filters.id_costCenter) where.id_costCenter = filters.id_costCenter;

    // Versiones que estuvieron vigentes en algún momento del rango (hora Colombia)
    const dayOf = (date: string) => new Date(`${date}T12:00:00.000Z`);
    if (filters.dateTo) {
      where.valid_from = { lt: getColombianEndOfDay(dayOf(filters.dateTo)) };
    }
    if (filters.dateFrom) {
      and.push({
        OR: [
          { valid_to: null },
          { valid_to: { gte: getColombianStartOfDay(dayOf(filters.dateFrom)) } },
        ],
      });
    }

    // Activa: la versión que rige hoy. Programada: empieza más adelante.
    const now = new Date();
    if (filters.status === 'ACTIVE') {
      where.status = 'ACTIVE';
      and.push({ valid_from: { lte: now } });
      and.push({ OR: [{ valid_to: null }, { valid_to: { gt: now } }] });
    } else if (filters.status === 'SCHEDULED') {
      where.status = 'ACTIVE';
      and.push({ valid_from: { gt: now } });
    } else if (filters.status === 'INACTIVE') {
      and.push({ OR: [{ valid_to: { lte: now } }, { status: 'INACTIVE' }] });
    }

    const search = filters.search?.trim();
    if (search) {
      and.push({
        OR: [
          { code: { contains: search, mode: 'insensitive' } },
          { subTaskName: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    if (and.length > 0) where.AND = and;
    return where;
  }

  /** Por defecto, lo último que cambió primero. El id desempata para que el orden sea estable. */
  private buildOrderBy(filters: ExportTariffHistoryDto): Prisma.TariffHistoryOrderByWithRelationInput[] {
    const field = filters.sortBy ?? 'valid_from';
    const direction = filters.sortDir ?? 'desc';
    const column: Prisma.TariffHistoryOrderByWithRelationInput =
      field === 'valid_to'
        ? { valid_to: { sort: direction, nulls: direction === 'desc' ? 'first' : 'last' } }
        : { [field]: direction };

    return [column, { id: 'desc' }];
  }

  async findPaginated(filters: FilterTariffHistoryDto, scope: SiteScope) {
    const page = filters.page ?? 1;
    const limit = filters.limit ?? 10;
    const where = this.buildWhere(filters, scope);

    const [totalItems, items] = await Promise.all([
      this.prisma.tariffHistory.count({ where }),
      this.prisma.tariffHistory.findMany({
        where,
        orderBy: this.buildOrderBy(filters),
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const rates = await this.prisma.tariffRate.findMany({
      where: { id_tariff: { in: [...new Set(items.map((item) => item.id_tariff))] } },
      orderBy: { id: 'asc' },
    });
    const deletable = this.findDeletable(items, rates);

    return {
      items: items.map((item) => ({
        ...item,
        ...this.startDates(item, rates),
        paysheet_end_date: this.cutEnd(item.paysheet_end_date, this.lastDay(item)),
        facturation_end_date: this.cutEnd(item.facturation_end_date, this.lastDay(item)),
        effective_status: this.effectiveStatus(item),
        can_delete: deletable.has(item.id),
      })),
      pagination: {
        totalItems,
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        itemsPerPage: limit,
      },
    };
  }

  /** Versiones programadas que se pueden eliminar: alguno de sus rangos empieza ese día */
  private findDeletable(
    items: { id: number; id_tariff: number; valid_from: Date; valid_to: Date | null; status: string }[],
    rates: TariffRate[],
  ) {
    const scheduled = items.filter((item) => this.effectiveStatus(item) === 'SCHEDULED');
    const result = new Set<number>();
    if (!scheduled.length) return result;

    const today = colombianDayOf(new Date());
    for (const item of scheduled) {
      const day = colombianDayOf(item.valid_from);
      const views = describeRates(
        rates.filter((rate) => rate.id_tariff === item.id_tariff),
        today,
      );
      if (views.some((rate) => rate.canDelete && rate.start_date === day)) result.add(item.id);
    }
    return result;
  }

  /** Inicio del rango de nómina y de facturación que aplica el día en que empieza la versión */
  private startDates(item: { id_tariff: number; valid_from: Date }, rates: TariffRate[]) {
    const day = colombianDayOf(item.valid_from);
    const own = rates.filter((rate) => rate.id_tariff === item.id_tariff);
    const startOf = (type: 'PAYSHEET' | 'BILLING') => {
      const rate = resolveRate(
        own.filter((candidate) => candidate.type === type),
        day,
      );
      return rate ? formatColombianISODate(rate.start_date) : null;
    };
    return { paysheet_start_date: startOf('PAYSHEET'), facturation_start_date: startOf('BILLING') };
  }

  /** Elimina un cambio programado (versión y rangos que empiezan ese día) */
  async removeScheduled(id: number, scope: SiteScope, userId: number | null) {
    const version = await this.prisma.tariffHistory.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      select: { id: true },
    });
    if (!version) return 'NOT_FOUND' as const;

    return this.prisma.$transaction((tx) => removeScheduledVersion(tx, id, userId), {
      timeout: 30000,
    });
  }

  private effectiveStatus(version: {
    valid_from: Date;
    valid_to: Date | null;
    status: string;
  }): 'ACTIVE' | 'INACTIVE' | 'SCHEDULED' {
    const now = new Date();
    if (version.status !== 'ACTIVE') return 'INACTIVE';
    if (version.valid_from > now) return 'SCHEDULED';
    return version.valid_to && version.valid_to <= now ? 'INACTIVE' : 'ACTIVE';
  }

  /** Valores disponibles para los filtros de la pantalla. */
  async findFilterOptions(scope: SiteScope) {
    const where = this.scopeWhere(scope);

    const [clients, costCenters] = await Promise.all([
      this.prisma.tariffHistory.findMany({
        where,
        distinct: ['id_client'],
        select: { id_client: true, clientName: true },
        orderBy: { clientName: 'asc' },
      }),
      this.prisma.tariffHistory.findMany({
        where,
        distinct: ['id_costCenter'],
        select: { id_costCenter: true, costCenterName: true, id_client: true },
        orderBy: { costCenterName: 'asc' },
      }),
    ]);

    return {
      clients: clients
        .filter((c) => c.id_client != null)
        .map((c) => ({ id: c.id_client, name: c.clientName })),
      costCenters: costCenters
        .filter((c) => c.id_costCenter != null)
        .map((c) => ({ id: c.id_costCenter, name: c.costCenterName, id_client: c.id_client })),
    };
  }

  private dayOf(instant: Date) {
    return toColombianDateOnly(getColombianStartOfDay(instant));
  }

  /**
   * Último día en que rigió una versión reemplazada: el día anterior al inicio de la siguiente
   * (si ambas empiezan el mismo día, la reemplazada conserva su propio día). Null si no fue reemplazada.
   */
  private lastDay(version: { valid_from: Date; valid_to: Date | null }): Date | null {
    if (!version.valid_to) return null;
    const lastDay = addColombianDays(this.dayOf(version.valid_to), -1);
    const firstDay = this.dayOf(version.valid_from);
    return lastDay < firstDay ? firstDay : lastDay;
  }

  /** La vigencia de una versión reemplazada no pasa del día en que la reemplazaron */
  private cutEnd(end: Date | null | undefined, lastDay: Date | null) {
    return end && lastDay && lastDay < end ? lastDay : (end ?? null);
  }

  private toRow(version: any) {
    const row: Record<string, any> = {};
    for (const { key } of COLUMNS) row[key] = version[key] ?? '';

    const status = this.effectiveStatus(version);
    row.valid_from = this.dayOf(version.valid_from);
    const lastDay = this.lastDay(version);
    if (lastDay) {
      row.valid_to = lastDay;
    } else {
      row.valid_to = status === 'ACTIVE' ? 'Vigente' : '';
    }
    // Columnas de solo fecha: ya son el día correcto
    for (const field of ['paysheet_end_date', 'facturation_end_date']) {
      row[field] = this.cutEnd(version[field], lastDay) ?? '';
    }
    for (const field of NUMBER_FIELDS) {
      row[field] = version[field] == null ? '' : Number(version[field]);
    }
    for (const field of FLAG_FIELDS) row[field] = version[field] === 'YES' ? 'Sí' : 'No';
    // Activa pero con alguna vigencia terminada: sigue aplicando y se avisa como vencida
    const today = colombianDayOf(new Date());
    const expired =
      status === 'ACTIVE' &&
      [row.paysheet_end_date, row.facturation_end_date].some(
        (end) => end instanceof Date && formatColombianISODate(end) < today,
      );
    row.status = expired
      ? 'Vencida'
      : { ACTIVE: 'Activo', INACTIVE: 'Inactivo', SCHEDULED: 'Programado' }[status];

    // Código del centro de costo como número (si tiene ceros a la izquierda se deja como texto)
    if (/^(0|[1-9]\d*)$/.test(String(version.costCenterCode ?? ''))) {
      row.costCenterCode = Number(version.costCenterCode);
    }
    return row;
  }

  /** Moneda con el signo peso y solo los decimales que la tarifa tiene (hasta 3). */
  private currencyFormat(value: number) {
    const decimals = Math.min(3, (String(Math.round(value * 1000) / 1000).split('.')[1] ?? '').length);
    return `"$"#,##0${decimals ? '.' + '0'.repeat(decimals) : ''}`;
  }

  /** Excel en streaming, leyendo por lotes con cursor (no carga todo en memoria). */
  exportToExcel(filters: ExportTariffHistoryDto, scope: SiteScope) {
    const where = this.buildWhere(filters, scope);
    const orderBy = this.buildOrderBy(filters);
    const fileName = `historico_tarifas_${formatColombianISODate(new Date())}.xlsx`;

    const stream = new PassThrough();
    const abort = new AbortController();
    stream.once('close', () => abort.abort());
    stream.once('error', () => abort.abort());

    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
      stream,
      useStyles: true,
      useSharedStrings: false,
    });
    const sheet = workbook.addWorksheet('Histórico de tarifas', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    sheet.columns = COLUMNS;
    sheet.getColumn('valid_from').numFmt = 'dd/mm/yyyy';
    sheet.getColumn('valid_to').numFmt = 'dd/mm/yyyy';
    sheet.getColumn('paysheet_end_date').numFmt = 'dd/mm/yyyy';
    sheet.getColumn('facturation_end_date').numFmt = 'dd/mm/yyyy';

    const header = sheet.getRow(1);
    header.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F64B3' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });
    header.commit();

    void (async () => {
      try {
        let cursor: number | undefined;

        while (!abort.signal.aborted) {
          const batch = await this.prisma.tariffHistory.findMany({
            where,
            // el mismo orden de la pantalla; el id al final hace estable el cursor
            orderBy,
            take: BATCH,
            ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
          });
          if (abort.signal.aborted || batch.length === 0) break;
          cursor = batch[batch.length - 1].id;

          for (const version of batch) {
            const row = sheet.addRow(this.toRow(version));
            for (const key of ['paysheet_tariff', 'facturation_tariff']) {
              row.getCell(key).numFmt = this.currencyFormat(Number(version[key]));
            }
            row.commit();
          }
          if (batch.length < BATCH) break;
        }

        if (!abort.signal.aborted) await workbook.commit();
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        console.error('[TariffHistoryExport] Write error:', error.message);
        if (!stream.destroyed) stream.destroy(error);
      }
    })();

    return { stream, fileName };
  }
}
