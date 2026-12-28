import { hasAllSites } from 'src/common/utils/site-scope.utils';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ContractPeriod, ContractType, Prisma, Role } from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationService } from 'src/notification/notification.service';
import { GraphMailService } from 'src/common/mail/graph-mail.service';
import { CertificateStorageService, uploadName } from 'src/inability/service/certificate-storage.service';
import type { UploadedCertificate } from 'src/inability/service/certificate-extraction.service';
import {
  formatColombianDate,
  formatColombianISODate,
  getColombianToday,
  getDaysBetween,
  toColombianDateOnly,
} from 'src/common/utils/dateColombia';
import { PERIOD_COUNT, RENEWABLE_TYPE } from './contract-rules';
import { WorkerContractService } from './worker-contract.service';

type ServiceError = { status: number; message: string };
export type Viewer = { userId: number; role: string; siteId?: number };

export const CONTRACT_STATUSES = ['ACTIVE', 'UPCOMING', 'ENDED', 'ALL'] as const;
export const NOTICE_FILTERS = ['DUE', 'MISSING', 'DELIVERED', 'UPCOMING'] as const;
export type ContractStatusFilter = (typeof CONTRACT_STATUSES)[number];
export type NoticeFilter = (typeof NOTICE_FILTERS)[number];

/**
 * Estado de la carta de terminación de un periodo:
 * UPCOMING  todavía no llega la fecha del aviso
 * DUE       ya hay que entregarla (desde 1 mes antes del fin del periodo) y no se ha registrado
 * MISSING   el periodo terminó sin carta registrada
 * DELIVERED carta firmada registrada
 * CANCELLED el contrato terminó antes de este periodo
 */
export type NoticeStatus = 'UPCOMING' | 'DUE' | 'MISSING' | 'DELIVERED' | 'CANCELLED';

export interface ContractFilters {
  search?: string;
  id_site?: number;
  id_company?: number;
  contractType?: ContractType;
  status?: ContractStatusFilter;
  /** Próximos a vencer: el periodo en curso (o el contrato) vence en los próximos N días */
  expiringDays?: number;
  notice?: NoticeFilter;
  page?: number;
  limit?: number;
}

const ENTITY = 'CONTRACT';
const ALERT_ROLES: Role[] = [Role.GH, Role.NOMINA, Role.SUPERADMIN];
const ALLOWED_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];

const include = {
  worker: { select: { id: true, name: true, dni: true, status: true, id_site: true, Site: { select: { id: true, name: true } } } },
  company: { select: { id: true, name: true } },
  periods: { orderBy: { number: 'asc' }, include: { noticeUser: { select: { id: true, name: true } } } },
} satisfies Prisma.WorkerContractInclude;
type ContractWithPeriods = Prisma.WorkerContractGetPayload<{ include: typeof include }>;

const iso = (date: Date | null) => (date ? formatColombianISODate(date) : null);

@Injectable()
export class ContractTrackingService {
  private readonly logger = new Logger(ContractTrackingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly mail: GraphMailService,
    private readonly storage: CertificateStorageService,
    private readonly contracts: WorkerContractService,
  ) {}

  /**
   * Contratos prorrogables sin periodos (p. ej. cargados directo en la base de datos): se les generan.
   * Corre antes de cada aviso diario y se puede ejecutar a mano después de una carga masiva.
   */
  async ensurePeriods() {
    const missing = await this.prisma.workerContract.findMany({
      where: { contractType: RENEWABLE_TYPE, isLegacy: false, startDate: { not: null }, periods: { none: {} } },
      select: { id: true },
    });
    for (const { id } of missing) {
      await this.prisma.$transaction((tx) => this.contracts.syncPeriods(tx, id));
    }
    if (missing.length) this.logger.log(`Periods generated for ${missing.length} contracts`);
    return { contracts: missing.length };
  }

  private siteScope(viewer: Viewer, id_site?: number) {
    if (hasAllSites(viewer.role)) return id_site;
    return viewer.siteId;
  }

