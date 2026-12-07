import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CreateActuacionDto } from './dto/create-actuacion.dto';
import {
  AreaJuridica,
  Role,
  EstadoEscrito,
  EstadoExpediente,
  TipoActuacion,
  AuditAction,
} from '@prisma/client';
import {
  assertCanAccessExpediente,
  assertNotArchived,
  buildExpedienteVisibilityWhere,
} from '../cases/expediente-access';

interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface AlertaTermino {
  actuacionId: string;
  expedienteId: string;
  radicado: string;
  tipoCaso: string;
  descripcion: string;
  fechaVencimiento: Date;
  diasRestantes: number;
  nivelAlerta: 'VENCIDO' | 'ALERTA_1_DIA' | 'ALERTA_3_DIAS' | 'ALERTA_7_DIAS' | 'NORMAL';
  pasante?: { id: string; name: string };
  docenteSupervisor?: { id: string; name: string };
}

@Injectable()
export class ProceedingsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  private async getUserScope(user: AuthUser) {
    if (user.role !== Role.DOCENTE_SUPERVISOR) {
      return { id: user.id, role: user.role, areaAsignada: null as AreaJuridica | null };
    }
    const me = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { areaAsignada: true },
    });
    return {
      id: user.id,
      role: user.role,
      areaAsignada: me?.areaAsignada ?? null,
    };
  }

  /**
   * Registro inmutable de actuaciones procesales con soporte adjunto y control RN07 (RF-09)
   */
  async create(dto: CreateActuacionDto, user: AuthUser, ip?: string) {
    const exp = await this.prisma.expediente.findUnique({
      where: { id: dto.expedienteId },
    });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    assertNotArchived(exp, 'registrar actuaciones');

    const scope = await this.getUserScope(user);
    if (user.role === Role.PASANTE && exp.pasanteId !== user.id) {
      throw new ForbiddenException('Solo el pasante asignado puede registrar actuaciones en este expediente.');
    }
    assertCanAccessExpediente(scope, exp);

    if (dto.tipo === TipoActuacion.RADICACION_MEMORIAL) {
      const escritosAprobados = await this.prisma.escritoProcesal.count({
        where: {
          expedienteId: dto.expedienteId,
          estado: EstadoEscrito.APROBADO,
        },
      });
      if (escritosAprobados === 0) {
        throw new BadRequestException(
          'RN07: No se puede registrar una radicación ante autoridades sin un escrito procesal previamente APROBADO por el Docente Supervisor.',
        );
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const actuacion = await tx.actuacionProcesal.create({
        data: {
          expedienteId: dto.expedienteId,
          registradoPorId: user.id,
          tipo: dto.tipo,
          descripcion: dto.descripcion,
          fechaActuacion: dto.fechaActuacion ? new Date(dto.fechaActuacion) : new Date(),
          fechaVencimientoTermino: dto.fechaVencimientoTermino
            ? new Date(dto.fechaVencimientoTermino)
            : null,
          documentoSoporteId: dto.documentoSoporteId,
        },
        include: {
          registradoPor: { select: { id: true, name: true, role: true } },
        },
      });

      if (exp.estado === EstadoExpediente.ASIGNADO) {
        await tx.expediente.update({
          where: { id: exp.id },
          data: { estado: EstadoExpediente.EN_TRAMITE },
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: AuditAction.ACTUACION_REGISTRADA,
          entityType: 'ActuacionProcesal',
          entityId: actuacion.id,
          ipAddress: ip,
          metadata: {
            radicado: exp.radicado,
            tipo: actuacion.tipo,
            vence: actuacion.fechaVencimientoTermino,
          },
        },
      });

      return actuacion;
    });
  }

  /**
   * Timeline de actuaciones de un expediente validando mínimo privilegio y sensibilidad (RN02/RN03)
   */
  async findByExpediente(expedienteId: string, user: AuthUser) {
    const exp = await this.prisma.expediente.findUnique({ where: { id: expedienteId } });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    const scope = await this.getUserScope(user);
    assertCanAccessExpediente(scope, exp, {
      allowAdministrativo: true,
      allowAdminTi: true,
    });

    return this.prisma.actuacionProcesal.findMany({
      where: { expedienteId },
      include: {
        registradoPor: { select: { id: true, name: true, role: true } },
      },
      orderBy: { fechaActuacion: 'desc' },
    });
  }

  /**
   * Motor de Alertas Tempranas de Vencimiento de Términos (7, 3 y 1 día antes) (RF-09, RN02)
   */
  async getAlerts(user: AuthUser): Promise<AlertaTermino[]> {
    const scope = await this.getUserScope(user);
    const visibility = buildExpedienteVisibilityWhere(scope);

    const actuacionesConTermino = await this.prisma.actuacionProcesal.findMany({
      where: {
        fechaVencimientoTermino: { not: null },
        terminoCumplido: false,
        expediente: {
          AND: [
            { estado: { not: EstadoExpediente.ARCHIVADO } },
            visibility,
          ],
        },
      },
      include: {
        expediente: {
          select: {
            id: true,
            radicado: true,
            tipoCaso: true,
            pasante: { select: { id: true, name: true } },
            docenteSupervisor: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { fechaVencimientoTermino: 'asc' },
    });

    const ahora = new Date();

    return actuacionesConTermino.map((act) => {
      const vence = new Date(act.fechaVencimientoTermino!);
      const diffMs = vence.getTime() - ahora.getTime();
      const rawDias = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
      const diasRestantes = Object.is(rawDias, -0) ? 0 : rawDias;

      let nivelAlerta: AlertaTermino['nivelAlerta'] = 'NORMAL';
      if (diffMs < 0) {
        nivelAlerta = 'VENCIDO';
      } else if (diasRestantes <= 1) {
        nivelAlerta = 'ALERTA_1_DIA';
      } else if (diasRestantes <= 3) {
        nivelAlerta = 'ALERTA_3_DIAS';
      } else if (diasRestantes <= 7) {
        nivelAlerta = 'ALERTA_7_DIAS';
      }

      return {
        actuacionId: act.id,
        expedienteId: act.expedienteId,
        radicado: act.expediente.radicado,
        tipoCaso: act.expediente.tipoCaso,
        descripcion: act.descripcion,
        fechaVencimiento: vence,
        diasRestantes,
        nivelAlerta,
        pasante: act.expediente.pasante ?? undefined,
        docenteSupervisor: act.expediente.docenteSupervisor ?? undefined,
      };
    });
  }

  /**
   * Marcar un término como cumplido validando permisos, vigencia del expediente y auditoría
   */
  async completeTerm(id: string, user: AuthUser, ip?: string) {
    const act = await this.prisma.actuacionProcesal.findUnique({
      where: { id },
      include: { expediente: true },
    });
    if (!act) throw new NotFoundException('Actuación no encontrada');

    assertNotArchived(act.expediente, 'marcar términos como cumplidos');

    const scope = await this.getUserScope(user);
    assertCanAccessExpediente(scope, act.expediente);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.actuacionProcesal.update({
        where: { id },
        data: { terminoCumplido: true },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: AuditAction.ACTUACION_REGISTRADA,
          entityType: 'ActuacionProcesal',
          entityId: updated.id,
          ipAddress: ip,
          metadata: {
            evento: 'TERMINO_CUMPLIDO',
            radicado: act.expediente.radicado,
          },
        },
      });

      return updated;
    });
  }
}
