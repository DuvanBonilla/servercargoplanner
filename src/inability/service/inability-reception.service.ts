import { hasAllSites } from 'src/common/utils/site-scope.utils';
import { Injectable } from '@nestjs/common';
import { Notification, Prisma, ReceptionChannel, ReceptionStatus, Role } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationService } from 'src/notification/notification.service';
import { CertificateExtractionService, type UploadedCertificate } from './certificate-extraction.service';
import { CertificateStorageService, uploadName } from './certificate-storage.service';

type ServiceError = { status: number; message: string; details?: Record<string, unknown> };
export type ReceptionViewer = { userId: number; role: string; siteId?: number | null };

/** Quiénes revisan y registran lo que recibe Recepción */
export const REVIEW_ROLES: Role[] = [Role.NOMINA, Role.ADMIN];
const ENTITY = 'INABILITY_RECEPTION';
const CHANNEL_LABELS: Record<ReceptionChannel, string> = {
  PHYSICAL: 'físico',
  WHATSAPP: 'WhatsApp',
  EMAIL: 'correo',
  OTHER: 'otro medio',
};
const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '');

const userSelect = { select: { id: true, name: true, role: true } } as const;
const include = {
  worker: { select: { id: true, name: true, dni: true, payroll_code: true, code: true } },
  site: { select: { id: true, name: true } },
  receivedBy: userSelect,
  reviewedBy: userSelect,
  inability: { select: { id: true, dateDisableStart: true, dateDisableEnd: true, recoveryStatus: true } },
} satisfies Prisma.InabilityReceptionInclude;

type Row = Prisma.InabilityReceptionGetPayload<{ include: typeof include }>;

/**
 * Recepción recibe el certificado de un trabajador: se lee UNA sola vez (la lectura y la
 * huella del archivo quedan guardadas) y se avisa a Nómina, que lo revisa y registra la
 * incapacidad sin volver a leerlo. Recepción ve si Nómina ya lo vio.
 */
