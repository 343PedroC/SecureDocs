import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CreateCaseDto } from './dto/create-case.dto';
import { AssignCaseDto } from './dto/assign-case.dto';
import {
  RequestCloseCaseDto,
  EndorseCloseCaseDto,
  ApproveCloseCaseDto,
} from './dto/close-case.dto';
import {
  Role,
  AreaJuridica,
  NivelSensibilidad,
  EstadoExpediente,
  AuditAction,
  Prisma,
} from '@prisma/client';
import {
  assertCanAccessExpediente,
  assertNotArchived,
  buildExpedienteVisibilityWhere,
  canAccessExpediente,
  esClienteAdmisible,
  hasNameConflict,
} from './expediente-access';

interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

@Injectable()
export class CasesService {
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
   * Genera el siguiente número de radicado institucional único: CJ-YYYY-XXXX (RF-04)
   * Ordenando numéricamente para soportar >9999 casos por año (L-4).
   */
  private async generateNextRadicado(
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `CJ-${year}-`;

    const existing = await tx.expediente.findMany({
      where: { radicado: { startsWith: prefix } },
      select: { radicado: true },
    });

    let maxNumber = 0;
    for (const item of existing) {
      const parts = item.radicado.split('-');
      if (parts.length === 3) {
        const parsed = parseInt(parts[2], 10);
        if (!isNaN(parsed) && parsed > maxNumber) {
          maxNumber = parsed;
        }
      }
    }

    return `${prefix}${(maxNumber + 1).toString().padStart(4, '0')}`;
  }

  /**
   * Valida docente supervisor y pasante bajo RN01, RN03, RN06 y CUS-05.
   */
  private async validateAssignmentTargets(params: {
    expedienteId?: string;
    areaJuridica: AreaJuridica;
    contraparteNombre?: string | null;
    contraparteDocumento?: string | null;
    docenteSupervisorId?: string;
    pasanteId?: string;
    actorId: string;
    ip?: string;
  }) {
    const now = new Date();

    if (params.docenteSupervisorId) {
      const docente = await this.prisma.user.findUnique({
        where: { id: params.docenteSupervisorId },
      });
      if (!docente) {
        throw new NotFoundException('Docente supervisor no encontrado');
      }
      if (!docente.isActive || (docente.fechaEgreso && docente.fechaEgreso <= now)) {
        throw new BadRequestException(
          'El docente seleccionado no se encuentra activo en el consultorio.',
        );
      }
      if (docente.role !== Role.DOCENTE_SUPERVISOR && docente.role !== Role.DIRECTOR) {
        throw new BadRequestException(
          'El usuario asignado como supervisor debe tener rol DOCENTE_SUPERVISOR o DIRECTOR.',
        );
      }
    }

    if (params.pasanteId) {
      const pasante = await this.prisma.user.findUnique({
        where: { id: params.pasanteId },
        include: {
          expedientesComoPasante: {
            where: {
              ...(params.expedienteId ? { id: { not: params.expedienteId } } : {}),
              estado: { not: EstadoExpediente.ARCHIVADO },
            },
            select: { id: true },
          },
        },
      });

      if (!pasante) throw new NotFoundException('Pasante no encontrado');

      if (!pasante.isActive || (pasante.fechaEgreso && pasante.fechaEgreso <= now)) {
        throw new BadRequestException(
          'El pasante seleccionado no se encuentra activo o ya egresó (RN03).',
        );
      }

      if (pasante.role !== Role.PASANTE) {
        throw new BadRequestException(
          'El usuario asignado como pasante responsable debe tener rol PASANTE.',
        );
      }

      if (!pasante.acuerdoConfidencialidad) {
        throw new BadRequestException(
          'El pasante no puede recibir expedientes sin haber firmado el compromiso de confidencialidad (RN01).',
        );
      }

      if (pasante.areaAsignada && pasante.areaAsignada !== params.areaJuridica) {
        throw new BadRequestException(
          `El pasante pertenece al área ${pasante.areaAsignada} y no corresponde al área ${params.areaJuridica} del caso (CUS-05).`,
        );
      }

      if (pasante.expedientesComoPasante.length >= pasante.maxCasosActivos) {
        throw new BadRequestException(
          `El pasante ${pasante.name} ha alcanzado su límite máximo de ${pasante.maxCasosActivos} casos activos (RN06).`,
        );
      }

      const conflictByDocument = Boolean(
        params.contraparteDocumento &&
          pasante.documentoIdentidad &&
          params.contraparteDocumento.trim() === pasante.documentoIdentidad.trim(),
      );
      const conflictByName = Boolean(
        params.contraparteNombre &&
          hasNameConflict(params.contraparteNombre, pasante.name),
      );

      if (conflictByDocument || conflictByName) {
        await this.audit.log({
          actorId: params.actorId,
          action: AuditAction.CONFLICTO_INTERES_BLOQUEADO,
          entityType: 'Expediente',
          entityId: params.expedienteId,
          ipAddress: params.ip,
          metadata: {
            pasanteId: pasante.id,
            contraparteNombre: params.contraparteNombre,
            contraparteDocumento: params.contraparteDocumento,
            motivo: conflictByDocument ? 'DOCUMENTO_COINCIDENTE' : 'NOMBRE_COINCIDENTE',
          },
        });
        throw new ConflictException(
          'Se detectó un posible conflicto de intereses entre el pasante y la contraparte del caso (RN06).',
        );
      }
    }
  }

