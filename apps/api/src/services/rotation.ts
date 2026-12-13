import { inArray, schema, sql } from "@palacards/db";
import {
  CASE_CONTENT,
  CASE_TIERS,
  RARITIES,
  ROTATION_DAYS,
  rotationPlan,
  type CaseTier,
  type Rarity,
} from "@palacards/game";
import type { Ctx } from "../context.js";
import { activeSeason, type DbOrTx } from "./players.js";
import { THEME_MIN_CARDS } from "./themes.js";

export const ROTATION_JOB = "offers-rotation";

/** Clé du verrou consultatif : deux passages simultanés (job relancé, redémarrage) ne se chevauchent pas. */
const ROTATION_LOCK = 7_302;

type Log = Ctx["log"];

/** Collections déjà signalées comme sautées : le job tourne chaque minute, un seul avertissement suffit. */
const skippedWarned = new Set<string>();

/**
 * Rotation automatique des boosters à thème et des caisses (règle dans `packages/game/src/rotation.ts`),
 * lancée chaque minute : idempotente, elle ne change rien tant que la vente en cours suit la règle. Boosters
 * et caisses dans deux transactions : une erreur sur l'un ne bloque pas l'autre.
 */
export async function rotateOffers(ctx: Ctx) {
  const now = ctx.now();
  let failure: unknown = null;
  for (const rotate of [rotateThemes, rotateCases]) {
    try {
      await ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${ROTATION_LOCK})`);
        await rotate(tx, now, ctx.log);
      });
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure) throw failure;
}

/**
 * Fin d'une nouvelle rotation : le premier lundi 23 h 59 (heure de Paris) au moins `ROTATION_DAYS - 7` jours
 * après maintenant, soit 7 à 14 jours la première fois, puis deux semaines quand chaque rotation enchaîne la
 * précédente à sa fin.
 */
export async function windowEnd(db: DbOrTx, now: Date): Promise<Date> {
  const [row] = await db.execute<{ ends_at: Date }>(sql`
    select (case when b.monday > b.local then b.monday else b.monday + interval '7 days' end)
             at time zone 'Europe/Paris' as ends_at
    from (
      select a.local, date_trunc('week', a.local) + interval '23 hours 59 minutes' as monday
      from (
        -- Jours ajoutés à l'heure de Paris : en UTC, un changement d'heure décalerait la fin d'une semaine.
        select (${now.toISOString()}::timestamptz at time zone 'Europe/Paris')
                 + make_interval(days => ${ROTATION_DAYS - 7}) as local
      ) a
    ) b
  `);
  return new Date(row!.ends_at);
}

/** Fin des anciens déjà en rotation (ils repartent ensemble), sinon une nouvelle fenêtre. */
async function rotationEnd(db: DbOrTx, now: Date, running: { ends_at: Date }[]): Promise<Date> {
  if (!running.length) return windowEnd(db, now);
  return new Date(Math.min(...running.map((r) => new Date(r.ends_at).getTime())));
}

/**
 * Boosters à thème : un ancien revient en vente sur sa propre ligne (nouvelles dates, `rerun`), ce qui garde
 * tel quel l'achat, l'index de tirage (recalculé seul dans une autre saison), les roues et la pastille du menu.
 */
export async function rotateThemes(db: DbOrTx, now: Date, log: Log) {
  const at = now.toISOString();
  const onSale = await db.execute<{ id: string; rerun: boolean; ends_at: Date }>(sql`
    select id, rerun, ends_at from themes
    where starts_at <= ${at}::timestamptz and ends_at > ${at}::timestamptz
    order by starts_at desc, id desc
  `);
  const rotated = onSale.filter((t) => t.rerun);
  const plan = rotationPlan(onSale.length - rotated.length, rotated.length);

  if (plan.stop) {
    const ids = rotated.slice(0, plan.stop).map((t) => Number(t.id));
    await db
      .update(schema.themes)
      .set({ endsAt: sql`greatest(${schema.themes.startsAt} + interval '1 second', ${at}::timestamptz)` })
      .where(inArray(schema.themes.id, ids));
    log.info({ themes: ids }, "rotation : anciens boosters retirés (nouveaux en vente)");
  }
  if (!plan.start) return;

  // Ni en vente ni à venir : les moins récemment vendus d'abord, pour que chacun revienne à son tour.
  const picked = await db.execute<{ id: string }>(sql`
    select id from themes
    where ends_at <= ${at}::timestamptz and card_count >= ${THEME_MIN_CARDS}
    order by ends_at, id
    limit ${plan.start}
  `);
  if (!picked.length) return;
  const ids = picked.map((t) => Number(t.id));
  const endsAt = await rotationEnd(db, now, rotated);
  await db.update(schema.themes).set({ startsAt: now, endsAt, rerun: true }).where(inArray(schema.themes.id, ids));
  log.info({ themes: ids, endsAt }, "rotation : anciens boosters remis en vente");
}

type RankedCard = { id: string; rarity: Rarity; views_12m: string; n: string };

/**
 * Contenu des quatre niveaux d'une ancienne collection, recalculé sur les cartes de la saison active : les
 * plus lues de chaque rareté selon `CASE_CONTENT`, parmi toutes les cartes que la collection a déjà
 * contenues (comme l'atelier, `tools/themes/palacards_themes/cases.py`). Null si un niveau perd une rareté.
 */
async function collectionContent(db: DbOrTx, collection: string, season: number) {
  const cards = await db.execute<RankedCard>(sql`
    select c.id, c.rarity, c.views_12m,
           row_number() over (partition by c.rarity order by c.views_12m desc, c.id) as n
    from cards c
    where c.season = ${season}
      and c.id in (select cc.card_id from case_cards cc join cases k on k.id = cc.case_id
                   where k.collection = ${collection})
  `);
  const rank = (r: Rarity) => RARITIES.indexOf(r);
  const out = new Map<CaseTier, RankedCard[]>();
  for (const tier of CASE_TIERS) {
    const wanted = Object.entries(CASE_CONTENT[tier]) as [Rarity, number][];
    const content = cards.filter((c) => wanted.some(([r, max]) => c.rarity === r && Number(c.n) <= max));
    // Chaque rareté qu'une issue du niveau peut donner doit avoir au moins une carte.
    if (wanted.some(([r]) => !content.some((c) => c.rarity === r))) return null;
    content.sort(
      (a, b) =>
        rank(b.rarity) - rank(a.rarity) || Number(b.views_12m) - Number(a.views_12m) || Number(a.id) - Number(b.id),
    );
    out.set(tier, content);
  }
  return out;
}

/** Caisses : même règle, comptée en collections (chacune en quatre niveaux) de la saison active. */
export async function rotateCases(db: DbOrTx, now: Date, log: Log) {
  const at = now.toISOString();
  const season = await activeSeason(db);
  const onSale = await db.execute<{ collection: string; rerun: boolean; ends_at: Date }>(sql`
    select collection, bool_and(rerun) as rerun, min(ends_at) as ends_at from cases
    where season = ${season} and starts_at <= ${at}::timestamptz and ends_at > ${at}::timestamptz
    group by collection
    order by max(starts_at) desc, collection desc
  `);
  const rotated = onSale.filter((c) => c.rerun);
  const plan = rotationPlan(onSale.length - rotated.length, rotated.length);

  if (plan.stop) {
    const names = rotated.slice(0, plan.stop).map((c) => c.collection);
    await db.execute(sql`
      update cases set ends_at = greatest(starts_at + interval '1 second', ${at}::timestamptz)
      where season = ${season} and rerun and ends_at > ${at}::timestamptz
        and collection in (${sql.join(
          names.map((n) => sql`${n}`),
          sql`, `,
        )})
    `);
    log.info({ collections: names }, "rotation : anciennes caisses retirées (nouvelles en vente)");
  }
  if (!plan.start) return;

  // Anciennes collections, toutes saisons, sans caisse en vente ni à venir dans la saison active.
  const candidates = await db.execute<{ collection: string }>(sql`
    select collection from cases
    group by collection
    having not bool_or(season = ${season} and ends_at > ${at}::timestamptz)
    order by max(ends_at), collection
  `);
  const endsAt = await rotationEnd(db, now, rotated);
  const started: string[] = [];
  for (const { collection } of candidates) {
    if (started.length >= plan.start) break;
    const content = await collectionContent(db, collection, season);
    if (!content) {
      const key = `${season}:${collection}`;
      if (!skippedWarned.has(key)) {
        skippedWarned.add(key);
        log.warn({ collection, season }, "rotation : collection sautée (une rareté manque à un niveau)");
      }
      continue;
    }
    const boxes = await db
      .insert(schema.caseBoxes)
      .values(CASE_TIERS.map((tier) => ({ collection, tier, season, startsAt: now, endsAt, rerun: true })))
      .returning({ id: schema.caseBoxes.id, tier: schema.caseBoxes.tier });
    await db
      .insert(schema.caseCards)
      .values(
        boxes.flatMap((box) =>
          content.get(box.tier)!.map((c, pos) => ({ caseId: box.id, cardId: Number(c.id), rarity: c.rarity, pos })),
        ),
      );
    started.push(collection);
  }
  if (started.length) log.info({ collections: started, endsAt }, "rotation : anciennes caisses remises en vente");
}
