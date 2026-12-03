import { COLLECTION_POINTS, RARITIES, type Rarity } from "./rarity.js";

export const MAX_LEVEL = 5;
/** Bonus d'ATK et de DEF par niveau gagné par fusion (+4 %). */
export const LEVEL_BONUS = 0.04;

/** Stats effectives d'un exemplaire : stats figées au tirage × (1 + 4 % par niveau au-delà du 1er). */
export function effectiveStats(atk: number, def: number, level: number): { atk: number; def: number } {
  if (!Number.isInteger(level) || level < 1 || level > MAX_LEVEL) throw new RangeError(`niveau invalide : ${level}`);
  const mult = 1 + LEVEL_BONUS * (level - 1);
  return { atk: Math.round(atk * mult), def: Math.round(def * mult) };
}

export function rarityRank(r: Rarity): number {
  return RARITIES.indexOf(r);
}

export interface CopyRank {
  id: number;
  rarity: Rarity;
  level: number;
  atk: number;
  def: number;
  shiny?: boolean;
}
/**
 * Ordre des exemplaires d'un même article : rareté, brillante, niveau, puis ATK+DEF, le plus ancien
 * (id le plus petit) à égalité. Le meilleur est celui qu'on garde (doublons) et le seul dans lequel on fusionne.
 */
export function isBetterCopy(a: CopyRank, b: CopyRank): boolean {
  const x = [rarityRank(a.rarity), a.shiny ? 1 : 0, a.level, a.atk + a.def];
  const y = [rarityRank(b.rarity), b.shiny ? 1 : 0, b.level, b.atk + b.def];
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return a.id < b.id;
}

/** Exemplaire vu par la fusion en masse. */
export interface FusionCopy extends CopyRank {
  cardId: number;
  /** Peut être consommé : dans les filtres en cours, ni favori, ni brillant, ni épinglé, ni engagé. */
  consumable: boolean;
  /** Engagé dans une vente ou un échange : ne peut pas recevoir de fusion. */
  locked: boolean;
}

export interface FusionPlan {
  cardId: number;
  targetId: number;
  fromLevel: number;
  toLevel: number;
  /** Exemplaires consommés, du plus faible au moins faible. */
  sourceIds: number[];
}

/**
 * Fusion en masse : pour chaque article, les doublons consommables (du plus faible au plus fort) montent
 * le meilleur exemplaire (règle de `isBetterCopy`, comme la fusion à l'unité) jusqu'au niveau maximal.
 * Rien si ce meilleur exemplaire est engagé ou déjà au maximum ; les doublons en trop restent.
 */
export function planFusions(copies: FusionCopy[]): FusionPlan[] {
  const byCard = new Map<number, FusionCopy[]>();
  // Ajout en place : recopier le groupe à chaque exemplaire devient quadratique (70 000 copies d'un article).
  for (const c of copies) {
    const group = byCard.get(c.cardId);
    if (group) group.push(c);
    else byCard.set(c.cardId, [c]);
  }
  const plans: FusionPlan[] = [];
  for (const [cardId, group] of byCard) {
    if (group.length < 2) continue;
    const target = group.reduce((best, c) => (isBetterCopy(c, best) ? c : best));
    const room = MAX_LEVEL - target.level;
    if (target.locked || room <= 0) continue;
    const sources = group
      .filter((c) => c.id !== target.id && c.consumable)
      .sort((a, b) => (isBetterCopy(a, b) ? 1 : -1))
      .slice(0, room);
    if (!sources.length) continue;
    plans.push({
      cardId,
      targetId: target.id,
      fromLevel: target.level,
      toLevel: target.level + sources.length,
      sourceIds: sources.map((c) => c.id),
    });
  }
  return plans.sort((a, b) => a.targetId - b.targetId);
}

/**
 * Score de collection : somme des points de rareté sur les cartes **uniques** (un article compte une fois,
 * à sa meilleure rareté possédée). Récompense la diversité plutôt que les doublons.
 */
export function collectionScore(owned: Iterable<{ cardId: number; rarity: Rarity }>): number {
  const best = new Map<number, Rarity>();
  for (const { cardId, rarity } of owned) {
    const prev = best.get(cardId);
    if (!prev || rarityRank(rarity) > rarityRank(prev)) best.set(cardId, rarity);
  }
  let score = 0;
  for (const r of best.values()) score += COLLECTION_POINTS[r];
  return score;
}

/**
 * Cartes d'un lot comptées par rareté, de la plus commune à la plus rare, raretés absentes omises
 * (fenêtre de confirmation du recyclage).
 */
export function countByRarity(rarities: Iterable<Rarity>): { rarity: Rarity; count: number }[] {
  const counts = new Map<Rarity, number>();
  for (const r of rarities) counts.set(r, (counts.get(r) ?? 0) + 1);
  return RARITIES.filter((r) => counts.has(r)).map((rarity) => ({ rarity, count: counts.get(rarity)! }));
}

/** Seuils proposés au recyclage automatique : jamais au-delà de Super rare (une UR ou une L se garde). */
export const AUTO_RECYCLE_RARITIES = ["C", "PC", "R", "SR"] as const satisfies readonly Rarity[];
export type AutoRecycleRarity = (typeof AUTO_RECYCLE_RARITIES)[number];

/**
 * Recyclage automatique d'un paquet : indices des cartes tirées à recycler, celles dont la rareté est
 * au plus `max`. Avec `keepNew`, un article jamais possédé est gardé (une seule fois s'il sort en double).
 * Une brillante n'est jamais recyclée automatiquement, ni un article de la wishlist (`wished`), doublons
 * compris : `wished` liste les indices ainsi épargnés (pour le signaler au joueur).
 */
export function autoRecyclePicks(
  drawn: readonly { cardId: number; rarity: Rarity; shiny?: boolean }[],
  max: AutoRecycleRarity | null,
  keepNew: boolean,
  ownedBefore: ReadonlySet<number>,
  wishlist: ReadonlySet<number> = new Set(),
): { picks: number[]; wished: number[] } {
  const picks: number[] = [];
  const wished: number[] = [];
  if (!max) return { picks, wished };
  const kept = new Set(ownedBefore);
  drawn.forEach((d, i) => {
    if (d.shiny || rarityRank(d.rarity) > rarityRank(max)) return;
    if (wishlist.has(d.cardId)) {
      kept.add(d.cardId);
      wished.push(i);
      return;
    }
    if (keepNew && !kept.has(d.cardId)) {
      kept.add(d.cardId);
      return;
    }
    picks.push(i);
  });
  return { picks, wished };
}