  /**
   * Apertura y Radicación de Expediente (CUN-02, CUS-03, RF-04, RN02, RN04)
   */
  async createCase(dto: CreateCaseDto, creator: AuthUser, ip?: string) {
    const cliente = await this.prisma.cliente.findUnique({
      where: { id: dto.clienteId },
    });
    if (!cliente) throw new NotFoundException('Cliente no encontrado');

    if (!cliente.consentimientoHabeasData) {
      throw new BadRequestException(
        'El cliente no cuenta con consentimiento de Hábeas Data registrado (RN02).',
      );
    }

    if (!esClienteAdmisible(cliente)) {
      throw new BadRequestException(
        'El cliente no cumple los criterios socioeconómicos de admisibilidad gratuita (Ley 2113 / RN04).',
      );
    }

    if (dto.docenteSupervisorId || dto.pasanteId) {
      await this.validateAssignmentTargets({
        areaJuridica: dto.areaJuridica,
        contraparteNombre: dto.contraparteNombre,
        contraparteDocumento: dto.contraparteDocumento,
        docenteSupervisorId: dto.docenteSupervisorId,
        pasanteId: dto.pasanteId,
        actorId: creator.id,
        ip,
      });
    }

    const esSensible = cliente.esMenorEdad || cliente.esVictimaViolencia;
    const sensibilidad = esSensible
      ? NivelSensibilidad.MAXIMA_SENSIBILIDAD
      : NivelSensibilidad.NORMAL;

    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const radicado = await this.generateNextRadicado(tx);

          const nuevoExpediente = await tx.expediente.create({
            data: {
              radicado,
              areaJuridica: dto.areaJuridica,
              tipoCaso: dto.tipoCaso,
              hechos: dto.hechos,
              pretensiones: dto.pretensiones,
              sensibilidad,
              contraparteNombre: dto.contraparteNombre,
              contraparteDocumento: dto.contraparteDocumento,
              clienteId: dto.clienteId,
              docenteSupervisorId: dto.docenteSupervisorId,
              pasanteId: dto.pasanteId,
              creadoPorId: creator.id,
              estado: dto.pasanteId ? EstadoExpediente.ASIGNADO : EstadoExpediente.ADMITIDO,
              fechaAsignacion: dto.pasanteId ? new Date() : null,
            },
            include: {
              cliente: true,
              docenteSupervisor: { select: { id: true, name: true, email: true } },
              pasante: { select: { id: true, name: true, email: true } },
            },
          });

          await tx.auditLog.create({
            data: {
              actorId: creator.id,
              action: AuditAction.EXPEDIENTE_CREADO,
              entityType: 'Expediente',
              entityId: nuevoExpediente.id,
              ipAddress: ip,
              metadata: {
                radicado: nuevoExpediente.radicado,
                areaJuridica: nuevoExpediente.areaJuridica,
                sensibilidad: nuevoExpediente.sensibilidad,
              },
            },
          });

          return nuevoExpediente;
        });
      } catch (err) {
        const isUniqueCollision =
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: string }).code === 'P2002';
        if (!isUniqueCollision || attempt === maxRetries) {
          throw err;
        }
      }
    }
  }

  /**
   * Listar expedientes con Principio de Mínimo Privilegio y Máxima Sensibilidad (RN02 / RN03 / RF-07)
   */
  async findAll(user: AuthUser, query?: { area?: string; estado?: string; search?: string }) {
    const scope = await this.getUserScope(user);
    const andFilters: Prisma.ExpedienteWhereInput[] = [
      buildExpedienteVisibilityWhere(scope, { allowAdministrativoNormal: true }),
    ];

    if (query?.area) {
      andFilters.push({ areaJuridica: query.area as AreaJuridica });
    }
    if (query?.estado) {
      andFilters.push({ estado: query.estado as EstadoExpediente });
    }
    if (query?.search?.trim()) {
      const term = query.search.trim();
      andFilters.push({
        OR: [
          { radicado: { contains: term, mode: 'insensitive' } },
          { tipoCaso: { contains: term, mode: 'insensitive' } },
          { cliente: { nombreCompleto: { contains: term, mode: 'insensitive' } } },
        ],
      });
    }

    return this.prisma.expediente.findMany({
      where: { AND: andFilters },
      include: {
        cliente: {
          select: {
            id: true,
            nombreCompleto: true,
            numeroDocumento: true,
            telefono: true,
            estrato: true,
          },
        },
        docenteSupervisor: {
          select: { id: true, name: true, email: true },
        },
        pasante: {
          select: { id: true, name: true, email: true },
        },
        _count: {
          select: {
            documentos: true,
            escritos: true,
            actuaciones: true,
          },
        },
      },
      orderBy: { fechaApertura: 'desc' },
    });
  }

  /**
   * Lista docentes supervisores, directores y pasantes activos disponibles para asignación
   */
  async getAssignableUsers() {
    const now = new Date();
    return this.prisma.user.findMany({
      where: {
        isActive: true,
        OR: [{ fechaEgreso: null }, { fechaEgreso: { gt: now } }],
        role: {
          in: [Role.DIRECTOR, Role.DOCENTE_SUPERVISOR, Role.PASANTE],
        },
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        areaAsignada: true,
      },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Obtener detalle completo de un expediente verificando RN02 y RN03
   */
  async findOne(id: string, user: AuthUser, ip?: string) {
    const exp = await this.prisma.expediente.findUnique({
      where: { id },
      include: {
        cliente: true,
        docenteSupervisor: { select: { id: true, name: true, email: true } },
        pasante: { select: { id: true, name: true, email: true } },
        documentos: {
          select: {
            id: true,
            originalName: true,
            mimeType: true,
            size: true,
            sha256: true,
            tipoDocumental: true,
            createdAt: true,
          },
        },
        escritos: {
          orderBy: { createdAt: 'desc' },
          include: {
            autor: { select: { id: true, name: true } },
            revisadoPor: { select: { id: true, name: true } },
          },
        },
        actuaciones: {
          orderBy: { fechaActuacion: 'desc' },
          include: {
            registradoPor: { select: { id: true, name: true } },
          },
        },
        solicitudCierre: true,
      },
    });

    if (!exp) throw new NotFoundException('Expediente no encontrado');

    const scope = await this.getUserScope(user);
    if (!canAccessExpediente(scope, exp, { allowAdministrativo: true })) {
      await this.audit.log({
        actorId: user.id,
        action: AuditAction.DOCUMENT_ACCESS_DENIED,
        entityType: 'Expediente',
        entityId: exp.id,
        ipAddress: ip,
        metadata: { sensibilidad: exp.sensibilidad, radicado: exp.radicado },
      });
      assertCanAccessExpediente(scope, exp, { allowAdministrativo: true });
    }

    if (user.role === Role.ADMINISTRATIVO) {
      return {
        ...exp,
        escritos: [],
        actuaciones: [],
      };
    }

    return exp;
  }

  /**
   * Asignar o reasignar caso a pasante y/o docente con validación de conflicto y carga (RF-06, RN01, RN06)
   */
  async assignCase(id: string, dto: AssignCaseDto, actor: AuthUser, ip?: string) {
    const exp = await this.prisma.expediente.findUnique({
      where: { id },
      include: { cliente: true },
    });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    assertNotArchived(exp, 'asignar o reasignar este expediente');

    const scope = await this.getUserScope(actor);
    assertCanAccessExpediente(scope, exp);

    await this.validateAssignmentTargets({
      expedienteId: exp.id,
      areaJuridica: exp.areaJuridica,
      contraparteNombre: exp.contraparteNombre,
      contraparteDocumento: exp.contraparteDocumento,
      docenteSupervisorId: dto.docenteSupervisorId,
      pasanteId: dto.pasanteId,
      actorId: actor.id,
      ip,
    });

    const isReasignacion = Boolean(exp.pasanteId || exp.docenteSupervisorId);
    const nextEstado =
      exp.estado === EstadoExpediente.ADMITIDO && dto.pasanteId
        ? EstadoExpediente.ASIGNADO
        : exp.estado;

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.expediente.update({
        where: { id },
        data: {
          docenteSupervisorId: dto.docenteSupervisorId ?? exp.docenteSupervisorId,
          pasanteId: dto.pasanteId ?? exp.pasanteId,
          estado: nextEstado,
          fechaAsignacion: new Date(),
        },
        include: {
          docenteSupervisor: { select: { id: true, name: true, email: true } },
          pasante: { select: { id: true, name: true, email: true } },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: isReasignacion
            ? AuditAction.EXPEDIENTE_REASIGNADO
            : AuditAction.EXPEDIENTE_ASIGNADO,
          entityType: 'Expediente',
          entityId: exp.id,
          ipAddress: ip,
          metadata: {
            radicado: exp.radicado,
            docenteId: updated.docenteSupervisorId,
            pasanteId: updated.pasanteId,
          },
        },
      });

      return updated;
    });
  }

  /**
   * CUN-04 / CUS-10: Pasante asignado (o supervisor/director) solicita cierre formal
   */
  async requestClose(id: string, dto: RequestCloseCaseDto, user: AuthUser, ip?: string) {
    const exp = await this.prisma.expediente.findUnique({ where: { id } });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    assertNotArchived(exp, 'solicitar el cierre');

    const scope = await this.getUserScope(user);
    if (user.role === Role.PASANTE && exp.pasanteId !== user.id) {
      throw new ForbiddenException('Solo el pasante asignado puede solicitar el cierre de este expediente.');
    }
    assertCanAccessExpediente(scope, exp);

    const terminosPendientes = await this.prisma.actuacionProcesal.count({
      where: {
        expedienteId: id,
        fechaVencimientoTermino: { not: null },
        terminoCumplido: false,
      },
    });
    if (terminosPendientes > 0) {
      throw new BadRequestException(
        'CUS-10: No se puede solicitar el cierre mientras existan términos procesales pendientes de cumplimiento.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.solicitudCierre.upsert({
        where: { expedienteId: id },
        update: {
          informeFinalPasante: dto.informeFinalPasante,
          fechaSolicitud: new Date(),
          avalDocente: false,
          observacionesDocente: null,
          aprobacionDirector: false,
          observacionesDirector: null,
          devolucionOriginalesUsuario: false,
          fechaAprobacion: null,
        },
        create: {
          expedienteId: id,
          informeFinalPasante: dto.informeFinalPasante,
        },
      });

      const updated = await tx.expediente.update({
        where: { id },
        data: {
          estado: EstadoExpediente.PENDIENTE_CIERRE,
          motivoCierre: dto.motivoCierre,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: AuditAction.CIERRE_EXPEDIENTE_SOLICITADO,
          entityType: 'Expediente',
          entityId: exp.id,
          ipAddress: ip,
          metadata: { radicado: exp.radicado, motivo: dto.motivoCierre },
        },
      });

      return updated;
    });
  }

  /**
   * CUN-04 / CUS-10: Docente Supervisor avala informe de cierre
   */
  async endorseClose(id: string, dto: EndorseCloseCaseDto, user: AuthUser, ip?: string) {
    const exp = await this.prisma.expediente.findUnique({
      where: { id },
      include: { solicitudCierre: true },
    });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    assertNotArchived(exp, 'avalar el cierre');

    if (exp.estado !== EstadoExpediente.PENDIENTE_CIERRE || !exp.solicitudCierre) {
      throw new BadRequestException(
        'El expediente no se encuentra en estado PENDIENTE_CIERRE con una solicitud activa.',
      );
    }

    const scope = await this.getUserScope(user);
    assertCanAccessExpediente(scope, exp);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.solicitudCierre.update({
        where: { expedienteId: id },
        data: {
          avalDocente: true,
          observacionesDocente: dto.observacionesDocente,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: AuditAction.CIERRE_EXPEDIENTE_SOLICITADO,
          entityType: 'SolicitudCierre',
          entityId: updated.id,
          ipAddress: ip,
          metadata: {
            fase: 'AVAL_DOCENTE',
            radicado: exp.radicado,
            observacionesDocente: dto.observacionesDocente,
          },
        },
      });

      return updated;
    });
  }

  /**
   * CUN-04 / CUS-10 / RN10: Director aprueba formalmente el cierre y archiva el expediente
   */
  async approveClose(id: string, dto: ApproveCloseCaseDto, user: AuthUser, ip?: string) {
    const exp = await this.prisma.expediente.findUnique({
      where: { id },
      include: { solicitudCierre: true },
    });
    if (!exp) throw new NotFoundException('Expediente no encontrado');

    assertNotArchived(exp, 'aprobar el cierre');

    if (exp.estado !== EstadoExpediente.PENDIENTE_CIERRE) {
      throw new BadRequestException(
        'El expediente debe estar en estado PENDIENTE_CIERRE para aprobar su archivo.',
      );
    }

    if (!exp.solicitudCierre?.avalDocente) {
      throw new BadRequestException(
        'El cierre requiere el aval previo del Docente Supervisor del área.',
      );
    }

    if (!dto.devolucionOriginalesUsuario) {
      throw new BadRequestException(
        'Ley 594 de 2000 (CUS-10): Debe confirmar la devolución de documentos originales al usuario antes de archivar.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.solicitudCierre.update({
        where: { expedienteId: id },
        data: {
          aprobacionDirector: true,
          observacionesDirector: dto.observacionesDirector,
          devolucionOriginalesUsuario: dto.devolucionOriginalesUsuario,
          fechaAprobacion: new Date(),
        },
      });

      const cerrado = await tx.expediente.update({
        where: { id },
        data: {
          estado: EstadoExpediente.ARCHIVADO,
          fechaCierre: new Date(),
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: AuditAction.EXPEDIENTE_ARCHIVADO,
          entityType: 'Expediente',
          entityId: exp.id,
          ipAddress: ip,
          metadata: {
            radicado: exp.radicado,
            archivadoPor: user.email,
            devolucionOriginalesUsuario: dto.devolucionOriginalesUsuario,
          },
        },
      });

      return cerrado;
    });
  }
}
