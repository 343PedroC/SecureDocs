import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CreateEscritoDto } from './dto/create-escrito.dto';
import { UpdateEscritoDto } from './dto/update-escrito.dto';
import { ReviewEscritoDto } from './dto/review-escrito.dto';
import {
  AreaJuridica,
  Role,
  EstadoEscrito,
  EstadoExpediente,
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

@Injectable()
export class LegalDraftsService {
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
   * Crea un memorial o escrito procesal en estado inicial BORRADOR (RF-08)
   */
  async create(dto: CreateEscritoDto, author: AuthUser, ip?: string) {
    const exp = await this.prisma.expediente.findUnique({
      where: { id: dto.expedienteId },
    });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    assertNotArchived(exp, 'redactar escritos');

    const scope = await this.getUserScope(author);
    if (author.role === Role.PASANTE && exp.pasanteId !== author.id) {
      throw new ForbiddenException('Solo el pasante asignado puede redactar escritos en este expediente.');
    }
    assertCanAccessExpediente(scope, exp);

    return this.prisma.$transaction(async (tx) => {
      const escrito = await tx.escritoProcesal.create({
        data: {
          expedienteId: dto.expedienteId,
          autorId: author.id,
          titulo: dto.titulo,
          tipo: dto.tipo,
          contenido: dto.contenido,
          estado: EstadoEscrito.BORRADOR,
          version: 1,
        },
        include: {
          autor: { select: { id: true, name: true, role: true } },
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
          actorId: author.id,
          action: AuditAction.ESCRITO_CREADO,
          entityType: 'EscritoProcesal',
          entityId: escrito.id,
          ipAddress: ip,
          metadata: { titulo: escrito.titulo, tipo: escrito.tipo, radicado: exp.radicado },
        },
      });

      return escrito;
    });
  }

  /**
   * Actualiza el contenido del escrito (solo permitido en BORRADOR o RECHAZADO y expediente activo)
   */
  async update(id: string, dto: UpdateEscritoDto, user: AuthUser, ip?: string) {
    const escrito = await this.prisma.escritoProcesal.findUnique({
      where: { id },
      include: { expediente: true },
    });
    if (!escrito) throw new NotFoundException('Escrito no encontrado');

    assertNotArchived(escrito.expediente, 'modificar escritos');

    const scope = await this.getUserScope(user);
    assertCanAccessExpediente(scope, escrito.expediente, {
      allowAdministrativo: true,
      allowAdminTi: true,
    });

    if (escrito.estado === EstadoEscrito.APROBADO) {
      throw new BadRequestException(
        'El escrito ya cuenta con aval docente (APROBADO) y no puede ser modificado.',
      );
    }

    if (escrito.estado === EstadoEscrito.EN_REVISION) {
      throw new BadRequestException(
        'El escrito se encuentra en revisión por el Docente Supervisor y no puede editarse.',
      );
    }

    if (user.role === Role.PASANTE && escrito.autorId !== user.id) {
      throw new ForbiddenException('No tiene permisos para modificar este escrito.');
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.escritoProcesal.update({
        where: { id },
        data: {
          titulo: dto.titulo ?? escrito.titulo,
          contenido: dto.contenido ?? escrito.contenido,
          estado: EstadoEscrito.BORRADOR,
          version: escrito.version + 1,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: AuditAction.ESCRITO_CREADO,
          entityType: 'EscritoProcesal',
          entityId: updated.id,
          ipAddress: ip,
          metadata: {
            evento: 'ESCRITO_ACTUALIZADO',
            radicado: escrito.expediente.radicado,
            version: updated.version,
          },
        },
      });

      return updated;
    });
  }

  /**
   * Someter escrito a revisión formal del Docente Supervisor (RF-08, CUS-06)
   */
  async submitForReview(id: string, user: AuthUser, ip?: string) {
    const escrito = await this.prisma.escritoProcesal.findUnique({
      where: { id },
      include: { expediente: true },
    });
    if (!escrito) throw new NotFoundException('Escrito no encontrado');

    assertNotArchived(escrito.expediente, 'enviar escritos a revisión');

    const scope = await this.getUserScope(user);
    assertCanAccessExpediente(scope, escrito.expediente, {
      allowAdministrativo: true,
      allowAdminTi: true,
    });

    if (user.role === Role.PASANTE && escrito.autorId !== user.id) {
      throw new ForbiddenException('Solo el pasante autor puede enviar este escrito a revisión.');
    }

    if (escrito.estado === EstadoEscrito.APROBADO) {
      throw new BadRequestException('El escrito ya se encuentra aprobado.');
    }
    if (escrito.estado === EstadoEscrito.EN_REVISION) {
      throw new BadRequestException('El escrito ya se encuentra en revisión docente.');
    }
    if (escrito.estado !== EstadoEscrito.BORRADOR && escrito.estado !== EstadoEscrito.RECHAZADO) {
      throw new BadRequestException('Solo se pueden enviar escritos en estado BORRADOR o RECHAZADO.');
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.escritoProcesal.update({
        where: { id },
        data: {
          estado: EstadoEscrito.EN_REVISION,
          fechaEnvioRevision: new Date(),
        },
      });

      if (
        escrito.expediente.estado === EstadoExpediente.ASIGNADO ||
        escrito.expediente.estado === EstadoExpediente.EN_TRAMITE
      ) {
        await tx.expediente.update({
          where: { id: escrito.expedienteId },
          data: { estado: EstadoExpediente.EN_REVISION_DOCENTE },
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: AuditAction.ESCRITO_ENVIADO_REVISION,
          entityType: 'EscritoProcesal',
          entityId: escrito.id,
          ipAddress: ip,
          metadata: { radicado: escrito.expediente.radicado, version: escrito.version },
        },
      });

      return updated;
    });
  }

  /**
   * Docente Supervisor avala o rechaza el escrito con observaciones (CUS-07, RF-08, RF-10)
   */
  async review(id: string, dto: ReviewEscritoDto, supervisor: AuthUser, ip?: string) {
    const escrito = await this.prisma.escritoProcesal.findUnique({
      where: { id },
      include: { expediente: true },
    });
    if (!escrito) throw new NotFoundException('Escrito no encontrado');

    assertNotArchived(escrito.expediente, 'revisar escritos');

    const scope = await this.getUserScope(supervisor);
    assertCanAccessExpediente(scope, escrito.expediente);

    if (escrito.estado !== EstadoEscrito.EN_REVISION) {
      throw new BadRequestException(
        'Solo se pueden revisar escritos que hayan sido enviados a revisión (estado EN_REVISION).',
      );
    }

    const esAprobado = dto.accion === 'APROBAR';
    const nuevoEstado = esAprobado ? EstadoEscrito.APROBADO : EstadoEscrito.RECHAZADO;

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.escritoProcesal.update({
        where: { id },
        data: {
          estado: nuevoEstado,
          observacionesDocente: dto.observacionesDocente,
          revisadoPorId: supervisor.id,
          fechaAprobacion: esAprobado ? new Date() : null,
        },
        include: {
          revisadoPor: { select: { id: true, name: true, role: true } },
        },
      });

      if (escrito.expediente.estado === EstadoExpediente.EN_REVISION_DOCENTE) {
        const restantesEnRevision = await tx.escritoProcesal.count({
          where: {
            expedienteId: escrito.expedienteId,
            estado: EstadoEscrito.EN_REVISION,
          },
        });
        if (restantesEnRevision === 0) {
          await tx.expediente.update({
            where: { id: escrito.expedienteId },
            data: { estado: EstadoExpediente.EN_TRAMITE },
          });
        }
      }

      await tx.auditLog.create({
        data: {
          actorId: supervisor.id,
          action: esAprobado ? AuditAction.ESCRITO_APROBADO : AuditAction.ESCRITO_RECHAZADO,
          entityType: 'EscritoProcesal',
          entityId: escrito.id,
          ipAddress: ip,
          metadata: {
            radicado: escrito.expediente.radicado,
            accion: dto.accion,
            observaciones: dto.observacionesDocente,
          },
        },
      });

      return updated;
    });
  }

  /**
   * Listar escritos de un expediente específico validando mínimo privilegio y sensibilidad (RN02/RN03)
   */
  async findByExpediente(expedienteId: string, user: AuthUser) {
    const exp = await this.prisma.expediente.findUnique({ where: { id: expedienteId } });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    const scope = await this.getUserScope(user);
    assertCanAccessExpediente(scope, exp, {
      allowAdministrativo: true,
      allowAdminTi: true,
    });

    return this.prisma.escritoProcesal.findMany({
      where: { expedienteId },
      include: {
        autor: { select: { id: true, name: true, role: true } },
        revisadoPor: { select: { id: true, name: true, role: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Listar escritos pendientes de revisión para el tablero de supervisión docente (RF-10, RN02)
   */
  async findPendingReview(supervisor: AuthUser) {
    const scope = await this.getUserScope(supervisor);

    return this.prisma.escritoProcesal.findMany({
      where: {
        estado: EstadoEscrito.EN_REVISION,
        expediente: buildExpedienteVisibilityWhere(scope),
      },
      include: {
        expediente: {
          select: {
            id: true,
            radicado: true,
            areaJuridica: true,
            tipoCaso: true,
            sensibilidad: true,
          },
        },
        autor: { select: { id: true, name: true, email: true } },
      },
      orderBy: { fechaEnvioRevision: 'asc' },
    });
  }

  async findOne(id: string, user: AuthUser) {
    const escrito = await this.prisma.escritoProcesal.findUnique({
      where: { id },
      include: {
        expediente: {
          include: {
            cliente: { select: { id: true, nombreCompleto: true, numeroDocumento: true } },
          },
        },
        autor: { select: { id: true, name: true, role: true } },
        revisadoPor: { select: { id: true, name: true, role: true } },
      },
    });

    if (!escrito) throw new NotFoundException('Escrito no encontrado');

    const scope = await this.getUserScope(user);
    assertCanAccessExpediente(scope, escrito.expediente, {
      allowAdministrativo: true,
      allowAdminTi: true,
    });

    return escrito;
  }
}
