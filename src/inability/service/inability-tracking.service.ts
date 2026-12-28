import { hasAllSites } from 'src/common/utils/site-scope.utils';
import { Injectable } from '@nestjs/common';
import { InabilityRecoveryStatus, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  formatColombianISODate,
  getColombianToday,
  toColombianDateOnly,
} from 'src/common/utils/dateColombia';
import { CreateInabilityFollowUpDto } from '../dto/inability-tracking.dto';
import { deadlines } from '../inability-rules';
import { CertificateStorageService, uploadName } from './certificate-storage.service';
import { CertificateExtractionService, type UploadedCertificate } from './certificate-extraction.service';

type ServiceError = { status: number; message: string };

const isoOrNull = (date?: Date | null) => (date ? formatColombianISODate(date) : null);
const numberOrNull = (value?: Prisma.Decimal | null) => (value === null || value === undefined ? null : Number(value));
/** Con estos estados ya no hay nada por radicar ni recobrar */
const CLOSED: InabilityRecoveryStatus[] = ['PAID', 'NOT_APPLICABLE'];

const FOLLOW_UP_SELECT = {
  id: true,
  type: true,
  eventDate: true,
  recoveryStatus: true,
  filingNumber: true,
  nail: true,
  pqrNumber: true,
  amount: true,
  days: true,
  payer: true,
  description: true,
  createAt: true,
  user: { select: { name: true } },
  voidedAt: true,
  voidReason: true,
  voidedBy: { select: { name: true } },
} satisfies Prisma.InabilityFollowUpSelect;

const INCLUDE = {
  worker: { select: { id: true, name: true, dni: true, payroll_code: true, id_site: true } },
  company: { select: { id: true, name: true } },
  eps: { select: { id: true, name: true } },
  arl: { select: { id: true, name: true } },
  user: { select: { name: true } },
  followUps: { select: FOLLOW_UP_SELECT, orderBy: [{ eventDate: 'desc' }, { id: 'desc' }] },
  _count: { select: { extensions: true } },
} satisfies Prisma.InabilityInclude;

type Row = Prisma.InabilityGetPayload<{ include: typeof INCLUDE; omit: { extractedData: true } }>;

/** Estado inicial del recobro: si la empresa asume todos los días, ya quedó pagada al trabajador */
export function initialRecoveryStatus(row: {
  companyDays: number | null;
  entityDays: number | null;
  pensionFundDays: number | null;
}): InabilityRecoveryStatus {
  return row.companyDays !== null && !row.entityDays && !row.pensionFundDays ? 'PAID' : 'PENDING';
}

/** Diferencia en pesos que se tolera entre lo pagado y lo esperado (redondeos de la entidad) */
export const PAYMENT_TOLERANCE = 1000;

/** Días que debe pagar la EPS/ARL (o el fondo de pensiones); null si la incapacidad no tiene cálculo */
export function owedDays(row: { entityDays: number | null; pensionFundDays: number | null }) {
  return row.entityDays === null ? null : row.entityDays + (row.pensionFundDays ?? 0);
}

/**
 * Pagada cuando lo pagado cubre todos los días que debe la entidad y el valor
 * esperado (el aprobado en su liquidación o, si no se tiene, el de la tabla de
 * pagos), con una tolerancia por redondeos; si no, parcial.
 */
export function paymentStatus(paidDays: number, paidAmount: number, owed: number | null, targetAmount: number | null): InabilityRecoveryStatus {
  const daysCovered = owed !== null && paidDays >= owed;
  const amountCovered = targetAmount === null || paidAmount >= targetAmount - PAYMENT_TOLERANCE;
  return daysCovered && amountCovered ? 'PAID' : 'PARTIALLY_PAID';
}

/**
 * Seguimiento de las incapacidades: listado con el estado del recobro, historial
 * de radicaciones, PQR, pagos y rechazos, y certificado de cada una.
 */
