// ---------------------------------------------------------------------------
// Rotation automatique : quand il n'y a pas assez de nouveaux boosters à thème
// (ou de nouvelles caisses) en vente, d'anciens reviennent pour deux semaines, pour qu'il y en ait toujours
// deux. Un nouveau qui arrive pendant une rotation retire tout de suite les anciens en trop (choix de Palawi).
// ---------------------------------------------------------------------------

/** Boosters à thème (ou collections de caisses) toujours en vente. */
export const ROTATION_SLOTS = 2;

/** Durée d'une rotation : elle se termine un lundi 23 h 59, heure de Paris (comme les caisses de la semaine). */
export const ROTATION_DAYS = 14;

/**
 * Anciens à remettre en vente (`start`) et rotations à arrêter (`stop`), d'après le nombre de nouveaux en
 * vente (`fresh`) et d'anciens déjà en rotation (`rotated`).
 */
export function rotationPlan(fresh: number, rotated: number): { start: number; stop: number } {
  const slots = Math.max(0, ROTATION_SLOTS - fresh);
  return { start: Math.max(0, slots - rotated), stop: Math.max(0, rotated - slots) };
}
