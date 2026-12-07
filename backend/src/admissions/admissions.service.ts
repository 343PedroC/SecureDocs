import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { AreaJuridica, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CreateClienteDto } from './dto/create-cliente.dto';
import {
  buildExpedienteVisibilityWhere,
  esClienteAdmisible,
} from '../cases/expediente-access';

interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

@Injectable()
export class AdmissionsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  /**
   * Calcula el índice de vulnerabilidad socioeconómica conforme a la Ley 2113 de 2021
   */
  calcularIndiceVulnerabilidad(dto: CreateClienteDto): number {
    let indice = 0;

    // Ponderación por estrato
    if (dto.estrato === 1) indice += 0.35;
    else if (dto.estrato === 2) indice += 0.25;
    else if (dto.estrato === 3) indice += 0.15;

    // Ponderación por Sisbén
    if (dto.grupoSisben) {
      const letra = dto.grupoSisben.toUpperCase().charAt(0);
      if (letra === 'A') indice += 0.3; // Pobreza extrema
      else if (letra === 'B') indice += 0.2; // Pobreza moderada
      else if (letra === 'C') indice += 0.1; // Vulnerable
    }

    if (dto.declaracionIndefension) indice += 0.2;
    if (dto.esVictimaViolencia) indice += 0.2;
    if (dto.esMenorEdad) indice += 0.15;

    return Math.min(1.0, Math.round(indice * 100) / 100);
  }

  /**
   * Registra un cliente garantizando consentimiento previo de Hábeas Data (RF-01, RF-02)
   */
  async createClient(dto: CreateClienteDto) {
    if (!dto.consentimientoHabeasData) {
      throw new BadRequestException(
        'El consentimiento de Hábeas Data (Ley 1581) es un requisito obligatorio previo a la captura de datos.',
      );
    }

    const existing = await this.prisma.cliente.findUnique({
      where: { numeroDocumento: dto.numeroDocumento },
    });

    if (existing) {
      throw new ConflictException(
        `Ya existe un cliente registrado con el documento ${dto.numeroDocumento}`,
      );
    }

    const indiceVulnerabilidad = this.calcularIndiceVulnerabilidad(dto);

    const cliente = await this.prisma.cliente.create({
      data: {
        ...dto,
        indiceVulnerabilidad,
        fechaConsentimiento: new Date(),
      },
    });

    const esAdmisible = esClienteAdmisible(dto);

    return {
      cliente,
      esAdmisible,
      mensaje: esAdmisible
        ? 'Usuario admisible para el Consultorio Jurídico (Ley 2113 de 2021)'
        : 'Usuario no cumple criterios de vulnerabilidad económica. Remitir a Defensoría o consultorio privado.',
    };
  }

  /**
   * Busca clientes por cédula o nombre (restringiendo expedientes visibles según RN02/RN03)
   */
  async searchClients(query: string, user?: AuthUser) {
    const trimmed = query?.trim();
    const where = trimmed
      ? {
          OR: [
            { numeroDocumento: { contains: trimmed, mode: 'insensitive' as const } },
            { nombreCompleto: { contains: trimmed, mode: 'insensitive' as const } },
          ],
        }
      : undefined;

    if (user?.role === Role.PASANTE) {
      return this.prisma.cliente.findMany({
        where,
        select: {
          id: true,
          tipoDocumento: true,
          numeroDocumento: true,
          nombreCompleto: true,
          estrato: true,
          grupoSisben: true,
          declaracionIndefension: true,
          indiceVulnerabilidad: true,
          consentimientoHabeasData: true,
          createdAt: true,
        },
        take: 20,
        orderBy: { createdAt: 'desc' },
      });
    }

    return this.prisma.cliente.findMany({
      where,
      take: 20,
      orderBy: { createdAt: 'desc' },
    });
  }

  async getClientById(id: string, user?: AuthUser) {
    let areaAsignada: AreaJuridica | null = null;
    if (user?.role === Role.DOCENTE_SUPERVISOR) {
      const me = await this.prisma.user.findUnique({
        where: { id: user.id },
        select: { areaAsignada: true },
      });
      areaAsignada = me?.areaAsignada ?? null;
    }

    const expedientesWhere = user
      ? buildExpedienteVisibilityWhere(
          { id: user.id, role: user.role, areaAsignada },
          { allowAdministrativoNormal: true, allowAdminTiNormal: true },
        )
      : { id: '__NO_ACCESS__' };

    const cliente = await this.prisma.cliente.findUnique({
      where: { id },
      include: {
        expedientes: {
          where: expedientesWhere,
          select: {
            id: true,
            radicado: true,
            areaJuridica: true,
            tipoCaso: true,
            estado: true,
            fechaApertura: true,
          },
        },
      },
    });

    if (!cliente) throw new NotFoundException('Cliente no encontrado');
    return cliente;
  }
}
