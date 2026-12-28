import { hasAllSites } from 'src/common/utils/site-scope.utils';
import { Injectable } from '@nestjs/common';
import { CreateInabilityDto } from './dto/create-inability.dto';
import { UpdateInabilityDto } from './dto/update-inability.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { ValidationService } from 'src/common/validation/validation.service';
import { FilterInabilityDto } from './dto/filter-inability';
import { isPermissionActive } from 'src/common/utils/permission.utils';
import { isInabilityActive } from 'src/common/utils/inability.utils';
import { idleWorkerStatus } from 'src/common/utils/medical-attention.utils';
import { formatColombianISODate, toColombianDateOnly } from 'src/common/utils/dateColombia';
import { CertificateStorageService } from './service/certificate-storage.service';

/** Datos médicos y del recobro: solo salen por /inability/tracking, restringido por rol */
const SENSITIVE_FIELDS = {
  extractedData: true,
  diagnosisPrincipal: true,
  diagnosesRelated: true,
  ibc: true,
  documentPath: true,
  documentName: true,
  documentCheck: true,
  certificateNumber: true,
  authorizationNumber: true,
  entityFilingNumber: true,
  nail: true,
  ipsName: true,
  ipsCode: true,
  professionalName: true,
  observation: true,
  approvedAmount: true,
} as const;
const TRACKING_ROLES = ['SUPERADMIN', 'ADMIN', 'GH', 'NOMINA'];

@Injectable()
export class InabilityService {
  constructor(
    private prisma: PrismaService,
    private validate: ValidationService,
    private storage: CertificateStorageService,
  ) {}

  /**
   * Convierte fechas en formato YYYY-MM-DD a ISO-8601 DateTime válido usando UTC
   */
  private normalizeDateFields(data: any) {
    const normalized = { ...data };
    
    if (normalized.dateDisableStart && typeof normalized.dateDisableStart === 'string') {
      // Si es solo fecha (YYYY-MM-DD), convertir a fecha UTC sin cambios de timezone
      if (normalized.dateDisableStart.length === 10) {
        const [year, month, day] = normalized.dateDisableStart.split('-').map(Number);
        normalized.dateDisableStart = new Date(year, month - 1, day, 0, 0, 0, 0);
      }
    }
    
    if (normalized.dateDisableEnd && typeof normalized.dateDisableEnd === 'string') {
      // Si es solo fecha (YYYY-MM-DD), convertir a fecha UTC sin cambios de timezone
      if (normalized.dateDisableEnd.length === 10) {
        const [year, month, day] = normalized.dateDisableEnd.split('-').map(Number);
        normalized.dateDisableEnd = new Date(year, month - 1, day, 0, 0, 0, 0);
      }
    }
    
    return normalized;
  }

  /**
   * Sincroniza el status y las fechas dateDisableStart/dateDisableEnd del
   * Worker con la incapacidad vigente AHORA (si existe alguna). Se recalcula
   * a partir de TODAS las incapacidades del trabajador para no depender de
   * si la que se acaba de crear/actualizar/eliminar era o no la vigente.
   * Si no hay ninguna vigente, limpia esas fechas (null) y cae a PERMISSION
   * o AVALIABLE según corresponda (si estaba ASSIGNED, sigue ASSIGNED).
   * Un trabajador retirado (DEACTIVATED) no cambia: se le registran incapacidades
   * históricas sin reactivarlo.
   */
  async syncWorkerDisableState(workerId: number) {
    const worker = await this.prisma.worker.findUnique({
      where: { id: workerId },
      select: { status: true },
    });
    if (worker?.status === 'DEACTIVATED') return;

    const allInabilities = await this.prisma.inability.findMany({
      where: { id_worker: workerId },
    });

    const activeInability = allInabilities.find((i) =>
      isInabilityActive(i),
    );

    if (activeInability) {
      return this.prisma.worker.update({
        where: { id: workerId },
        data: {
          status: 'DISABLE',
          dateDisableStart: activeInability.dateDisableStart,
          dateDisableEnd: activeInability.dateDisableEnd,
        },
      });
    }

    const allPermissions = await this.prisma.permission.findMany({
      where: { id_worker: workerId },
    });
    const hasActivePermissions = allPermissions.some((p) =>
      isPermissionActive(p),
    );

    // Asignado a una operación: una incapacidad que no está vigente no lo libera.
    // Con gestión de atención médica abierta sigue sin poder asignarse
    const idleStatus =
      worker?.status === 'ASSIGNED' ? 'ASSIGNED' : await idleWorkerStatus(this.prisma, workerId);

    return this.prisma.worker.update({
      where: { id: workerId },
      data: {
        status: hasActivePermissions ? 'PERMISSION' : idleStatus,
        dateDisableStart: null,
        dateDisableEnd: null,
      },
    });
  }

