import { ConflictException, Injectable } from '@nestjs/common';
import { Status, StatusActivation, StatusOperation } from '@prisma/client';
import { CreateSubsiteDto } from './dto/create-subsite.dto';
import { UpdateSubsiteDto } from './dto/update-subsite.dto';
import { PrismaService } from 'src/prisma/prisma.service';

@Injectable()
export class SubsiteService {
  constructor(private prisma: PrismaService) {}
  async create(createSubsiteDto: CreateSubsiteDto) {
    try {
      const response = await this.prisma.subSite.create({
        data: {
          name: createSubsiteDto.name,
          status: createSubsiteDto.status,
          id_site: createSubsiteDto.id_site!,
        },
      });
      return response;
    } catch (error) {
      throw new Error('Error creating subsite');
    }
  }

  async findAll(id_site?: number) {
    try {
      const response = await this.prisma.subSite.findMany({
        where: {
          id_site,
        },
      });
      if (!response || response.length === 0) {
        return { status: 404, message: 'No subsites found' };
      }
      return response;
    } catch (error) {
      throw new Error('Error fetching subsites');
    }
  }

  async findOne(id: number, id_site?: number) {
    try {
      const response = await this.prisma.subSite.findUnique({
        where: { id , id_site},
        include: {
          site: true,
        },
      });
      if (!response) {
        return { status: 404, message: 'Subsite not found' };
      }
      return response;
    } catch (error) {
      throw new Error('Error fetching subsite');
    }
  }

  /**
   * Counts the active records that still depend on a subsite.
   * Historical data (completed/canceled operations, inactive cost centers,
   * deactivated workers) is NOT counted: it keeps its FK and stays readable.
   */
  async getActiveUsage(id: number) {
    const [costCenters, workers, operations] = await Promise.all([
      this.prisma.costCenter.findMany({
        where: { id_subsite: id, status: StatusActivation.ACTIVE },
        select: { id: true, code: true, name: true },
        orderBy: { code: 'asc' },
      }),
      this.prisma.worker.count({
        where: { id_subsite: id, status: { not: Status.DEACTIVATED } },
      }),
      this.prisma.operation.count({
        where: {
          id_subsite: id,
          status: { in: [StatusOperation.PENDING, StatusOperation.INPROGRESS] },
        },
      }),
    ]);
    return { costCenters, workers, operations };
  }

  async update(id: number, updateSubsiteDto: UpdateSubsiteDto, id_site?: number) {
    if (updateSubsiteDto.status === StatusActivation.INACTIVE) {
      const usage = await this.getActiveUsage(id);
      const reasons: string[] = [];
      if (usage.costCenters.length > 0) {
        const codes = usage.costCenters.map((cc) => `${cc.code} - ${cc.name}`).join(', ');
        reasons.push(
          `${usage.costCenters.length} active cost center(s): ${codes}. Edit them to use another subsite or deactivate them`,
        );
      }
      if (usage.workers > 0) {
        reasons.push(`${usage.workers} active worker(s). Move them to another subsite or deactivate them`);
      }
      if (usage.operations > 0) {
        reasons.push(`${usage.operations} pending/in-progress operation(s). Finish or cancel them`);
      }
      if (reasons.length > 0) {
        throw new ConflictException({
          statusCode: 409,
          error: 'SUBSITE_IN_USE',
          message: `La subsite no puede ser desactivada porque aún está en uso: ${reasons.join('; ')}.`,
          usage: {
            costCenters: usage.costCenters,
            workers: usage.workers,
            operations: usage.operations,
          },
        });
      }
    }

    try {
      const response = await this.prisma.subSite.update({
        where: { id, id_site },
        data: {
          ...updateSubsiteDto,
        },
      });
      return response;
    } catch (error) {
      throw new Error('Error updating subsite');
    }
  }

  async remove(id: number, id_site?: number) {
    try {
      const response = await this.prisma.subSite.delete({
        where: { id, id_site },
      });
      return response;
    } catch (error) {
      throw new Error('Error removing subsite');
    }
  }
}