  noticeStatus(period: ContractPeriod, today = getColombianToday()): NoticeStatus {
    if (period.documentPath) return 'DELIVERED';
    if (period.cancelledAt) return 'CANCELLED';
    if (period.endDate < today) return 'MISSING';
    return period.noticeDate <= today ? 'DUE' : 'UPCOMING';
  }

  private periodRow(period: ContractWithPeriods['periods'][number], today: Date) {
    return {
      id: period.id,
      number: period.number,
      total: PERIOD_COUNT,
      startDate: iso(period.startDate),
      endDate: iso(period.endDate),
      noticeDate: iso(period.noticeDate),
      noticeStatus: this.noticeStatus(period, today),
      daysLeft: getDaysBetween(today, period.endDate),
      alertedAt: period.alertedAt,
      deliveredDate: iso(period.deliveredDate),
      documentName: period.documentName,
      hasDocument: !!period.documentPath,
      noticeUser: period.noticeUser,
      noticeRegisteredAt: period.noticeRegisteredAt,
      archiveNotifiedAt: period.archiveNotifiedAt,
      cancelledAt: period.cancelledAt,
    };
  }

  /**
   * Fila de la lista. `nextExpiry` es lo próximo que vence: en el contrato prorrogable el periodo en
   * curso ("Periodo 2 de 4"); en las demás modalidades, la terminación del contrato.
   */
  toRow(contract: ContractWithPeriods, today = getColombianToday()) {
    const start = contract.startDate;
    const end = contract.endDate;
    const status = start && start > today ? 'UPCOMING' : end && end < today ? 'ENDED' : 'ACTIVE';
    const periods = contract.periods.filter((p) => !p.cancelledAt || p.documentPath).map((p) => this.periodRow(p, today));
    const current =
      periods.find((p) => p.startDate! <= iso(today)! && iso(today)! <= p.endDate!) ??
      (status === 'UPCOMING' ? periods[0] : undefined) ??
      null;
    const nextExpiry =
      status === 'ENDED'
        ? null
        : current
          ? { date: current.endDate, label: `Periodo ${current.number} de ${PERIOD_COUNT}`, daysLeft: current.daysLeft }
          : end
            ? { date: iso(end), label: 'Contrato', daysLeft: getDaysBetween(today, end) }
            : null;
    return {
      id: contract.id,
      worker: { id: contract.worker.id, name: contract.worker.name, dni: contract.worker.dni, status: contract.worker.status },
      site: contract.worker.Site,
      company: contract.company,
      contractType: contract.contractType,
      workerType: contract.workerType,
      startDate: iso(start),
      endDate: iso(end),
      isRelocated: contract.isRelocated,
      status,
      daysLeft: end ? getDaysBetween(today, end) : null,
      currentPeriod: current,
      nextExpiry,
      /** Periodos con la carta por entregar hoy (o vencidos sin carta) */
      pendingNotices: periods.filter((p) => p.noticeStatus === 'DUE' || p.noticeStatus === 'MISSING').length,
      periods,
    };
  }

  private where(filters: ContractFilters, viewer: Viewer): Prisma.WorkerContractWhereInput {
    const today = getColombianToday();
    const site = this.siteScope(viewer, filters.id_site);
    const search = filters.search?.trim();
    const status = filters.status ?? 'ACTIVE';
    return {
      isLegacy: false,
      startDate: { not: null },
      ...(filters.id_company ? { id_company: filters.id_company } : {}),
      ...(filters.contractType ? { contractType: filters.contractType } : {}),
      worker: {
        ...(site ? { id_site: site } : {}),
        ...(search ? { OR: [{ name: { contains: search, mode: 'insensitive' } }, { dni: { contains: search } }] } : {}),
      },
      ...(status === 'ACTIVE' ? { startDate: { lte: today }, OR: [{ endDate: null }, { endDate: { gte: today } }] } : {}),
      ...(status === 'UPCOMING' ? { startDate: { gt: today } } : {}),
      ...(status === 'ENDED' ? { endDate: { lt: today } } : {}),
    };
  }