  /**
   * Verifica si un permiso está vigente considerando fecha + hora EN ZONA COLOMBIA
   * VIGENTE = AHORA (Colombia time) está entre dateDisableStart+timeStart y dateDisableEnd+timeEnd (inclusive)
  //  */
  // private isPermissionActive(permission: any): boolean {
  //   const now = getColombianDateTime(); // NOW en zona Colombia
    
  //   // Extraer YYYY-MM-DD de las fechas
  //   let startY: number, startM: number, startD: number;
  //   let endY: number, endM: number, endD: number;

  //   try {
  //     let startDateStr: string;
  //     if (permission.dateDisableStart instanceof Date) {
  //       startDateStr = permission.dateDisableStart.toISOString().slice(0, 10);
  //     } else {
  //       startDateStr = String(permission.dateDisableStart).slice(0, 10);
  //     }
  //     const startParts = startDateStr.split('-').map(Number);
  //     startY = startParts[0];
  //     startM = startParts[1];
  //     startD = startParts[2];

  //     let endDateStr: string;
  //     if (permission.dateDisableEnd instanceof Date) {
  //       endDateStr = permission.dateDisableEnd.toISOString().slice(0, 10);
  //     } else {
  //       endDateStr = String(permission.dateDisableEnd).slice(0, 10);
  //     }
  //     const endParts = endDateStr.split('-').map(Number);
  //     endY = endParts[0];
  //     endM = endParts[1];
  //     endD = endParts[2];
  //   } catch (err) {
  //     console.error(`[InabilityService] Error parsing permission dates:`, err);
  //     return false;
  //   }

  //   // Construir el datetime de INICIO
  //   const timeStartStr = permission.timeStart || '00:00';
  //   const [hhStart, mmStart] = timeStartStr.split(':').map(Number);
    
  //   const tempStartDateTime = new Date(startY, startM - 1, startD, hhStart, mmStart, 0, 0);
  //   const startDateTime = new Date(
  //     tempStartDateTime.toLocaleString('en-US', { timeZone: 'America/Bogota' }),
  //   );

  //   // Construir el datetime de FIN
  //   const timeEndStr = permission.timeEnd || '23:59';
  //   const [hhEnd, mmEnd] = timeEndStr.split(':').map(Number);
    
  //   const tempEndDateTime = new Date(endY, endM - 1, endD, hhEnd, mmEnd, 59, 999);
  //   const endDateTime = new Date(
  //     tempEndDateTime.toLocaleString('en-US', { timeZone: 'America/Bogota' }),
  //   );

  //   // VIGENTE si: inicio <= ahora <= fin (todos en zona Colombia)
  //   const isActive = startDateTime <= now && now <= endDateTime;
    
  //   return isActive;
  // }

  /**
   * Un trabajador no puede tener dos incapacidades en las mismas fechas (días inclusivos).
   * Una prórroga empieza el día siguiente al fin de la anterior, así que no se cruza.
   */
  private async overlapError(id_worker: number, startDate: Date, endDate: Date, excludeId?: number) {
    // Columnas de solo fecha: se compara por día calendario de Colombia
    const start = toColombianDateOnly(startDate);
    const end = toColombianDateOnly(endDate);
    const overlaps = await this.prisma.inability.findMany({
      where: {
        id_worker,
        ...(excludeId ? { id: { not: excludeId } } : {}),
        dateDisableStart: { lte: end },
        dateDisableEnd: { gte: start },
      },
      select: { id: true, dateDisableStart: true, dateDisableEnd: true },
      orderBy: { dateDisableStart: 'asc' },
    });
    if (!overlaps.length) return null;
    const list = overlaps
      .map((i) => `#${i.id} (${formatColombianISODate(i.dateDisableStart)} to ${formatColombianISODate(i.dateDisableEnd)})`)
      .join(', ');
    return { status: 409, message: `The dates overlap another inability of the worker: ${list}` };
  }