@Injectable()
export class InabilityTrackingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: CertificateStorageService,
    private readonly certificates: CertificateExtractionService,
  ) {}

  private toRow(row: Row, today: Date) {
    const { followUps, documentPath, _count, ...data } = row;
    // Mismas reglas que DELETE /inability/:id: pagada, con prórrogas o con seguimiento (aunque esté anulado) no se elimina
    const deleteBlocker =
      row.recoveryStatus === 'PAID'
        ? 'PAID'
        : _count.extensions
          ? 'HAS_EXTENSIONS'
          : followUps.some((f) => f.type !== 'DATA_CHANGE')
            ? 'HAS_FOLLOW_UPS'
            : null;
    // Los anulados quedan en el historial pero no cuentan para radicado, pagos ni estado
    const events = followUps.filter((f) => f.type !== 'DATA_CHANGE' && !f.voidedAt);
    const payments = events.filter((f) => f.type === 'PAYMENT');
    const paidAmount = payments.reduce((total, f) => total + Number(f.amount ?? 0), 0);
    // Pagos sin pagador registrado (anteriores) se cuentan como de la EPS/ARL
    const paidByPensionFund = payments.filter((f) => f.payer === 'PENSION_FUND').reduce((t, f) => t + Number(f.amount ?? 0), 0);
    const paidDays = payments.reduce((total, f) => total + (f.days ?? 0), 0);
    const approvedAmount = numberOrNull(row.approvedAmount);
    const expectedAmount = numberOrNull(row.entityAmount);
    const targetAmount = approvedAmount ?? expectedAmount;
    const owed = owedDays(row);
    const recoveryDeadline = deadlines(row.dateDisableStart, row.ipsInNetwork).recoveryDeadline;
    const open = !CLOSED.includes(row.recoveryStatus);
    return {
      ...data,
      dateDisableStart: isoOrNull(row.dateDisableStart),
      dateDisableEnd: isoOrNull(row.dateDisableEnd),
      issueDate: isoOrNull(row.issueDate),
      externalChainStart: isoOrNull(row.externalChainStart),
      filingDeadline: isoOrNull(row.filingDeadline),
      recoveryDeadline: isoOrNull(recoveryDeadline),
      approvedAmount,
      companyAmount: numberOrNull(row.companyAmount),
      /** Lo que la empresa realmente pagó al trabajador (si difiere del calculado) */
      companyApprovedAmount: numberOrNull(row.companyApprovedAmount),
      /** Lo que recibió el trabajador por los días de la empresa: el aprobado o, si no hay, el calculado */
      workerPaidAmount: numberOrNull(row.companyApprovedAmount) ?? numberOrNull(row.companyAmount),
      hasCertificate: !!documentPath,
      /** Si se puede eliminar y, si no, por qué (PAID, HAS_EXTENSIONS, HAS_FOLLOW_UPS) */
      canDelete: !deleteBlocker,
      deleteBlocker,
      // El radicado cambia si se rechaza y se vuelve a radicar: vale el último
      currentFilingNumber: events.find((f) => f.filingNumber)?.filingNumber ?? row.entityFilingNumber,
      /** Fecha de la radicación vigente (la del último evento de radicación o la digitada en los datos) */
      currentFilingDate: isoOrNull(events.find((f) => f.type === 'FILING')?.eventDate ?? row.entityFilingDate),
      entityFilingDate: isoOrNull(row.entityFilingDate),
      currentNail: events.find((f) => f.nail)?.nail ?? row.nail,
      lastPqrNumber: events.find((f) => f.pqrNumber)?.pqrNumber ?? null,
      paidAmount,
      /** Lo pagado por la EPS/ARL */
      paidByEntity: paidAmount - paidByPensionFund,
      /** Lo pagado por el fondo de pensiones (días 181-540, origen común) */
      paidByPensionFund,
      paidDays,
      owedDays: owed,
      /** Lo que debe pagar la entidad según la tabla de pagos */
      expectedAmount,
      /** Contra lo que se compara el pago: el valor aprobado o, si no hay, el esperado */
      targetAmount,
      pendingAmount: targetAmount === null ? null : Math.max(targetAmount - paidAmount, 0),
      // Pagó todos los días pero menos de lo esperado: corresponde una PQR o derecho de petición
      underpaid:
        owed !== null && paidDays >= owed && payments.length > 0 && targetAmount !== null && paidAmount < targetAmount - PAYMENT_TOLERANCE,
      lastEventDate: isoOrNull(events[0]?.eventDate),
      filingOverdue: row.recoveryStatus === 'PENDING' && !!row.filingDeadline && row.filingDeadline < today,
      recoveryOverdue: open && recoveryDeadline < today,
      followUps: followUps.map((f) => ({ ...f, eventDate: isoOrNull(f.eventDate), amount: numberOrNull(f.amount) })),
    };
  }

  async list(siteId?: number, subsiteId?: number | null) {
    if (!siteId) return { status: 404, message: 'Site not found or not assigned to user' } as ServiceError;
    const rows = await this.prisma.inability.findMany({
      where: { worker: { id_site: siteId, ...(subsiteId ? { id_subsite: subsiteId } : {}) } },
      include: INCLUDE,
      omit: { extractedData: true },
      orderBy: [{ dateDisableStart: 'desc' }, { id: 'desc' }],
    });
    const today = getColombianToday();
    return rows.map((row) => this.toRow(row, today));
  }

  /** La incapacidad si existe y es de la sede del usuario */
  private async findAccessible(id: number, siteId?: number, role?: string) {
    const row = await this.prisma.inability.findUnique({
      where: { id },
      select: {
        id: true,
        dateDisableStart: true,
        documentPath: true,
        recoveryStatus: true,
        approvedAmount: true,
        entityAmount: true,
        companyDays: true,
        entityDays: true,
        pensionFundDays: true,
        worker: { select: { id_site: true, dni: true, Site: { select: { name: true } } } },
      },
    });
    if (!row || (!hasAllSites(role) && siteId !== undefined && row.worker.id_site !== siteId)) {
      return { status: 404, message: `Inability with id ${id} not found` } as ServiceError;
    }
    return row;
  }

  async findOne(id: number, siteId?: number, role?: string) {
    const access = await this.findAccessible(id, siteId, role);
    if ('message' in access) return access;
    const row = await this.prisma.inability.findUniqueOrThrow({
      where: { id },
      include: INCLUDE,
      omit: { extractedData: true },
    });
    return this.toRow(row, getColombianToday());
  }

  /** Estado que deja el evento, o el error de lo que le falta según su tipo */
  private resolveEvent(dto: CreateInabilityFollowUpDto, current: InabilityRecoveryStatus): InabilityRecoveryStatus | ServiceError {
    switch (dto.type) {
      case 'FILING':
        if (!dto.filingNumber) return { status: 400, message: 'filingNumber is required for a FILING' };
        return 'FILED';
      case 'PQR':
        if (!dto.pqrNumber && !dto.description) return { status: 400, message: 'pqrNumber or description is required for a PQR' };
        return 'IN_RECOVERY';
      case 'PAYMENT':
        // Lo calcula addFollowUp con los días que debe la entidad
        if (!dto.amount) return { status: 400, message: 'amount is required for a PAYMENT' };
        if (!dto.days) return { status: 400, message: 'days is required for a PAYMENT' };
        return 'PARTIALLY_PAID';
      case 'REJECTION':
        if (!dto.description) return { status: 400, message: 'description is required for a REJECTION' };
        return 'REJECTED';
      default:
        if (!dto.description && !dto.nail) return { status: 400, message: 'description or nail is required for a NOTE' };
        // El estado lo dan los hechos (radicación, PQR, pago, rechazo); una nota nunca lo cambia
        return current;
    }
  }

  async addFollowUp(id: number, dto: CreateInabilityFollowUpDto, id_user: number, siteId?: number, role?: string) {
    const row = await this.findAccessible(id, siteId, role);
    if ('message' in row) return row;

    const eventDate = toColombianDateOnly(dto.eventDate);
    if (eventDate > getColombianToday()) return { status: 400, message: 'eventDate cannot be in the future' } as ServiceError;
    if (eventDate < row.dateDisableStart) {
      return { status: 400, message: 'eventDate cannot be before the start of the inability' } as ServiceError;
    }
    // La empresa asume todos los días: se puede radicar, hacer PQR o notas, pero la EPS/ARL no paga nada
    const companyOnly = owedDays(row) === 0;
    if (companyOnly && dto.type === 'PAYMENT') {
      return {
        status: 400,
        message: 'The company assumes all the days: the EPS/ARL owes nothing, so no payment can be registered',
      } as ServiceError;
    }
    let recoveryStatus = this.resolveEvent(dto, row.recoveryStatus);
    if (typeof recoveryStatus !== 'string') return recoveryStatus;
    // Sin recobro el estado no cambia: sigue Pagada (la empresa ya le pagó al trabajador)
    if (companyOnly) recoveryStatus = row.recoveryStatus;
    if (dto.type === 'PAYMENT') {
      const owed = owedDays(row);
      if (owed === null) {
        return {
          status: 400,
          message: 'Complete the inability data before registering payments: the days owed by the entity are unknown',
        } as ServiceError;
      }
      const paidBefore = await this.prisma.inabilityFollowUp.aggregate({
        where: { id_inability: id, type: 'PAYMENT', voidedAt: null },
        _sum: { days: true },
      });
      const paidDaysBefore = paidBefore._sum.days ?? 0;
      if (paidDaysBefore + dto.days! > owed) {
        return {
          status: 400,
          message: `Paid days cannot exceed the days owed by the entity: ${owed} owed, ${paidDaysBefore} already paid`,
        } as ServiceError;
      }
      if (dto.payer === 'PENSION_FUND' && !row.pensionFundDays) {
        return { status: 400, message: 'The inability has no pension fund days: the payment must be from the EPS/ARL' } as ServiceError;
      }
      const paid = await this.prisma.inabilityFollowUp.aggregate({
        where: { id_inability: id, type: 'PAYMENT', voidedAt: null },
        _sum: { days: true, amount: true },
      });
      recoveryStatus = paymentStatus(
        (paid._sum.days ?? 0) + dto.days!,
        Number(paid._sum.amount ?? 0) + dto.amount!,
        owed,
        numberOrNull(row.approvedAmount) ?? numberOrNull(row.entityAmount),
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Inability" WHERE id = ${id} FOR UPDATE`;
      await tx.inabilityFollowUp.create({
        data: {
          id_inability: id,
          type: dto.type,
          eventDate,
          recoveryStatus,
          filingNumber: dto.type === 'FILING' ? dto.filingNumber : null,
          nail: dto.nail ?? null,
          pqrNumber: dto.type === 'PQR' ? (dto.pqrNumber ?? null) : null,
          amount: dto.type === 'PAYMENT' ? dto.amount : null,
          days: dto.type === 'PAYMENT' ? (dto.days ?? null) : null,
          payer: dto.type === 'PAYMENT' ? (dto.payer ?? 'ENTITY') : null,
          description: dto.description ?? null,
          id_user,
        },
      });
      await tx.inability.update({ where: { id }, data: { recoveryStatus } });
    });
    return this.findOne(id, siteId, role);
  }

  /**
   * Corrige un error de digitación: solo se elimina el último evento, el estado
   * vuelve al del evento anterior y queda constancia en el historial.
   */
  /**
   * Anula un registro del historial: no se borra (trazabilidad), queda con quién lo anuló,
   * cuándo y por qué, y deja de contar en el radicado, los pagos y el estado.
   * Solo el último registro vigente; una incapacidad pagada no se modifica.
   */
  async voidFollowUp(id: number, followUpId: number, reason: string, id_user: number, siteId?: number, role?: string) {
    const row = await this.findAccessible(id, siteId, role);
    if ('message' in row) return row;
    // Pagada por la entidad: el historial queda cerrado. Si la empresa asumió todos los días no hubo
    // recobro, así que un registro equivocado (p. ej. un pago a la EPS que no debía nada) sí se anula
    if (row.recoveryStatus === 'PAID' && owedDays(row) !== 0) {
      return { status: 409, message: 'The inability is paid: its follow-up history cannot be changed' } as ServiceError;
    }
    const all = await this.prisma.inabilityFollowUp.findMany({
      where: { id_inability: id, type: { not: 'DATA_CHANGE' } },
      orderBy: [{ eventDate: 'desc' }, { id: 'desc' }],
    });
    const target = all.find((e) => e.id === followUpId);
    if (!target) return { status: 404, message: `Follow-up with id ${followUpId} not found` } as ServiceError;
    if (target.voidedAt) return { status: 409, message: 'The follow-up is already voided' } as ServiceError;
    const active = all.filter((e) => !e.voidedAt);
    if (active[0].id !== followUpId) return { status: 409, message: 'Only the latest follow-up can be voided' } as ServiceError;

    const recoveryStatus = active[1]?.recoveryStatus ?? initialRecoveryStatus(row);
    const detail = [target.type, formatColombianISODate(target.eventDate), target.filingNumber, target.pqrNumber, target.amount?.toString()]
      .filter(Boolean)
      .join(' ');
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Inability" WHERE id = ${id} FOR UPDATE`;
      await tx.inabilityFollowUp.update({
        where: { id: followUpId },
        data: { voidedAt: new Date(), id_voided_by: id_user, voidReason: reason },
      });
      await tx.inability.update({ where: { id }, data: { recoveryStatus } });
      await tx.inabilityFollowUp.create({
        data: {
          id_inability: id,
          type: 'DATA_CHANGE',
          eventDate: getColombianToday(),
          recoveryStatus,
          description: `voided:${detail}`,
          id_user,
        },
      });
    });
    return this.findOne(id, siteId, role);
  }

  /** Carga o reemplaza el certificado (incapacidades antiguas o archivo equivocado), sin IA */
  async replaceCertificate(id: number, file: UploadedCertificate, id_user: number, siteId?: number, role?: string) {
    const row = await this.findAccessible(id, siteId, role);
    if ('message' in row) return row;
    // Pagada: el certificado ya se radicó; solo se puede cargar si no tenía
    if (row.recoveryStatus === 'PAID' && row.documentPath) {
      return { status: 409, message: 'The inability is paid: its certificate cannot be replaced' } as ServiceError;
    }
    if (!this.storage.isAllowedType(file.mimetype)) {
      return { status: 415, message: `Certificate could not be extracted: unsupported file type ${file.mimetype}` } as ServiceError;
    }
    // El soporte debe ser una incapacidad (OCR local, sin IA); si no se puede verificar se acepta
    if ((await this.certificates.isInabilityDocument(file)) === false) {
      return CertificateExtractionService.notACertificate();
    }

    const documentPath = await this.storage.saveFinal(file, row.dateDisableStart.getUTCFullYear(), {
      site: row.worker.Site.name,
      dni: row.worker.dni,
      date: row.dateDisableStart,
      kind: 'Incapacidad',
    });
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.inability.update({
          where: { id },
          data: {
            documentPath,
            documentName: this.storage.inabilityDocumentName(row.worker.dni, row.dateDisableStart, file.mimetype, uploadName(file.originalname)),
            documentCheck: 'CONFIRMED',
          },
        });
        await tx.inabilityFollowUp.create({
          data: {
            id_inability: id,
            type: 'DATA_CHANGE',
            eventDate: getColombianToday(),
            recoveryStatus: row.recoveryStatus,
            description: 'fields:certificate',
            id_user,
          },
        });
      });
    } catch (error) {
      await this.storage.remove(documentPath);
      throw new Error(`Error storing certificate of inability ${id}: ${error}`);
    }
    if (row.documentPath) await this.storage.remove(row.documentPath);
    return this.findOne(id, siteId, role);
  }
}
