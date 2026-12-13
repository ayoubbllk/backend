/** Motif ILIKE « contient » à partir d'une saisie utilisateur : jokers LIKE échappés. */
export function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
