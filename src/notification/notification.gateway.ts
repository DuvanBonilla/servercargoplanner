import { hasAllSites } from 'src/common/utils/site-scope.utils';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Role } from '@prisma/client';
import { Server, Socket } from 'socket.io';

/** Evento que avisa al cliente que sus notificaciones cambiaron: vuelve a pedir GET /notifications/unread-count */
export const NOTIFICATIONS_CHANGED = 'notifications:changed';

/** Lo mínimo de una notificación para saber a quién avisar (mismo criterio que NotificationService.audience) */
export type NotificationAudience = {
  roles: Role[] | string[];
  id_site: number | null;
  userIds?: number[];
  type?: string;
};

type TokenPayload = {
  id: number;
  role: string;
  id_site?: number | null;
  exp?: number;
};

const userRoom = (id: number) => `user:${id}`;
const roleRoom = (role: string) => `role:${role}`;
const roleSiteRoom = (role: string, site: number) =>
  `role:${role}:site:${site}`;

/**
 * Tiempo real de notificaciones (reemplaza la consulta cada 60 s de unread-count).
 * - Ruta /api/socket.io: pasa por el mismo proxy /api que el resto de la API.
 * - El JWT se valida al conectar (handshake.auth.token); las salas salen del token, nunca del cliente.
 * - Solo se envía una señal sin datos: el cliente vuelve a pedir el contador por HTTP, que aplica sus permisos.
 */
@WebSocketGateway({
  path: '/api/socket.io',
  cors: { origin: true, credentials: true },
})
export class NotificationGateway implements OnGatewayConnection {
  @WebSocketServer()
  private readonly server: Server;

  constructor(private readonly jwt: JwtService) {}

  handleConnection(client: Socket) {
    const auth = client.handshake.auth as { token?: unknown } | undefined;
    const header = client.handshake.headers.authorization;
    const token =
      typeof auth?.token === 'string'
        ? auth.token
        : header?.replace(/^Bearer\s+/i, '');
    let user: TokenPayload;
    try {
      user = this.jwt.verify<TokenPayload>(token ?? '');
    } catch {
      client.emit('unauthorized');
      client.disconnect(true);
      return;
    }
    if (!Number.isInteger(user.id) || !user.role) {
      client.disconnect(true);
      return;
    }

    // Igual que audience(): nombrado, su rol sin sede (o SUPERADMIN y Nómina, que ven todas) y su rol en su sede
    const rooms = [userRoom(user.id), roleRoom(user.role)];
    if (user.id_site) rooms.push(roleSiteRoom(user.role, user.id_site));
    void client.join(rooms);

    // La conexión no debe sobrevivir al token: al vencer se corta y el cliente se reconecta con uno nuevo
    if (user.exp) {
      const ms = user.exp * 1000 - Date.now();
      const timer = setTimeout(() => client.disconnect(true), Math.max(ms, 0));
      client.once('disconnect', () => clearTimeout(timer));
    }
  }

  /** Avisa a quienes ven la notificación (llamar después de que la transacción confirmó) */
  notify(notification: NotificationAudience) {
    if (!this.server) return;
    const rooms = new Set<string>();
    for (const role of notification.roles) {
      if (hasAllSites(role) || notification.id_site == null)
        rooms.add(roleRoom(role));
      else rooms.add(roleSiteRoom(role, notification.id_site));
    }
    for (const id of notification.userIds ?? []) rooms.add(userRoom(id));
    if (!rooms.size) return;
    this.server
      .to([...rooms])
      .emit(NOTIFICATIONS_CHANGED, { type: notification.type ?? null });
  }

  /** Lecturas del usuario: sincroniza sus otras pestañas o dispositivos */
  notifyUser(userId: number) {
    if (!this.server) return;
    this.server
      .to(userRoom(userId))
      .emit(NOTIFICATIONS_CHANGED, { type: null });
  }
}
