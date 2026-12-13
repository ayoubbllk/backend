import { v7 as uuidv7, validate, version } from 'uuid';

/**
 * Identifiant UUIDv7 généré par l'application : l'identifiant d'un document est
 * connu avant l'insertion (y compris hors ligne), et l'ordre temporel garde les
 * index B-tree compacts.
 */
export function newId(): string {
  return uuidv7();
}

export function isUuid(value: string): boolean {
  return validate(value);
}

export function isUuidV7(value: string): boolean {
  return validate(value) && version(value) === 7;
}
