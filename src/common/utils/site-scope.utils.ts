import { Role } from '@prisma/client';

/** Roles que trabajan con todas las sedes: SUPERADMIN y Nómina (maneja toda la empresa) */
const ALL_SITES_ROLES: string[] = [Role.SUPERADMIN, Role.NOMINA];

/** true si el rol ve y gestiona datos de cualquier sede, sin importar la sede de su sesión */
export const hasAllSites = (role?: string | null) => !!role && ALL_SITES_ROLES.includes(role);
