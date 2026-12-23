import { Injectable } from '@nestjs/common';
import { CreateTariffDto } from './dto/create-tariff.dto';
import { UpdateTariffDto } from './dto/update-tariff.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { ValidationService } from 'src/common/validation/validation.service';
import { YES_NO } from '@prisma/client';
import {
  applyDueVersions,
  applyTariffUpdate,
  buildVersion,
  closeTariffVersion,
  findRates,
  RateRanges,
  recordTariffVersion,
  removeScheduledRate,
  todayInColombia,
} from 'src/tariff-history/tariff-history.recorder';
import { findVersionForDay } from 'src/tariff-history/tariff-version.resolver';
import { loadRates, validateCurrentEnds } from 'src/tariff-history/tariff-rates';

/** Unit of measure whose tariffs ask for agreed hours (same rule as the web tariff form) */
const AGREED_HOURS_UNIT = 'JORNAL';
/** Agreed hours stored for any unit that does not ask for them */
const DEFAULT_AGREED_HOURS = 1;
/** Holiday factors (paysheet and billing) forced to 1 when the tariff has holiday = NO */
const HOLIDAY_FACTOR_FIELDS = [
  'FOD',
  'FON',
  'FED',
  'FEN',
  'FAC_FOD',
  'FAC_FON',
  'FAC_FED',
  'FAC_FEN',
] as const;
const NO_HOLIDAY_FACTOR = 1;
const INVALID_RANGE = 'The end date of a rate cannot be before its start date';
/** Site whose tariffs get transport allowance = YES by default */
const TRANSPORT_ALLOWANCE_DEFAULT_SITE = 'SANTA MARTA';

@Injectable()
export class TariffService {
  constructor(
    private prisma: PrismaService,
    private validation: ValidationService,
  ) {}

  /** Separates the validity dates (not Tariff columns) from the tariff data */
  private splitRanges<T extends Partial<CreateTariffDto>>(dto: T) {
    const {
      paysheetStartDate,
      paysheetEndDate,
      facturationStartDate,
      facturationEndDate,
      ...data
    } = dto;
    const ranges: RateRanges = {
      paysheet: { start: paysheetStartDate, end: paysheetEndDate },
      facturation: { start: facturationStartDate, end: facturationEndDate },
    };
    const today = todayInColombia();
    const invalid = Object.values(ranges).some(
      ({ start, end }) => end && end < (start ?? today),
    );
    return { data, ranges, invalid };
  }

  private unitUsesAgreedHours(unitName?: string | null): boolean {
    return unitName === AGREED_HOURS_UNIT;
  }

  /** holiday = NO: festive factors do not add any surcharge (all set to 1) */
  private applyNoHolidayFactors(data: Record<string, any>): void {
    for (const field of HOLIDAY_FACTOR_FIELDS) {
      data[field] = NO_HOLIDAY_FACTOR;
    }
  }

  /** Default transport allowance for a new tariff: YES when its cost center belongs to the Santa Marta site */
  private async defaultTransportAllowance(id_costCenter: number): Promise<YES_NO> {
    const costCenter = await this.prisma.costCenter.findUnique({
      where: { id: id_costCenter },
      select: { subSite: { select: { site: { select: { name: true } } } } },
    });
    const siteName = costCenter?.subSite?.site?.name?.trim().toUpperCase();
    return siteName === TRANSPORT_ALLOWANCE_DEFAULT_SITE ? YES_NO.YES : YES_NO.NO;
  }

