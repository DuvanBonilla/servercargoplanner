import { Injectable } from '@nestjs/common';
import { TransportAllowance, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CreateTransportAllowanceDto, UpdateTransportAllowanceDto } from './dto/create-transport-allowance.dto';

/** El auxilio mensual se liquida sobre 30 días */
const DAYS_PER_MONTH = 30;

@Injectable()
export class TransportAllowanceService {
  constructor(private readonly prisma: PrismaService) {}

  /** Agrega el valor diario (auxilio que se paga 1 vez al día) */
  private withDaily(wage: TransportAllowance) {
    return { ...wage, dailyValue: wage.value / DAYS_PER_MONTH };
  }

  /**
   * Bloquea la tabla y valida el año ANTES de escribir, para que un año
   * duplicado nunca llegue a la BD (un INSERT fallido consume un id).
   */
  private async findDuplicateYear(tx: Prisma.TransactionClient, year: number, excludeId?: number) {
    await tx.$executeRaw`LOCK TABLE "TransportAllowance" IN SHARE ROW EXCLUSIVE MODE`;
    const existing = await tx.transportAllowance.findFirst({
      where: { year, ...(excludeId ? { NOT: { id: excludeId } } : {}) },
    });
    return existing
      ? { status: 409, message: `Transport allowance for year ${year} already exists` }
      : null;
  }

  async create(dto: CreateTransportAllowanceDto) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const duplicate = await this.findDuplicateYear(tx, dto.year);
        if (duplicate) return duplicate;
        return this.withDaily(await tx.transportAllowance.create({ data: dto }));
      });
    } catch (error) {
      throw new Error(`Error creating transport allowance: ${error}`);
    }
  }

  async findAll() {
    try {
      const wages = await this.prisma.transportAllowance.findMany({ orderBy: { year: 'desc' } });
      return wages.map((w) => this.withDaily(w));
    } catch (error) {
      throw new Error(`Error fetching transport allowances: ${error}`);
    }
  }

  /** Auxilio de transporte de un año */
  async findByYear(year: number) {
    try {
      const wage = await this.prisma.transportAllowance.findUnique({ where: { year } });
      if (!wage) {
        return { status: 404, message: `Transport allowance for year ${year} not found` };
      }
      return this.withDaily(wage);
    } catch (error) {
      throw new Error(`Error fetching transport allowance for year ${year}: ${error}`);
    }
  }

  async update(id: number, dto: UpdateTransportAllowanceDto) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const wage = await tx.transportAllowance.findUnique({ where: { id } });
        if (!wage) {
          return { status: 404, message: `Transport allowance with id ${id} not found` };
        }
        if (dto.year !== undefined && dto.year !== wage.year) {
          const duplicate = await this.findDuplicateYear(tx, dto.year, id);
          if (duplicate) return duplicate;
        }
        return this.withDaily(await tx.transportAllowance.update({ where: { id }, data: dto }));
      });
    } catch (error) {
      throw new Error(`Error updating transport allowance with id ${id}: ${error}`);
    }
  }

  async remove(id: number) {
    try {
      const wage = await this.prisma.transportAllowance.findUnique({ where: { id } });
      if (!wage) {
        return { status: 404, message: `Transport allowance with id ${id} not found` };
      }
      return this.withDaily(await this.prisma.transportAllowance.delete({ where: { id } }));
    } catch (error) {
      throw new Error(`Error removing transport allowance with id ${id}: ${error}`);
    }
  }
}
