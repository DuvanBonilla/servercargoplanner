import { Injectable } from '@nestjs/common';
import { NotificationType, Prisma, Role } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

export type NotificationViewer = { userId: number; role: Role | string; siteId?: number | null };

export type CreateNotificationInput = {
  type: NotificationType;
  title: string;
  message: string;
  roles: Role[];
  /** Usuarios que la reciben aunque su rol no esté en roles (p. ej. el supervisor a cargo) */
  userIds?: number[];
  id_site: number | null;
  entityType?: string;
  entityId?: number;
  id_created_by?: number | null;
};

/**
 * Notificaciones guardadas en BD: van a unos roles en una sede y cada usuario
 * marca su lectura. Se conservan (no se borran) para que queden siempre presentes.
 */
@Injectable()
export class NotificationService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Lo que ve un usuario: está nombrado en la notificación, o su rol está en ella y
   * es de su sede (SUPERADMIN: todas las sedes).
   */
  private audience(viewer: NotificationViewer): Prisma.NotificationWhereInput {
    const role = String(viewer.role) as Role;
    return {
      OR: [
        { userIds: { has: viewer.userId } },
        {
          roles: { has: role },
          ...(role === Role.SUPERADMIN ? {} : { OR: [{ id_site: viewer.siteId ?? -1 }, { id_site: null }] }),
        },
      ],
    };
  }

  create(input: CreateNotificationInput, tx: Prisma.TransactionClient = this.prisma) {
    return tx.notification.create({
      data: {
        ...input,
        userIds: [...new Set((input.userIds ?? []).filter((id) => Number.isInteger(id)))],
        entityType: input.entityType ?? null,
        entityId: input.entityId ?? null,
      },
    });
  }

  /** Usuarios activos de esos roles en la sede, más los nombrados, con su correo (para avisar por e-mail) */
  async recipients(roles: Role[], id_site: number | null, userIds: number[] = []) {
    return this.prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        OR: [{ role: { in: roles }, ...(id_site ? { id_site } : {}) }, ...(userIds.length ? [{ id: { in: userIds } }] : [])],
      },
      select: { id: true, name: true, role: true, email: true },
    });
  }

  async list(viewer: NotificationViewer, options: { unreadOnly?: boolean; limit?: number; page?: number } = {}) {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const page = Math.max(options.page ?? 1, 1);
    const where: Prisma.NotificationWhereInput = {
      ...this.audience(viewer),
      ...(options.unreadOnly ? { reads: { none: { id_user: viewer.userId } } } : {}),
    };
    const [rows, total, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          site: { select: { id: true, name: true } },
          createdBy: { select: { id: true, name: true, role: true } },
          // Todos los que la vieron (el supervisor no puede decir que no sabía)
          reads: { orderBy: { readAt: 'asc' }, select: { readAt: true, user: { select: { id: true, name: true, role: true } } } },
        },
      }),
      this.prisma.notification.count({ where }),
      this.unreadCount(viewer),
    ]);
    return {
      items: rows.map(({ reads, ...n }) => {
        const mine = reads.find((r) => r.user.id === viewer.userId);
        return {
          ...n,
          read: !!mine,
          readAt: mine?.readAt ?? null,
          seenBy: reads.map((r) => ({ ...r.user, readAt: r.readAt })),
        };
      }),
      total,
      page,
      limit,
      unreadCount,
    };
  }

  unreadCount(viewer: NotificationViewer) {
    return this.prisma.notification.count({
      where: { ...this.audience(viewer), reads: { none: { id_user: viewer.userId } } },
    });
  }

  async markRead(id: number, viewer: NotificationViewer) {
    const notification = await this.prisma.notification.findFirst({ where: { id, ...this.audience(viewer) }, select: { id: true } });
    if (!notification) return { status: 404, message: `Notification ${id} not found` };
    await this.prisma.notificationRead.createMany({ data: [{ id_notification: id, id_user: viewer.userId }], skipDuplicates: true });
    return { id, read: true, unreadCount: await this.unreadCount(viewer) };
  }

  /** Marca como vistas las notificaciones mostradas en pantalla (solo las dirigidas al usuario) */
  async markSeen(ids: number[], viewer: NotificationViewer) {
    const visible = ids.length
      ? await this.prisma.notification.findMany({ where: { id: { in: ids }, ...this.audience(viewer) }, select: { id: true } })
      : [];
    if (visible.length) {
      await this.prisma.notificationRead.createMany({
        data: visible.map((n) => ({ id_notification: n.id, id_user: viewer.userId })),
        skipDuplicates: true,
      });
    }
    return { marked: visible.length, unreadCount: await this.unreadCount(viewer) };
  }

  async markAllRead(viewer: NotificationViewer) {
    const unread = await this.prisma.notification.findMany({
      where: { ...this.audience(viewer), reads: { none: { id_user: viewer.userId } } },
      select: { id: true },
    });
    if (unread.length) {
      await this.prisma.notificationRead.createMany({
        data: unread.map((n) => ({ id_notification: n.id, id_user: viewer.userId })),
        skipDuplicates: true,
      });
    }
    return { marked: unread.length, unreadCount: 0 };
  }

  /** Quién la leyó y cuándo (p. ej. Recepción ve si Nómina ya revisó la incapacidad) */
  async reads(id: number, viewer: NotificationViewer) {
    const notification = await this.prisma.notification.findFirst({
      where: {
        id,
        ...(String(viewer.role) === Role.SUPERADMIN
          ? {}
          : { OR: [{ id_site: viewer.siteId ?? -1 }, { id_site: null }, { userIds: { has: viewer.userId } }] }),
      },
      select: { id: true, roles: true, reads: { orderBy: { readAt: 'asc' }, select: { readAt: true, user: { select: { id: true, name: true, role: true } } } } },
    });
    if (!notification) return { status: 404, message: `Notification ${id} not found` };
    return {
      id: notification.id,
      roles: notification.roles,
      reads: notification.reads.map((r) => ({ ...r.user, readAt: r.readAt })),
    };
  }
}
