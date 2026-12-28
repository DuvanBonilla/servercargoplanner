import { hasAllSites } from 'src/common/utils/site-scope.utils';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { MedicalAttentionCloseReason, MedicalAttentionProcessType, Notification, Prisma, Role } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationService } from 'src/notification/notification.service';
import { GraphMailService } from 'src/common/mail/graph-mail.service';
import { isInabilityActive } from 'src/common/utils/inability.utils';
import { isPermissionActive } from 'src/common/utils/permission.utils';
import {
  formatColombianDate,
  getColombianToday,
  getDaysBetween,
  toColombianDateOnly,
} from 'src/common/utils/dateColombia';
import { CloseMedicalAttentionDto, CreateMedicalAttentionDto, FilterMedicalAttentionDto } from './dto/medical-attention.dto';

export type Viewer = { userId: number; role: string; siteId?: number | null };
type ServiceError = { status: number; message: string };

/** Los roles que reciben todos los casos de la sede (Nómina trabaja igual que GH); el supervisor a cargo se notifica por nombre */
const NOTIFY_ROLES: Role[] = [Role.GH, Role.NOMINA];
const REPORTABLE_STATUSES = ['AVALIABLE', 'ASSIGNED'];
const ENTITY = 'MEDICAL_ATTENTION';
const CLOSE_LABELS: Record<MedicalAttentionCloseReason, string> = {
  INABILITY_REGISTERED: 'presentó incapacidad',
  RETURNED_TO_WORK: 'volvió a trabajar sin incapacidad',
  WITHOUT_TRIAGE: 'sin triaje',
  WITH_TRIAGE: 'con triaje',
  RETURNED_WITH_INABILITY: 'volvió con incapacidad',
  OTHER: 'otro concepto',
};

const PROCESS_LABELS: Record<MedicalAttentionProcessType, string> = {
  DISCIPLINARY: 'proceso disciplinario',
  NON_DISCIPLINARY: 'proceso no disciplinario',
};

/** "sin triaje, proceso disciplinario" / "otro concepto: <texto>" */
const closeLabel = (close: { reason: MedicalAttentionCloseReason; reasonOther?: string | null; processType?: MedicalAttentionProcessType | null }) =>
  (close.reason === 'OTHER' && close.reasonOther ? close.reasonOther : CLOSE_LABELS[close.reason]) +
  (close.processType ? `, ${PROCESS_LABELS[close.processType]}` : '');

const userSelect = { select: { id: true, name: true, role: true } } as const;
const include = {
  worker: {
    select: {
      id: true,
      name: true,
      dni: true,
      code: true,
      payroll_code: true,
      phone: true,
      status: true,
      jobArea: { select: { id: true, name: true } },
    },
  },
  site: { select: { id: true, name: true } },
  reportedBy: userSelect,
  supervisors: { ...userSelect, orderBy: { name: 'asc' } },
  closedBy: userSelect,
  inability: { select: { id: true, dateDisableStart: true, dateDisableEnd: true } },
  calledAttention: { select: { id: true, type: true, createAt: true } },
} satisfies Prisma.MedicalAttentionInclude;

type Row = Prisma.MedicalAttentionGetPayload<{ include: typeof include }>;

@Injectable()
export class MedicalAttentionService {
  private readonly logger = new Logger(MedicalAttentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly mail: GraphMailService,
  ) {}

  private siteWhere(viewer: Viewer) {
    return hasAllSites(viewer.role) ? {} : { id_site: viewer.siteId ?? -1 };
  }

  private days(reportDate: Date, closedAt: Date | null) {
    const end = closedAt ? toColombianDateOnly(closedAt) : getColombianToday();
    return getDaysBetween(reportDate, end) + 1;
  }

  private toRow(row: Row) {
    return {
      ...row,
      reportDate: toColombianDateOnly(row.reportDate).toISOString().slice(0, 10),
      /** Días del caso contando el día del reporte */
      days: this.days(row.reportDate, row.closedAt),
    };
  }