  async create(createTariffDto: CreateTariffDto) {
    try {
      const validateIds = await this.validation.validateAllIds({
        id_subtask: createTariffDto.id_subtask,
        id_costCenter: createTariffDto.id_costCenter,
        id_unidOfMeasure: createTariffDto.id_unidOfMeasure,
      });
      if (
        validateIds &&
        'status' in validateIds &&
        validateIds.status === 404
      ) {
        return validateIds;
      }
      if (validateIds.subtask.code) {
        createTariffDto.code = validateIds.subtask.code;
      }
      // Agreed hours only apply to JORNAL; any other unit is saved with 1
      if (!this.unitUsesAgreedHours(validateIds.unitOfMeasure?.name)) {
        createTariffDto.agreed_hours = DEFAULT_AGREED_HOURS;
      }
      // Holiday = NO: festive factors stay at 1. YES keeps the values as sent.
      if (createTariffDto.holiday === 'NO') {
        this.applyNoHolidayFactors(createTariffDto);
      }
      // Transport allowance: when not sent, YES for Santa Marta site tariffs, NO otherwise
      if (!createTariffDto.transport_allowance) {
        createTariffDto.transport_allowance = await this.defaultTransportAllowance(
          createTariffDto.id_costCenter,
        );
      }
      const { data, ranges, invalid } = this.splitRanges(createTariffDto);
      if (invalid) {
        return { message: INVALID_RANGE, status: 400 };
      }
      const response = await this.prisma.tariff.create({
        data,
      });
      await recordTariffVersion(this.prisma, response.id, 'CREATE', response.id_user, ranges);
      return response;
    } catch (error) {
      console.error('Error creating tariff:', error);
      if (error.code === 'P2002') {
        const target = error.meta?.target;
        const fieldName = Array.isArray(target) ? target[0] : target;
        return {
          message: `Cost center with ${fieldName} '${createTariffDto[fieldName]}' already exists`,
          status: 409,
        };
      } else if (error.code === 'P2003') {
        return {
          message:
            'Invalid foreign key reference. Please check the related entities.',
          status: 400,
        };
      }
      throw new Error('Error creating tariff');
    }
  }