  async create(createInabilityDto: CreateInabilityDto, id_site?: number, userRole: string = 'ADMIN') {
    try {
      const validation = await this.validate.validateAllIds({
        workerIds: [createInabilityDto.id_worker],
      });
      if (validation && 'status' in validation && validation.status === 404) {
        return validation;
      }
      if (!hasAllSites(userRole) && id_site !== undefined) {
        const workerValidation = validation?.existingWorkers?.[0];
        if (workerValidation && workerValidation.id_site !== id_site) {
          return {
            message: 'Not authorized to create inability for this worker',
            status: 409,
          };
        }
      }

    const data = this.normalizeDateFields(createInabilityDto);
    if (toColombianDateOnly(data.dateDisableEnd) < toColombianDateOnly(data.dateDisableStart)) {
      return { status: 409, message: 'dateDisableEnd cannot be before dateDisableStart' };
    }
    const overlap = await this.overlapError(createInabilityDto.id_worker, data.dateDisableStart, data.dateDisableEnd);
    if (overlap) return overlap;

       // Crear la incapacidad
    const response = await this.prisma.inability.create({ data });

    // Sincroniza status + dateDisableStart/dateDisableEnd del worker con la
    // incapacidad vigente AHORA (puede ser esta u otra ya existente)
    try {
      await this.syncWorkerDisableState(createInabilityDto.id_worker);
    } catch (error) {
      console.error(`[InabilityService] CREATE: ERROR al sincronizar worker - ${error}`);
      throw error;
    }

      return response;
    } catch (error) {
      throw new Error(`Error creating inability: ${error}`);
    }
  }

  async findAll(id_site?: number, userRole: string = 'ADMIN', id_subsite?: number | null) {
    try {
      if (!id_site) {
        return { status: 404, message: 'Site not found or not assigned to user' };
      }
      const response = await this.prisma.inability.findMany({
        omit: SENSITIVE_FIELDS,
        where: {
          worker: {
            id_site,
            ...(id_subsite ? { id_subsite } : {}),
          }
        },
        include:{
          worker: {
            select: {
              name: true,
            },
          },
          user: {
            select: {
              name: true,
            },
          },
        }
      });
      return response;
    } catch (error) {
      return { status: 500, message: `Error finding all inabilities: ${error}` };
    }
  }

  async findOne(id: number, id_site?: number, userRole: string = 'ADMIN') {
    try {
      const response = await this.prisma.inability.findUnique({
        omit: SENSITIVE_FIELDS,
        where: { id },
        include: {
          worker: {
            select: {
              name: true,
              id_site: true,
            },
          },
          user: {
            select: {
              name: true,
            },
          },
        },
      });
      if (!response) {
        return { status: 404, message: `Inability with id ${id} not found` };
      }
      
      // Validar que la incapacidad pertenece a esta site (salvo roles con todas las sedes)
      if (!hasAllSites(userRole) && id_site !== undefined && response.worker.id_site !== id_site) {
        return { status: 404, message: `Inability with id ${id} not found in site ${id_site}` };
      }
      
      return response;
    } catch (error) {
      throw new Error(`Error finding inability with id ${id}: ${error}`);
    }
  }

  async findByDni(dni: string, id_site?: number, userRole: string = 'ADMIN') {
    try {
      // Ambos usan el siteId del request
      const response = await this.prisma.inability.findMany({
        omit: SENSITIVE_FIELDS,
        where: {
          worker: {
            dni: dni,
            ...(id_site && { id_site })
          }
        },
        include: {
          worker: {
            select: {
              name: true,
              dni: true,
            },
          },
          user: {
            select: {
              name: true,
            },
          },
        },
        orderBy: {
          dateDisableStart: 'desc',
        },
      });

      if (!response || response.length === 0) {
        return { status: 404, message: `No inabilities found for DNI ${dni}` };
      }
      return response;
    } catch (error) {
      throw new Error(`Error finding inabilities by DNI ${dni}: ${error}`);
    }
  }