  /** Personas involucradas en el caso que se notifican por nombre: los supervisores a cargo y quien reportó */
  private involved(c: { supervisors: { id: number }[]; id_reported_by: number }) {
    return [...new Set([...c.supervisors.map((s) => s.id), c.id_reported_by])];
  }

  /** Programación pendiente del trabajador (para avisar que hay que reemplazarlo) */
  private pendingAssignments(id_worker: number) {
    const today = getColombianToday();
    return this.prisma.operation_Worker.findMany({
      where: {
        id_worker,
        operation: { status: { in: ['PENDING', 'INPROGRESS'] } },
        OR: [{ dateEnd: null }, { dateEnd: { gte: today } }],
      },
      select: { id_operation: true, dateStart: true, timeStart: true, operation: { select: { status: true } } },
      orderBy: { id_operation: 'asc' },
    });
  }

  /** Supervisores activos de la sede del trabajador (a quién notificar cuando no reporta un supervisor) */
  async supervisors(id_worker: number, viewer: Viewer) {
    const worker = await this.prisma.worker.findUnique({ where: { id: id_worker }, select: { id_site: true } });
    if (!worker) return { status: 404, message: `Worker with id ${id_worker} not found` } as ServiceError;
    if (!hasAllSites(viewer.role) && worker.id_site !== viewer.siteId) {
      return { status: 403, message: 'Not authorized to report workers from another site' } as ServiceError;
    }
    return this.prisma.user.findMany({
      where: { role: Role.SUPERVISOR, status: 'ACTIVE', id_site: worker.id_site },
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    });
  }