 async findAll(id_site?: number, id_subsite?: number | null) {
  try {
    let whereClause: any = {};

    if (id_site) {
      if (typeof id_subsite === 'number') {
        // Filtrar por sede y subsede específica
        whereClause = {
          costCenter: {
            id_subsite: id_subsite,
            subSite: {
              id_site: id_site,
            },
          },
        };
      } else {
        // Filtrar solo por sede (todas las subsedes)
        whereClause = {
          costCenter: {
            subSite: {
              id_site: id_site,
            },
          },
        };
      }
    }

    const response = await this.prisma.tariff.findMany({
      where: whereClause,
      include: {
        subTask: {
          include: {
            task: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        costCenter: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        unitOfMeasure: {
          select: {
            id: true,
            name: true,
          },
        },
        facturationUnit: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        id: 'asc',
      },
    });

    if (!response || response.length === 0) {
      return { status: 404, message: 'No tariffs found' };
    }
    return response;
  } catch (error) {
    throw new Error('Error fetching tariffs');
  }
}
  
  async findOne(id: number, id_site?: number) {
    try {
      const response = await this.prisma.tariff.findUnique({
        where: { id, costCenter: { subSite: { id_site } } },
        include: {
          subTask: true,
          costCenter: true,
          unitOfMeasure: true,
        },
      });
      if (!response) {
        return { status: 404, message: 'Tariff not found' };
      }
      return response;
    } catch (error) {
      throw new Error('Error fetching tariff');
    }
  }

  /**
   * Tarifa con los datos que rigen para un servicio que inicia el día indicado,
   * en la misma forma plana que entrega el listado de tarifas.
   */
  async findEffective(id: number, date: string, id_site?: number) {
    const tariff = await this.findOne(id, id_site);
    if (tariff['status'] === 404) {
      return tariff;
    }
    const version = await findVersionForDay(this.prisma, id, date);
    if (!version) {
      return tariff;
    }
    const {
      id: _id, id_tariff, action, valid_from, valid_to, pending, createdAt, id_user,
      status, code, id_subtask, id_costCenter, id_unidOfMeasure, pay_units,
      ...values
    } = version;
    return {
      ...tariff,
      ...values,
      id_unidOfMeasure: id_unidOfMeasure ?? tariff['id_unidOfMeasure'],
    };
  }

  /** Rangos de vigencia de nómina y facturación */
  async findRates(id: number, id_site?: number) {
    const tariff = await this.findOne(id, id_site);
    if (tariff['status'] === 404) {
      return tariff;
    }
    return findRates(this.prisma, id);
  }

  /** Elimina un rango programado que todavía no ha empezado */
  async removeRate(id: number, idRate: number, id_site?: number, userId?: number) {
    const tariff = await this.findOne(id, id_site);
    if (tariff['status'] === 404) {
      return tariff;
    }
    const result = await this.prisma.$transaction(
      (tx) => removeScheduledRate(tx, id, idRate, userId ?? null),
      { timeout: 30000 },
    );
    if (result === 'NOT_FOUND') {
      return { status: 404, message: 'Rate range not found' };
    }
    if (result === 'STARTED') {
      return { status: 400, message: 'Only rate ranges that have not started can be deleted' };
    }
    return { message: 'Rate range deleted' };
  }

  async update(id: number, updateTariffDto: UpdateTariffDto, id_site?: number, userId?: number) {
    try {
      // Un cambio programado que ya venció debe estar aplicado antes de comparar
      await this.prisma.$transaction((tx) => applyDueVersions(tx, id));

      const validateId = await this.findOne(id, id_site);
      if (validateId['status'] === 404) {
        return validateId;
      }
      
      const { paysheetCurrentEndDate, facturationCurrentEndDate, ...tariffDto } = updateTariffDto;
      const currentEnds = { paysheet: paysheetCurrentEndDate, facturation: facturationCurrentEndDate };
      const { data, ranges, invalid } = this.splitRanges(tariffDto);
      if (invalid) {
        return { message: INVALID_RANGE, status: 400 };
      }
      const invalidEnd = validateCurrentEnds(
        await loadRates(this.prisma, id),
        currentEnds,
        todayInColombia(),
      );
      if (invalidEnd) {
        return { message: invalidEnd, status: 400 };
      }
      const dataToUpdate: any = { ...data };
      
      if (updateTariffDto.alternative_paid_service === 'NO') {
        dataToUpdate.id_facturation_unit = null;
      }

      // Agreed hours only apply to JORNAL: when the unit or the hours are
      // edited and the resulting unit is not JORNAL, force the default (1)
      if (
        updateTariffDto.id_unidOfMeasure !== undefined ||
        updateTariffDto.agreed_hours !== undefined
      ) {
        const resultingUnitId =
          updateTariffDto.id_unidOfMeasure ?? validateId['id_unidOfMeasure'];
        const resultingUnit =
          resultingUnitId === validateId['id_unidOfMeasure']
            ? validateId['unitOfMeasure']
            : await this.prisma.unitOfMeasure.findUnique({
                where: { id: resultingUnitId },
                select: { name: true },
              });
        if (!this.unitUsesAgreedHours(resultingUnit?.name)) {
          dataToUpdate.agreed_hours = DEFAULT_AGREED_HOURS;
        }
      }

      // Holiday = NO (sent now or already stored): festive factors stay at 1.
      // YES never rewrites the stored festive factors.
      const resultingHoliday =
        updateTariffDto.holiday ?? validateId['holiday'];
      if (resultingHoliday === 'NO') {
        this.applyNoHolidayFactors(dataToUpdate);
      }

      // Campos actualizar
      const allowedFields = [
        'holiday',
        'holiday_surcharge',
        'transport_allowance',
        'code',
        'id_subtask',
        'id_costCenter',
        'id_unidOfMeasure',
        'id_facturation_unit',
        'paysheet_tariff',
        'facturation_tariff',
        'full_tariff',
        'compensatory',
        'alternative_paid_service',
        'group_tariff',
        'settle_payment',
        'agreed_hours',
        'OD',
        'ON',
        'ED',
        'EN',
        'FOD',
        'FON',
        'FED',
        'FEN',
        'FAC_OD',
        'FAC_ON',
        'FAC_ED',
        'FAC_EN',
        'FAC_FOD',
        'FAC_FON',
        'FAC_FED',
        'FAC_FEN',
        'id_user',
        'status',
        'isSpecial',
      ];

      // Filtrar solo los campos permitidos
      const filteredData = Object.keys(dataToUpdate)
        .filter(key => allowedFields.includes(key))
        .reduce((obj, key) => {
          obj[key] = dataToUpdate[key];
          return obj;
        }, {});

      // La tarifa y su historial se guardan juntos: los cálculos dependen de ambos
      return await this.prisma.$transaction(
        async (tx) => {
          const before = await buildVersion(tx, id);
          await tx.tariff.update({
            where: { id },
            data: filteredData,
          });
          const scheduledDates = await applyTariffUpdate(
            tx,
            id,
            before!,
            ranges,
            userId ?? null,
            currentEnds,
          );
          const response = await tx.tariff.findUnique({ where: { id } });
          return { ...response!, scheduledDates };
        },
        { timeout: 30000 },
      );
    } catch (error) {
      console.error('Error updating tariff:', error);
      throw new Error('Error updating tariff');
    }
  }

  async remove(id: number, id_site?: number) {
    try {
      const validateID = await this.findOne(id, id_site);
      if (validateID['status'] === 404) {
        return validateID;
      }
      const response = await this.prisma.tariff.delete({
        where: { id },
      });
      await closeTariffVersion(this.prisma, id);
      return response;
    } catch (error) {
      console.error('Error removing tariff:', error);
      throw new Error('Error removing tariff');
    }
  }
}