  /** Filtros que dependen de los periodos (se aplican después de leer) */
  private matches(row: ReturnType<ContractTrackingService['toRow']>, filters: ContractFilters) {
    if (filters.expiringDays !== undefined) {
      if (!row.nextExpiry || row.nextExpiry.daysLeft > filters.expiringDays) return false;
    }
    if (filters.notice) {
      const relevant = row.periods.filter((p) => p.noticeStatus === filters.notice);
      if (!relevant.length) return false;
    }
    return true;
  }

  private async rows(filters: ContractFilters, viewer: Viewer) {
    const today = getColombianToday();
    const contracts = await this.prisma.workerContract.findMany({
      where: this.where(filters, viewer),
      include,
      orderBy: [{ endDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
    });
    return contracts
      .map((c) => this.toRow(c, today))
      .filter((r) => this.matches(r, filters))
      .sort((a, b) => (a.nextExpiry?.daysLeft ?? Infinity) - (b.nextExpiry?.daysLeft ?? Infinity) || a.id - b.id);
  }

  async list(filters: ContractFilters, viewer: Viewer) {
    const all = await this.rows(filters, viewer);
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
    const page = Math.max(filters.page ?? 1, 1);
    return {
      items: all.slice((page - 1) * limit, page * limit),
      total: all.length,
      page,
      limit,
      summary: {
        expiring30: all.filter((r) => r.nextExpiry && r.nextExpiry.daysLeft <= 30).length,
        noticesDue: all.filter((r) => r.periods.some((p) => p.noticeStatus === 'DUE')).length,
        noticesMissing: all.filter((r) => r.periods.some((p) => p.noticeStatus === 'MISSING')).length,
      },
    };
  }

  async findOne(id: number, viewer: Viewer) {
    const contract = await this.prisma.workerContract.findUnique({ where: { id }, include });
    if (!contract || contract.isLegacy) return { status: 404, message: `Contract ${id} not found` } as ServiceError;
    const site = this.siteScope(viewer);
    if (site && contract.worker.id_site !== site) return { status: 404, message: `Contract ${id} not found` } as ServiceError;
    return this.toRow(contract);
  }

  /** Excel con la misma lista (todas las filas, sin paginar) y una hoja con cada periodo */
  async export(filters: ContractFilters, viewer: Viewer): Promise<Buffer> {
    const rows = await this.rows(filters, viewer);
    const labels: Record<string, string> = {
      OBRA_LABOR: 'Obra labor',
      FIXED_13_WEEKS: 'Término fijo - 13 semanas',
      FIXED_3_MONTHS_RENEWABLE: 'Término fijo - 3 meses prorrogable (1 año)',
      FIXED_1_YEAR: 'Término fijo - 1 año',
      INDEFINITE: 'Término indefinido',
      APPRENTICESHIP: 'Aprendizaje',
    };
    const statusLabels: Record<string, string> = { ACTIVE: 'Vigente', UPCOMING: 'Por iniciar', ENDED: 'Terminado' };
    const noticeLabels: Record<NoticeStatus, string> = {
      UPCOMING: 'Por avisar',
      DUE: 'Carta por entregar',
      MISSING: 'Sin carta (periodo terminado)',
      DELIVERED: 'Carta entregada',
      CANCELLED: 'Cancelado',
    };
    const date = (value: string | null) => (value ? new Date(`${value}T12:00:00Z`) : null);

    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Contratos');
    sheet.columns = [
      { header: 'Id', key: 'id', width: 8 },
      { header: 'Documento', key: 'dni', width: 14 },
      { header: 'Nombre', key: 'name', width: 32 },
      { header: 'Sede', key: 'site', width: 16 },
      { header: 'Empresa', key: 'company', width: 26 },
      { header: 'Tipo trabajador', key: 'workerType', width: 15 },
      { header: 'Modalidad', key: 'type', width: 34 },
      { header: 'Inicio', key: 'start', width: 12 },
      { header: 'Terminación', key: 'end', width: 12 },
      { header: 'Estado', key: 'status', width: 12 },
      { header: 'Próximo vencimiento', key: 'expiryLabel', width: 18 },
      { header: 'Vence', key: 'expiryDate', width: 12 },
      { header: 'Días', key: 'expiryDays', width: 8 },
      { header: 'Aviso desde', key: 'noticeDate', width: 12 },
      { header: 'Carta del periodo', key: 'notice', width: 26 },
      { header: 'Cartas pendientes', key: 'pending', width: 10 },
    ];
    for (const r of rows) {
      sheet.addRow({
        id: r.id,
        dni: r.worker.dni,
        name: r.worker.name,
        site: r.site?.name ?? '',
        company: r.company?.name ?? '',
        workerType: r.workerType === 'ADMINISTRATIVE' ? 'Administrativo' : r.workerType === 'OPERATIVE' ? 'Operativo' : '',
        type: r.contractType ? labels[r.contractType] : '',
        start: date(r.startDate),
        end: r.endDate ? date(r.endDate) : r.isRelocated ? 'Reubicado' : 'Indefinido',
        status: statusLabels[r.status],
        expiryLabel: r.nextExpiry?.label ?? '',
        expiryDate: date(r.nextExpiry?.date ?? null),
        expiryDays: r.nextExpiry?.daysLeft ?? null,
        noticeDate: date(r.currentPeriod?.noticeDate ?? null),
        notice: r.currentPeriod ? noticeLabels[r.currentPeriod.noticeStatus] : '',
        pending: r.pendingNotices || null,
      });
    }

    const periods = book.addWorksheet('Periodos');
    periods.columns = [
      { header: 'Id contrato', key: 'id', width: 11 },
      { header: 'Documento', key: 'dni', width: 14 },
      { header: 'Nombre', key: 'name', width: 32 },
      { header: 'Sede', key: 'site', width: 16 },
      { header: 'Periodo', key: 'number', width: 10 },
      { header: 'Inicio', key: 'start', width: 12 },
      { header: 'Fin', key: 'end', width: 12 },
      { header: 'Aviso desde', key: 'noticeDate', width: 12 },
      { header: 'Carta', key: 'notice', width: 26 },
      { header: 'Firmada el', key: 'delivered', width: 12 },
      { header: 'Registrada por', key: 'user', width: 24 },
    ];
    for (const r of rows) {
      for (const p of r.periods) {
        periods.addRow({
          id: r.id,
          dni: r.worker.dni,
          name: r.worker.name,
          site: r.site?.name ?? '',
          number: `${p.number} de ${p.total}`,
          start: date(p.startDate),
          end: date(p.endDate),
          noticeDate: date(p.noticeDate),
          notice: noticeLabels[p.noticeStatus],
          delivered: date(p.deliveredDate),
          user: p.noticeUser?.name ?? '',
        });
      }
    }
    for (const ws of [sheet, periods]) {
      ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF152A56' } };
      ws.views = [{ state: 'frozen', ySplit: 1 }];
      ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
      ws.columns.forEach((c) => {
        if (['start', 'end', 'expiryDate', 'noticeDate', 'delivered'].includes(String(c.key))) c.numFmt = 'dd/mm/yyyy';
      });
    }
    return Buffer.from(await book.xlsx.writeBuffer());
  }

  private async loadPeriod(id_contract: number, number: number, viewer: Viewer) {
    const contract = await this.prisma.workerContract.findUnique({
      where: { id: id_contract },
      include: {
        worker: { select: { id: true, name: true, dni: true, id_site: true, Site: { select: { name: true } } } },
        company: { select: { name: true } },
        periods: { where: { number } },
      },
    });
    const site = this.siteScope(viewer);
    if (!contract || contract.isLegacy || (site && contract.worker.id_site !== site)) {
      return { status: 404, message: `Contract ${id_contract} not found` } as ServiceError;
    }
    if (contract.contractType !== RENEWABLE_TYPE) {
      return { status: 409, message: 'Only FIXED_3_MONTHS_RENEWABLE contracts have periods with a termination notice' } as ServiceError;
    }
    const period = contract.periods[0];
    if (!period) return { status: 404, message: `Period ${number} of contract ${id_contract} not found` } as ServiceError;
    return { contract, period };
  }

  /**
   * GH registra la carta de terminación firmada por el empleado para un periodo. Se guarda en
   * SharePoint (Contratos / Sede / Documento) y se avisa por correo al área de archivo para que la
   * archive (solo informativo). Si ya había una carta, se reemplaza.
   */
  async registerNotice(id_contract: number, number: number, file: UploadedCertificate, deliveredDate: string, viewer: Viewer) {
    if (!ALLOWED_TYPES.includes(file.mimetype)) {
      return { status: 415, message: 'The signed letter must be a PDF, JPG or PNG file' } as ServiceError;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveredDate) || Number.isNaN(Date.parse(deliveredDate))) {
      return { status: 400, message: 'deliveredDate must be a date YYYY-MM-DD' } as ServiceError;
    }
    const loaded = await this.loadPeriod(id_contract, number, viewer);
    if ('status' in loaded) return loaded;
    const { contract, period } = loaded;
    if (period.cancelledAt) {
      return { status: 409, message: `Period ${number} was cancelled: the contract ended before it` } as ServiceError;
    }
    const delivered = toColombianDateOnly(deliveredDate);
    if (delivered > getColombianToday()) return { status: 400, message: 'deliveredDate cannot be in the future' } as ServiceError;
    if (delivered < period.startDate || delivered > period.endDate) {
      return {
        status: 400,
        message: `deliveredDate must be within period ${number} (${iso(period.startDate)} to ${iso(period.endDate)})`,
      } as ServiceError;
    }

    const documentPath = await this.storage.saveContractNotice(file, {
      site: contract.worker.Site.name,
      dni: contract.worker.dni,
      date: delivered,
      kind: `Carta terminación P${number}`,
    });
    const user = await this.prisma.user.findUnique({ where: { id: viewer.userId }, select: { name: true } });
    try {
      await this.prisma.contractPeriod.update({
        where: { id: period.id },
        data: {
          deliveredDate: delivered,
          documentPath,
          documentName: uploadName(file.originalname),
          id_notice_user: viewer.userId,
          noticeRegisteredAt: new Date(),
          archiveNotifiedAt: null,
        },
      });
    } catch (error) {
      await this.storage.remove(documentPath);
      throw error;
    }
    if (period.documentPath) await this.storage.remove(period.documentPath);

    const archive = process.env.ARCHIVE_EMAIL || 'archivo@cargoban.com';
    const location = documentPath.replace(/^sharepoint:/, '');
    const result = await this.mail.send(
      [archive],
      `Carta de terminación para archivar - ${contract.worker.name}`,
      GraphMailService.layout(
        'Carta de terminación de contrato pendiente por archivar',
        [
          ['Trabajador', contract.worker.name],
          ['Documento', contract.worker.dni],
          ['Sede', contract.worker.Site.name],
          ['Empresa', contract.company?.name ?? '-'],
          ['Contrato', `#${contract.id} (${iso(contract.startDate)} a ${iso(contract.endDate) ?? '-'})`],
          ['Periodo', `${number} de ${PERIOD_COUNT}: ${formatColombianDate(period.startDate)} a ${formatColombianDate(period.endDate)}`],
          ['Firmada el', formatColombianDate(delivered)],
          ['Registrada por', user?.name ?? '-'],
          ['Ubicación', location],
        ],
        period.documentPath ? 'Esta carta reemplaza a la registrada antes para el mismo periodo.' : 'Mensaje informativo: realice el respectivo archivo del documento.',
      ),
    );
    if (result.sent) {
      await this.prisma.contractPeriod.update({ where: { id: period.id }, data: { archiveNotifiedAt: new Date() } });
    }
    return { ...(await this.findOne(id_contract, viewer)), archiveNotified: result.sent };
  }

  async noticeFile(id_contract: number, number: number, viewer: Viewer) {
    const loaded = await this.loadPeriod(id_contract, number, viewer);
    if ('status' in loaded) return loaded;
    const { period } = loaded;
    const buffer = period.documentPath ? await this.storage.read(period.documentPath) : null;
    if (!buffer) return { status: 404, message: `Period ${number} of contract ${id_contract} has no signed letter` } as ServiceError;
    const name = period.documentName ?? `carta-terminacion-${id_contract}-${number}`;
    return { buffer, name, mimetype: this.storage.mimetypeOf(period.documentPath!) };
  }

  /**
   * Cada mañana: periodos cuyo aviso ya llegó (1 mes antes de su fin) y siguen sin carta. Se avisa una
   * vez a Gestión Humana de la sede, en Planner y por correo, para que entregue la carta de terminación.
   */
  @Cron('0 7 * * *', { timeZone: 'America/Bogota' })
  async sendNoticeAlerts() {
    await this.ensurePeriods();
    const today = getColombianToday();
    const periods = await this.prisma.contractPeriod.findMany({
      where: {
        alertedAt: null,
        cancelledAt: null,
        documentPath: null,
        noticeDate: { lte: today },
        endDate: { gte: today },
        contract: { isLegacy: false, contractType: RENEWABLE_TYPE, worker: { status: { not: 'DEACTIVATED' } } },
      },
      include: {
        contract: {
          include: {
            worker: { select: { name: true, dni: true, id_site: true, Site: { select: { name: true } } } },
            company: { select: { name: true } },
          },
        },
      },
      orderBy: { endDate: 'asc' },
    });
    for (const period of periods) {
      const { contract } = period;
      const ends = formatColombianDate(period.endDate);
      const notice = await this.prisma.$transaction(async (tx) => {
        const n = await this.notifications.create(
          {
            type: 'CONTRACT_NOTICE_DUE',
            title: 'Carta de terminación de contrato por entregar',
            message:
              `${contract.worker.name} (C.C. ${contract.worker.dni}): el periodo ${period.number} de ${PERIOD_COUNT} del contrato termina el ${ends}. ` +
              'Entregue la carta de terminación al empleado y registre la carta firmada en Contratos.',
            roles: ALERT_ROLES,
            id_site: contract.worker.id_site,
            entityType: ENTITY,
            entityId: contract.id,
          },
          tx,
        );
        await tx.contractPeriod.update({ where: { id: period.id }, data: { alertedAt: new Date() } });
        return n;
      });
      this.notifications.publish(notice);
      const recipients = await this.notifications.recipients([Role.GH, Role.NOMINA], contract.worker.id_site);
      void this.mail.send(
        recipients.map((r) => r.email),
        `Carta de terminación por entregar - ${contract.worker.name}`,
        GraphMailService.layout(
          'Carta de terminación de contrato por entregar',
          [
            ['Trabajador', contract.worker.name],
            ['Documento', contract.worker.dni],
            ['Sede', contract.worker.Site.name],
            ['Empresa', contract.company?.name ?? '-'],
            ['Periodo', `${period.number} de ${PERIOD_COUNT}: ${formatColombianDate(period.startDate)} a ${ends}`],
          ],
          'Entregue la carta de terminación al empleado y registre la carta firmada en Planner › Gestión Humana › Contratos.',
        ),
      );
    }
    if (periods.length) this.logger.log(`Contract termination notices due: ${periods.length}`);
    return periods.length;
  }
}
