import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  AreaJuridica,
  EstadoExpediente,
  NivelSensibilidad,
  Prisma,
  Role,
} from '@prisma/client';

export interface AccessActor {
  id: string;
  role: Role;
  areaAsignada?: AreaJuridica | null;
}

export interface ExpedienteAccessTarget {
  id?: string;
  radicado?: string;
  areaJuridica: AreaJuridica;
  sensibilidad: NivelSensibilidad;
  estado?: EstadoExpediente;
  docenteSupervisorId?: string | null;
  pasanteId?: string | null;
}

export interface AdmissibilityInput {
  estrato: number;
  grupoSisben?: string | null;
  declaracionIndefension: boolean;
  esVictimaViolencia?: boolean | null;
  esMenorEdad?: boolean | null;
}

export interface AccessPolicyOptions {
  allowAdministrativo?: boolean;
  allowAdminTi?: boolean;
}

/**
 * Regla RN04 / Ley 2113 de 2021:
 * Determina si el solicitante cumple criterios de admisibilidad gratuita:
 * estrato <= 3, grupo Sisbén A/B, declaración de indefensión o protección especial (víctima / NNA).
 */
export function esClienteAdmisible(cliente: AdmissibilityInput): boolean {
  const sisbenLetra = cliente.grupoSisben?.trim().toUpperCase().charAt(0) ?? '';
  const sisbenApto = sisbenLetra === 'A' || sisbenLetra === 'B';

  return Boolean(
    cliente.estrato <= 3 ||
      sisbenApto ||
      cliente.declaracionIndefension ||
      cliente.esVictimaViolencia ||
      cliente.esMenorEdad,
  );
}

/**
 * Normaliza nombres propios eliminando tildes, signos y múltiples espacios
 * para mejorar la detección de conflictos de interés (RN06).
 */
export function normalizePersonText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function hasNameConflict(contraparteNombre: string, pasanteNombre: string): boolean {
  const contraparte = normalizePersonText(contraparteNombre);
  const pasante = normalizePersonText(pasanteNombre);
  if (!contraparte || !pasante) return false;

  if (contraparte.includes(pasante) || pasante.includes(contraparte)) {
    return true;
  }

  const pasanteTokens = pasante.split(' ').filter((t) => t.length >= 3);
  const contraparteTokens = new Set(contraparte.split(' ').filter((t) => t.length >= 3));
  if (pasanteTokens.length >= 2) {
    const matches = pasanteTokens.filter((t) => contraparteTokens.has(t));
    if (matches.length >= 2) return true;
  }

  return false;
}

/**
 * Reglas RN02 / RN03 (Principio de Mínimo Privilegio y Máxima Sensibilidad):
 * - DIRECTOR accede a todos los expedientes.
 * - En MAXIMA_SENSIBILIDAD (NNA o víctimas de violencia): acceso restringido al Director,
 *   al Docente Supervisor asignado y al Pasante titular asignado (decisión #1).
 * - En sensibilidad NORMAL: PASANTE asignado, DOCENTE_SUPERVISOR asignado o del área,
 *   ADMINISTRATIVO (lectura/custodia cuando allowAdministrativo) y ADMIN_TI (lectura cuando allowAdminTi).
 */
export function canAccessExpediente(
  user: AccessActor,
  exp: ExpedienteAccessTarget,
  options: AccessPolicyOptions = {},
): boolean {
  if (user.role === Role.DIRECTOR) return true;
  if (user.role === Role.CLIENTE) return false;

  if (exp.sensibilidad === NivelSensibilidad.MAXIMA_SENSIBILIDAD) {
    if (user.role === Role.DOCENTE_SUPERVISOR) {
      return exp.docenteSupervisorId === user.id;
    }
    if (user.role === Role.PASANTE) {
      return exp.pasanteId === user.id;
    }
    return false;
  }

  switch (user.role) {
    case Role.PASANTE:
      return exp.pasanteId === user.id;
    case Role.DOCENTE_SUPERVISOR:
      return (
        exp.docenteSupervisorId === user.id ||
        Boolean(user.areaAsignada && user.areaAsignada === exp.areaJuridica)
      );
    case Role.ADMINISTRATIVO:
      return options.allowAdministrativo ?? false;
    case Role.ADMIN_TI:
      return options.allowAdminTi ?? false;
    default:
      return false;
  }
}

export function assertCanAccessExpediente(
  user: AccessActor,
  exp: ExpedienteAccessTarget,
  options: AccessPolicyOptions & { message?: string } = {},
): void {
  if (!canAccessExpediente(user, exp, options)) {
    throw new ForbiddenException(
      options.message ??
        (exp.sensibilidad === NivelSensibilidad.MAXIMA_SENSIBILIDAD
          ? 'Acceso denegado: expediente clasificado como Máxima Sensibilidad (RN02).'
          : 'No tiene permiso para acceder a este expediente (RN03).'),
    );
  }
}

export function buildExpedienteVisibilityWhere(
  user: AccessActor,
  options: { allowAdministrativoNormal?: boolean; allowAdminTiNormal?: boolean } = {},
): Prisma.ExpedienteWhereInput {
  if (user.role === Role.DIRECTOR) {
    return {};
  }
  if (user.role === Role.PASANTE) {
    return { pasanteId: user.id };
  }
  if (user.role === Role.DOCENTE_SUPERVISOR) {
    const areaCondition: Prisma.ExpedienteWhereInput[] = user.areaAsignada
      ? [
          {
            areaJuridica: user.areaAsignada,
            sensibilidad: { not: NivelSensibilidad.MAXIMA_SENSIBILIDAD },
          },
        ]
      : [];
    return {
      OR: [{ docenteSupervisorId: user.id }, ...areaCondition],
    };
  }
  if (
    (user.role === Role.ADMINISTRATIVO && options.allowAdministrativoNormal) ||
    (user.role === Role.ADMIN_TI && options.allowAdminTiNormal)
  ) {
    return {
      sensibilidad: { not: NivelSensibilidad.MAXIMA_SENSIBILIDAD },
    };
  }
  return { id: '__NO_ACCESS__' };
}

export function assertNotArchived(
  exp: { estado: EstadoExpediente },
  actionLabel = 'modificar este expediente',
): void {
  if (exp.estado === EstadoExpediente.ARCHIVADO) {
    throw new BadRequestException(
      `RN10: No se puede ${actionLabel} porque el expediente está ARCHIVADO (inmutable).`,
    );
  }
}