@Injectable()
export class InabilityReceptionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly extraction: CertificateExtractionService,
    private readonly storage: CertificateStorageService,
    private readonly notifications: NotificationService,
  ) {}

  private siteWhere(viewer: ReceptionViewer) {
    return hasAllSites(viewer.role) ? {} : { id_site: viewer.siteId ?? -1 };
  }

  /** Quién vio el aviso (Nómina, Administrador) y cuándo */
  private async seenBy(notificationIds: number[]) {
    if (!notificationIds.length) return new Map<number, { id: number; name: string; role: string; readAt: Date }[]>();
    const reads = await this.prisma.notificationRead.findMany({
      where: { id_notification: { in: notificationIds } },
      orderBy: { readAt: 'asc' },
      select: { id_notification: true, readAt: true, user: { select: { id: true, name: true, role: true } } },
    });
    const map = new Map<number, { id: number; name: string; role: string; readAt: Date }[]>();
    // El aviso solo llega a Nómina y Administración: quien lo leyó es de ellos
    for (const r of reads) {
      map.set(r.id_notification, [...(map.get(r.id_notification) ?? []), { ...r.user, readAt: r.readAt }]);
    }
    return map;
  }

  private toRow(row: Row, seen: Map<number, { id: number; name: string; role: string; readAt: Date }[]>) {
    const { extractedData, documentPath, fileHash, ...data } = row;
    const extraction = extractedData as any;
    return {
      ...data,
      /** Resumen de la lectura (el detalle lo ve Nómina al abrirla) */
      reading: extraction
        ? {
            format: extraction.format ?? null,
            engine: extraction.engine ?? null,
            startDate: extraction.fields?.startDate?.value ?? null,
            endDate: extraction.fields?.endDate?.value ?? null,
            days: extraction.fields?.days?.value ?? null,
            entity: extraction.entity?.name ?? null,
            warnings: extraction.warnings ?? [],
          }
        : null,
      /** Quién de Nómina/Administración ya la vio y cuándo */
      seenBy: row.id_notification ? (seen.get(row.id_notification) ?? []) : [],
    };
  }

  async receive(
    file: UploadedCertificate,
    dto: { id_worker: number; channel: ReceptionChannel; originalReceived?: boolean; observation?: string },
    viewer: ReceptionViewer,
  ) {
    const worker = await this.prisma.worker.findUnique({
      where: { id: dto.id_worker },
      select: { id: true, name: true, dni: true, status: true, id_site: true, Site: { select: { name: true } } },
    });
    if (!worker) return { status: 404, message: `Worker with id ${dto.id_worker} not found` } as ServiceError;
    // Incapacitado o retirado: se recibe de nuevo cuando termine la incapacidad (vuelve a estar activo)
    if (worker.status === 'DISABLE' || worker.status === 'DEACTIVATED') {
      return {
        status: 409,
        message: `Worker status is ${worker.status}: inabilities can only be received for active workers`,
      } as ServiceError;
    }
    if (!hasAllSites(viewer.role) && worker.id_site !== viewer.siteId) {
      return { status: 403, message: 'Not authorized to receive inabilities of workers from another site' } as ServiceError;
    }
    if (!this.storage.isAllowedType(file.mimetype)) {
      return { status: 415, message: `Certificate could not be extracted: unsupported file type ${file.mimetype}` } as ServiceError;
    }

    // El mismo archivo no se recibe dos veces ni se vuelve a leer con IA
    const fileHash = createHash('sha256').update(file.buffer).digest('hex');
    const previous = await this.prisma.inabilityReception.findMany({
      where: { fileHash },
      orderBy: { id: 'desc' },
      select: { id: true, status: true, id_worker: true, extractedData: true, createAt: true },
    });
    const active = previous.find((p) => p.status !== 'RETURNED');
    if (active) {
      return {
        status: 409,
        message: `This file was already received (reception ${active.id})`,
        details: { code: 'ALREADY_RECEIVED', receptionId: active.id },
      } as ServiceError;
    }

    let extraction: any = previous.find((p) => p.extractedData)?.extractedData ?? null;
    if (!extraction) {
      const read = await this.extraction.readCertificate(file, viewer.userId, worker.id, viewer.siteId ?? undefined, viewer.role);
      if (!('extraction' in read)) return read as ServiceError;
      extraction = read.extraction;
    }

    // La cédula leída debe ser la del trabajador elegido
    const certificateDocument = digits(extraction?.fields?.workerDocumentNumber?.value);
    if (certificateDocument && certificateDocument !== digits(worker.dni)) {
      return {
        status: 409,
        message: 'The document number on the certificate does not match the selected worker',
        details: {
          code: 'WORKER_MISMATCH',
          certificateDocument,
          certificateName: extraction?.fields?.workerName?.value ?? null,
          selectedWorker: { id: worker.id, name: worker.name, dni: worker.dni },
        },
      } as ServiceError;
    }

    const documentPath = await this.storage.saveReception(file, {
      site: worker.Site.name,
      dni: worker.dni,
      date: new Date(),
      kind: 'Recibida',
    });
    const receiver = await this.prisma.user.findUnique({ where: { id: viewer.userId }, select: { name: true } });
    let created: Row;
    let notice: Notification | undefined;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const row = await tx.inabilityReception.create({
          data: {
            id_worker: worker.id,
            id_site: worker.id_site,
            channel: dto.channel,
            originalReceived: dto.originalReceived ?? false,
            observation: dto.observation ?? null,
            fileHash,
            documentPath,
            documentName: uploadName(file.originalname),
            mimetype: file.mimetype,
            size: file.size,
            extractedData: extraction as Prisma.InputJsonValue,
            id_received_by: viewer.userId,
          },
          include,
        });
        const notification = (notice = await this.notifications.create(
          {
            type: 'INABILITY_RECEIVED',
            title: 'Incapacidad recibida',
            message:
              `${worker.name} (C.C. ${worker.dni}): Recepción (${receiver?.name ?? 'usuario'}) recibió su incapacidad por ` +
              `${CHANNEL_LABELS[dto.channel]}${dto.originalReceived ? ', con el original físico' : ''}. Revísala y regístrala.`,
            roles: REVIEW_ROLES,
            id_site: worker.id_site,
            entityType: ENTITY,
            entityId: row.id,
            id_created_by: viewer.userId,
          },
          tx,
        ));
        return tx.inabilityReception.update({ where: { id: row.id }, data: { id_notification: notification.id }, include });
      });
    } catch (error) {
      await this.storage.remove(documentPath);
      throw error;
    }
    this.notifications.publish(notice);
    return this.toRow(created, new Map());
  }

  async list(filter: { status?: ReceptionStatus | 'ALL'; id_worker?: number }, viewer: ReceptionViewer) {
    const status = filter.status ?? 'PENDING';
    const rows = await this.prisma.inabilityReception.findMany({
      where: {
        ...this.siteWhere(viewer),
        ...(status === 'ALL' ? {} : { status }),
        ...(filter.id_worker ? { id_worker: filter.id_worker } : {}),
      },
      include,
      orderBy: { id: 'desc' },
      take: 500,
    });
    const seen = await this.seenBy(rows.map((r) => r.id_notification).filter((id): id is number => !!id));
    return rows.map((r) => this.toRow(r, seen));
  }

  private async find(id: number, viewer: ReceptionViewer) {
    return this.prisma.inabilityReception.findFirst({ where: { id, ...this.siteWhere(viewer) }, include });
  }

  async findOne(id: number, viewer: ReceptionViewer) {
    const row = await this.find(id, viewer);
    if (!row) return { status: 404, message: `Inability reception ${id} not found` } as ServiceError;
    const seen = await this.seenBy(row.id_notification ? [row.id_notification] : []);
    return this.toRow(row, seen);
  }

  async file(id: number, viewer: ReceptionViewer) {
    const row = await this.prisma.inabilityReception.findFirst({
      where: { id, ...this.siteWhere(viewer) },
      select: { documentPath: true, documentName: true, mimetype: true },
    });
    if (!row) return { status: 404, message: `Inability reception ${id} not found` } as ServiceError;
    const buffer = await this.storage.read(row.documentPath);
    if (!buffer) return { status: 404, message: 'The certificate file was not found' } as ServiceError;
    return { buffer, name: row.documentName, mimetype: row.mimetype };
  }

  /**
   * Nómina abre una incapacidad recibida para registrarla: queda como vista y recibe la
   * lectura guardada (sin volver a leer el certificado) con un token para el registro.
   */
  async open(id: number, viewer: ReceptionViewer) {
    const row = await this.prisma.inabilityReception.findFirst({ where: { id, ...this.siteWhere(viewer) } });
    if (!row) return { status: 404, message: `Inability reception ${id} not found` } as ServiceError;
    if (row.status !== 'PENDING') {
      return { status: 409, message: `The inability reception is already ${row.status === 'REGISTERED' ? 'registered' : 'returned'}` } as ServiceError;
    }
    const buffer = await this.storage.read(row.documentPath);
    if (!buffer) return { status: 404, message: 'The certificate file was not found' } as ServiceError;
    if (row.id_notification) await this.notifications.markSeen([row.id_notification], viewer);
    return this.extraction.draftFromReception(row, buffer, viewer.userId, viewer.siteId ?? undefined, viewer.role);
  }

  /** Nómina la devuelve a Recepción (ilegible, de otro trabajador, incompleta...) con el motivo */
  async returnToReception(id: number, reason: string, viewer: ReceptionViewer) {
    const row = await this.find(id, viewer);
    if (!row) return { status: 404, message: `Inability reception ${id} not found` } as ServiceError;
    if (row.status !== 'PENDING') {
      return { status: 409, message: `The inability reception is already ${row.status === 'REGISTERED' ? 'registered' : 'returned'}` } as ServiceError;
    }
    const reviewer = await this.prisma.user.findUnique({ where: { id: viewer.userId }, select: { name: true } });
    let notice: Notification | undefined;
    const updated = await this.prisma.$transaction(async (tx) => {
      const r = await tx.inabilityReception.update({
        where: { id },
        data: { status: 'RETURNED', returnReason: reason, id_reviewed_by: viewer.userId, reviewedAt: new Date() },
        include,
      });
      notice = await this.notifications.create(
        {
          type: 'INABILITY_RETURNED',
          title: 'Incapacidad devuelta a Recepción',
          message: `${row.worker.name} (C.C. ${row.worker.dni}): ${reviewer?.name ?? 'Nómina'} devolvió la incapacidad recibida. Motivo: ${reason}`,
          roles: [],
          userIds: [row.id_received_by],
          id_site: row.id_site,
          entityType: ENTITY,
          entityId: id,
          id_created_by: viewer.userId,
        },
        tx,
      );
      return r;
    });
    this.notifications.publish(notice);
    const seen = await this.seenBy(updated.id_notification ? [updated.id_notification] : []);
    return this.toRow(updated, seen);
  }
}