  async report(dto: CreateMedicalAttentionDto, viewer: Viewer) {
    const worker = await this.prisma.worker.findUnique({
      where: { id: dto.id_worker },
      select: { id: true, name: true, dni: true, status: true, id_site: true, jobArea: { select: { name: true } } },
    });
    if (!worker) return { status: 404, message: `Worker with id ${dto.id_worker} not found` } as ServiceError;
    if (!hasAllSites(viewer.role) && worker.id_site !== viewer.siteId) {
      return { status: 403, message: 'Not authorized to report workers from another site' } as ServiceError;
    }

    // Si reporta un supervisor, él es el supervisor a cargo; si no, elige a quiénes notificar
    let supervisorIds: number[];
    if (viewer.role === Role.SUPERVISOR) {
      supervisorIds = [viewer.userId];
    } else {
      supervisorIds = [...new Set(dto.supervisorIds ?? [])];
      if (!supervisorIds.length) {
        return { status: 400, message: 'supervisorIds is required: select the supervisors to notify' } as ServiceError;
      }
      const valid = await this.prisma.user.findMany({
        where: { id: { in: supervisorIds }, role: Role.SUPERVISOR, status: 'ACTIVE', id_site: worker.id_site },
        select: { id: true },
      });
      const invalid = supervisorIds.filter((id) => !valid.some((v) => v.id === id));
      if (invalid.length) {
        return { status: 400, message: `Users ${invalid.join(', ')} are not active supervisors of the worker site` } as ServiceError;
      }
    }

    const open = await this.prisma.medicalAttention.findFirst({ where: { id_worker: worker.id, status: 'OPEN' }, select: { id: true } });
    if (open || worker.status === 'MEDICAL_ATTENTION') {
      return { status: 409, message: `The worker already has an open medical attention case${open ? ` (${open.id})` : ''}` } as ServiceError;
    }
    if (!REPORTABLE_STATUSES.includes(worker.status)) {
      return { status: 409, message: `Worker status is ${worker.status}: only AVALIABLE or ASSIGNED workers can be reported` } as ServiceError;
    }

    const reporter = await this.prisma.user.findUnique({ where: { id: viewer.userId }, select: { name: true } });
    const today = getColombianToday();
    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.medicalAttention.create({
        data: {
          id_worker: worker.id,
          id_site: worker.id_site,
          reportDate: today,
          observation: dto.observation,
          previousStatus: worker.status,
          id_reported_by: viewer.userId,
          supervisors: { connect: supervisorIds.map((id) => ({ id })) },
        },
        include,
      });
      await tx.worker.update({ where: { id: worker.id }, data: { status: 'MEDICAL_ATTENTION' } });
      const notification = await this.notifications.create(
        {
          type: 'MEDICAL_ATTENTION_OPENED',
          title: 'Gestión de atención médica',
          message:
            `${worker.name} (C.C. ${worker.dni}) reportó que no puede asistir. Reportado por ${reporter?.name ?? 'usuario'}` +
            `${viewer.role !== Role.SUPERVISOR ? `; supervisores a cargo: ${row.supervisors.map((s) => s.name).join(', ')}` : ''}. ` +
            `Observación: ${dto.observation}`,
          roles: NOTIFY_ROLES,
          userIds: supervisorIds,
          id_site: worker.id_site,
          entityType: ENTITY,
          entityId: row.id,
          id_created_by: viewer.userId,
        },
        tx,
      );
      return { row, notification };
    });
    this.notifications.publish(created.notification);

    // Correo al abrir: Gestión Humana de la sede y los supervisores a cargo
    const recipients = await this.notifications.recipients(NOTIFY_ROLES, worker.id_site, supervisorIds);
    const emails = recipients.map((r) => r.email);
    // El correo no detiene el registro: se envía en segundo plano y queda en el log
    void this.mail.send(
      emails,
      `Gestión de atención médica - ${worker.name}`,
      GraphMailService.layout(
        'Trabajador en gestión de atención médica',
        [
          ['Trabajador', worker.name],
          ['Documento', worker.dni],
          ['Área', worker.jobArea?.name ?? '-'],
          ['Fecha', formatColombianDate(today)],
          ['Reportado por', reporter?.name ?? '-'],
          ['Supervisores a cargo', created.row.supervisors.map((s) => s.name).join(', ') || '-'],
          ['Observación', dto.observation],
        ],
        'El trabajador no está disponible para asignar a operaciones hasta que Gestión Humana cierre el caso o se registre su incapacidad.',
      ),
    );

    return {
      ...this.toRow(created.row),
      notificationId: created.notification.id,
      emailRecipients: emails.filter(GraphMailService.isValidEmail).length,
      pendingAssignments: await this.pendingAssignments(worker.id),
    };
  }

  async list(filter: FilterMedicalAttentionDto, viewer: Viewer) {
    const status = filter.status ?? 'OPEN';
    const search = filter.search?.trim();
    const rows = await this.prisma.medicalAttention.findMany({
      where: {
        ...this.siteWhere(viewer),
        ...(status === 'ALL' ? {} : { status }),
        ...(filter.id_worker ? { id_worker: filter.id_worker } : {}),
        ...(search
          ? {
              worker: {
                OR: [
                  { name: { contains: search, mode: 'insensitive' } },
                  { dni: { contains: search } },
                  { code: { contains: search, mode: 'insensitive' } },
                  { payroll_code: { contains: search, mode: 'insensitive' } },
                ],
              },
            }
          : {}),
      },
      include,
      orderBy: [{ status: 'asc' }, { reportDate: 'desc' }, { id: 'desc' }],
      take: 500,
    });
    return rows.map((r) => this.toRow(r));
  }

  async findOne(id: number, viewer: Viewer) {
    const row = await this.prisma.medicalAttention.findFirst({ where: { id, ...this.siteWhere(viewer) }, include });
    if (!row) return { status: 404, message: `Medical attention case ${id} not found` } as ServiceError;
    return { ...this.toRow(row), pendingAssignments: row.status === 'OPEN' ? await this.pendingAssignments(row.id_worker) : [] };
  }

  /** Estado al cerrar: incapacidad vigente > permiso vigente > disponible */
  private async statusAfterClose(tx: Prisma.TransactionClient, id_worker: number) {
    const inabilities = await tx.inability.findMany({ where: { id_worker } });
    const inability = inabilities.find((i) => isInabilityActive(i));
    if (inability) return { status: 'DISABLE' as const, dateDisableStart: inability.dateDisableStart, dateDisableEnd: inability.dateDisableEnd };
    const permissions = await tx.permission.findMany({ where: { id_worker } });
    const permission = permissions.find((p) => isPermissionActive(p));
    if (permission) return { status: 'PERMISSION' as const, dateDisableStart: permission.dateDisableStart, dateDisableEnd: permission.dateDisableEnd };
    return { status: 'AVALIABLE' as const, dateDisableStart: null, dateDisableEnd: null };
  }

  /**
   * Cierra un caso abierto: registra la falta de inasistencia del trabajador (con
   * la información del caso) y notifica en Planner, sin correo, a Gestión Humana,
   * al supervisor a cargo y a quien reportó.
   */
  private async closeCase(
    tx: Prisma.TransactionClient,
    c: {
      id: number;
      id_site: number;
      reportDate: Date;
      observation: string;
      id_reported_by: number;
      supervisors: { id: number }[];
      worker: { name: string; dni: string };
      reportedBy: { name: string };
    },
    close: {
      reason: MedicalAttentionCloseReason;
      reasonOther?: string | null;
      processType?: MedicalAttentionProcessType | null;
      observation: string;
      id_user: number;
      id_inability?: number;
    },
  ) {
    const closer = await tx.user.findUnique({ where: { id: close.id_user }, select: { name: true } });
    const closedAt = new Date();
    const days = this.days(c.reportDate, closedAt);
    const fault = await tx.calledAttention.create({
      data: {
        dni_worker: c.worker.dni,
        type: 'INASSISTANCE',
        id_user: close.id_user,
        description:
          `Inasistencia por gestión de atención médica del ${formatColombianDate(c.reportDate)} (${days} día${days === 1 ? '' : 's'}). ` +
          `Reportado por ${c.reportedBy.name}: ${c.observation}. ` +
          `Cierre (${closeLabel(close)}) por ${closer?.name ?? 'usuario'}: ${close.observation}`,
      },
    });
    await tx.worker.update({ where: { dni: c.worker.dni }, data: { failures: { increment: 1 } } });
    await tx.medicalAttention.update({
      where: { id: c.id },
      data: {
        status: 'CLOSED',
        closedAt,
        id_closed_by: close.id_user,
        closeReason: close.reason,
        closeReasonOther: close.reason === 'OTHER' ? (close.reasonOther ?? null) : null,
        processType: close.processType ?? null,
        closeObservation: close.observation,
        id_inability: close.id_inability ?? null,
        id_called_attention: fault.id,
      },
    });
    return this.notifications.create(
      {
        type: 'MEDICAL_ATTENTION_CLOSED',
        title: 'Gestión de atención médica cerrada',
        message:
          `${c.worker.name} (C.C. ${c.worker.dni}): ${closeLabel(close)}. ` +
          `Cerrado por ${closer?.name ?? 'usuario'}: ${close.observation}. Se registró la falta por inasistencia.`,
        roles: NOTIFY_ROLES,
        userIds: this.involved(c),
        id_site: c.id_site,
        entityType: ENTITY,
        entityId: c.id,
        id_created_by: close.id_user,
      },
      tx,
    );
  }

  /** Publica en tiempo real las notificaciones creadas dentro de una transacción ya confirmada */
  publish(notices: Notification[]) {
    this.notifications.publish(...notices);
  }

  async close(id: number, dto: CloseMedicalAttentionDto, viewer: Viewer) {
    const current = await this.prisma.medicalAttention.findFirst({ where: { id, ...this.siteWhere(viewer) }, include });
    if (!current) return { status: 404, message: `Medical attention case ${id} not found` } as ServiceError;
    if (current.status !== 'OPEN') return { status: 409, message: 'The medical attention case is already closed' } as ServiceError;

    const notice = await this.prisma.$transaction(async (tx) => {
      const n = await this.closeCase(tx, current, {
        reason: dto.reason,
        reasonOther: dto.reasonOther,
        processType: dto.processType,
        observation: dto.observation,
        id_user: viewer.userId,
      });
      // Solo si sigue en MEDICAL_ATTENTION (otro proceso pudo haberlo cambiado)
      await tx.worker.updateMany({
        where: { id: current.id_worker, status: 'MEDICAL_ATTENTION' },
        data: await this.statusAfterClose(tx, current.id_worker),
      });
      return n;
    });
    this.notifications.publish(notice);
    const row = await this.prisma.medicalAttention.findUniqueOrThrow({ where: { id }, include });
    return this.toRow(row);
  }

  /**
   * Al registrar la incapacidad del trabajador se cierran sus casos abiertos.
   * Se llama dentro de la transacción del registro; el estado del trabajador lo
   * recalcula después el registro (syncWorkerDisableState). Devuelve las notificaciones
   * creadas: quien llama las publica con publish() cuando su transacción confirme.
   */
  async closeForInability(tx: Prisma.TransactionClient, id_worker: number, id_inability: number, inabilityEnd: Date, id_user: number) {
    // Solo casos reportados hasta el fin de la incapacidad (un certificado viejo no cierra un caso nuevo)
    const open = await tx.medicalAttention.findMany({
      where: { id_worker, status: 'OPEN', reportDate: { lte: inabilityEnd } },
      include,
    });
    const notices: Notification[] = [];
    for (const c of open) {
      notices.push(
        await this.closeCase(tx, c, {
          reason: 'INABILITY_REGISTERED',
          observation: `Incapacidad ${id_inability} registrada`,
          id_user,
          id_inability,
        }),
      );
    }
    return notices;
  }

  /**
   * Cada mañana: casos reportados el día anterior (o antes) que siguen abiertos.
   * Se avisa una vez a los involucrados (Gestión Humana, supervisor a cargo y quien
   * reportó), en Planner y por correo, por si se necesita al trabajador.
   */
  @Cron('0 7 * * *', { timeZone: 'America/Bogota' })
  async sendReminders() {
    const cases = await this.prisma.medicalAttention.findMany({
      where: { status: 'OPEN', reminderSentAt: null, reportDate: { lt: getColombianToday() } },
      include,
    });
    for (const c of cases) {
      const row = this.toRow(c);
      const notice = await this.prisma.$transaction(async (tx) => {
        const n = await this.notifications.create(
          {
            type: 'MEDICAL_ATTENTION_REMINDER',
            title: 'Gestión de atención médica sin cerrar',
            message:
              `${c.worker.name} (C.C. ${c.worker.dni}) sigue en gestión de atención médica desde el ${formatColombianDate(c.reportDate)} ` +
              `(${row.days} días) sin incapacidad registrada. Si regresó, ciérrala; si trae incapacidad, regístrala.`,
            roles: NOTIFY_ROLES,
            userIds: this.involved(c),
            id_site: c.id_site,
            entityType: ENTITY,
            entityId: c.id,
          },
          tx,
        );
        await tx.medicalAttention.update({ where: { id: c.id }, data: { reminderSentAt: new Date() } });
        return n;
      });
      this.notifications.publish(notice);
      const recipients = await this.notifications.recipients(NOTIFY_ROLES, c.id_site, this.involved(c));
      void this.mail.send(
        recipients.map((r) => r.email),
        `Gestión de atención médica sin cerrar - ${c.worker.name}`,
        GraphMailService.layout(
          'Caso de atención médica sin cerrar',
          [
            ['Trabajador', c.worker.name],
            ['Documento', c.worker.dni],
            ['Fecha del reporte', formatColombianDate(c.reportDate)],
            ['Días', String(row.days)],
            ['Supervisores a cargo', c.supervisors.map((s) => s.name).join(', ') || '-'],
            ['Observación', c.observation],
          ],
          'Registre la incapacidad o cierre el caso en Gestión de atención.',
        ),
      );
    }
    if (cases.length) this.logger.log(`Medical attention reminders sent: ${cases.length}`);
    return cases.length;
  }
}