  async findByFilters(filters: FilterInabilityDto) {
    try {
      const validation = await this.validate.validateAllIds({
        workerIds: filters.id_worker ? [filters.id_worker] : [],
      })
      if (validation && 'status' in validation && validation.status === 404) {
        return validation;
      }
      const where: any = {};

      if (filters) {
        if (filters.id_worker) {
          where.id_worker = filters.id_worker;
        }
        if (filters.id_site) {
          where.worker = { id_site: filters.id_site };
        }
        if (filters.dni) {
          where.worker = {
            ...where.worker,
            dni: filters.dni
          };
        }
        if (filters.type) {
          where.type = filters.type;
        }
        if (filters.cause) {
          where.cause = filters.cause;
        }

        if (filters.dateDisableEnd || filters.dateDisableStart) {
         if(filters.dateDisableEnd){
          where.dateDisableEnd = filters.dateDisableEnd;
         }
          if(filters.dateDisableStart){
            where.dateDisableStart = filters.dateDisableStart;
          }
        }
      }
      const response = await this.prisma.inability.findMany({
        omit: SENSITIVE_FIELDS,
        where,
        include: {
          worker: {
            select: {
              name: true,
              dni: true,
            },
          },
        },
        orderBy: {
          dateDisableStart: 'desc',
        },
      });

      if (!response || response.length === 0) {
        return { status: 404, message: 'No inabilities found' };
      }
      return response;
    } catch (error) {
      throw new Error(`Error finding inabilities by filters: ${error}`);
    }
  }

  async update(id: number, updateInabilityDto: UpdateInabilityDto, id_site?: number, userRole: string = 'ADMIN') {
    try {
      const validation = await this.findOne(id, id_site, userRole);
      if (validation['status'] != undefined) {
        return validation;
      }
      
      // Las registradas con certificado tienen pagos calculados: se editan por /details, que los recalcula
      if (validation['origin']) {
        return { status: 409, message: `Inability ${id} has a certificate registered: edit it with PATCH /inability/${id}/details` };
      }

      const workerId = validation['id_worker'];
      const data = this.normalizeDateFields(updateInabilityDto);
      if (data.dateDisableStart || data.dateDisableEnd) {
        const start = data.dateDisableStart ?? new Date(validation['dateDisableStart']);
        const end = data.dateDisableEnd ?? new Date(validation['dateDisableEnd']);
        if (toColombianDateOnly(end) < toColombianDateOnly(start)) return { status: 409, message: 'dateDisableEnd cannot be before dateDisableStart' };
        const overlap = await this.overlapError(workerId, start, end, id);
        if (overlap) return overlap;
      }
      const response = await this.prisma.inability.update({ where: { id }, data });

      // Sincroniza status + dateDisableStart/dateDisableEnd del worker con la
      // incapacidad vigente AHORA (puede ser esta u otra ya existente). Si
      // ninguna sigue vigente, limpia las fechas en vez de dejarlas obsoletas.
      try {
        await this.syncWorkerDisableState(workerId);
      } catch (error) {
        console.error(`[InabilityService] UPDATE: ERROR al sincronizar worker - ${error}`);
        throw error;
      }

      return response;
    } catch (error) {
      throw new Error(`Error updating inability with id ${id}: ${error}`);
    }
  }

  async remove(id: number, id_site?: number, userRole: string = 'ADMIN') {
    try {
      const validation = await this.findOne(id, id_site, userRole);
      if (validation['status'] != undefined) {
        return validation;
      }
      
      if (validation['origin'] && !TRACKING_ROLES.includes(userRole)) {
        return { status: 409, message: `Inability ${id} has a certificate registered: only SUPERADMIN, ADMIN and GH can delete it` };
      }
      const blockers = await this.prisma.inability.findUnique({
        where: { id },
        select: {
          documentPath: true,
          recoveryStatus: true,
          _count: { select: { extensions: true, followUps: { where: { type: { not: 'DATA_CHANGE' } } } } },
        },
      });
      if (blockers?.recoveryStatus === 'PAID') {
        return { status: 409, message: `Inability ${id} is paid and cannot be deleted` };
      }
      if (blockers?._count.extensions) {
        return { status: 409, message: `Inability ${id} has extensions registered after it: delete them first` };
      }
      if (blockers?._count.followUps) {
        return { status: 409, message: `Inability ${id} has recovery follow-ups and cannot be deleted` };
      }

      const workerId = validation['id_worker'];
      const response = await this.prisma.inability.delete({
        where: { id },
      });
      if (blockers?.documentPath) await this.storage.remove(blockers.documentPath);

      // Sincroniza status + dateDisableStart/dateDisableEnd del worker: si
      // queda otra incapacidad vigente se toman sus fechas, si no, se
      // limpian (null) en vez de dejar las de la incapacidad ya eliminada.
      try {
        await this.syncWorkerDisableState(workerId);
      } catch (error) {
        console.error(`[InabilityService] REMOVE: ERROR al sincronizar worker - ${error}`);
        throw error;
      }

      return response;
    } catch (error) {
      throw new Error(`Error removing inability with id ${id}: ${error}`);
    }
  }
}
