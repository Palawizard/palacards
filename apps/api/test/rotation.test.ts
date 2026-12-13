import { inArray, schema, sql } from "@palacards/db";
import { CASE_CONTENT, CASE_TIERS, RARITIES, type Rarity } from "@palacards/game";
import { afterAll, describe, expect, it } from "vitest";
import type { Ctx } from "../src/context.js";
import { registerJobs } from "../src/services/jobs-handlers.js";
import { ROTATION_JOB, rotateCases, rotateThemes, windowEnd } from "../src/services/rotation.js";
import { makeApp } from "./helpers.js";

const { app, ctx } = await makeApp();
afterAll(() => app.close());

type Tx = Parameters<Parameters<typeof ctx.db.transaction>[0]>[0];
const DAY = 86_400_000;
/** Bien après toutes les ventes de la base de test (elles sont toutes passées), loin d'un changement d'heure. */
const NOW = new Date("2099-01-14T10:00:00Z");

class Rollback extends Error {}

/** Chaque cas tourne dans une transaction annulée : la base partagée des tests reste intacte. */
async function inTx(fn: (tx: Tx) => Promise<void>) {
  try {
    await ctx.db.transaction(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

const paris = (d: Date) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);

/** Anciens boosters, terminés avant tous ceux de la base de test (les premiers à revenir). */
async function oldThemes(tx: Tx, count: number) {
  const rows = await tx
    .insert(schema.themes)
    .values(
      Array.from({ length: count }, (_, i) => ({
        name: `Ancien ${i}`,
        price: 200,
        startsAt: new Date(Date.UTC(2000, 0, 1 + i)),
        endsAt: new Date(Date.UTC(2000, 0, 2 + i)),
        cardCount: 50,
      })),
    )
    .returning({ id: schema.themes.id });
  return rows.map((r) => r.id);
}

async function freshTheme(tx: Tx, now: Date) {
  const [row] = await tx
    .insert(schema.themes)
    .values({
      name: "Nouveau",
      price: 200,
      startsAt: new Date(now.getTime() - 60_000),
      endsAt: new Date(now.getTime() + 7 * DAY),
      cardCount: 50,
    })
    .returning({ id: schema.themes.id });
  return row!.id;
}

async function themesOnSale(tx: Tx, now: Date) {
  return tx.execute<{ id: string; rerun: boolean; starts_at: Date; ends_at: Date }>(sql`
    select id, rerun, starts_at, ends_at from themes
    where starts_at <= ${now.toISOString()}::timestamptz and ends_at > ${now.toISOString()}::timestamptz
    order by id
  `);
}

const ids = (rows: { id: string | number }[]) => rows.map((r) => Number(r.id)).sort((a, b) => a - b);

describe("rotation des boosters à thème", () => {
  it("remet en vente les deux anciens les moins récemment vendus, jusqu'à un lundi 23 h 59", async () => {
    await inTx(async (tx) => {
      const old = await oldThemes(tx, 3);
      await rotateThemes(tx, NOW, ctx.log);
      const sale = await themesOnSale(tx, NOW);
      expect(ids(sale)).toEqual(old.slice(0, 2));
      for (const t of sale) {
        expect(t.rerun).toBe(true);
        expect(new Date(t.starts_at)).toEqual(NOW);
        const end = new Date(t.ends_at);
        expect(paris(end)).toBe("Monday 23:59");
        expect(end.getTime() - NOW.getTime()).toBeGreaterThan(7 * DAY);
        expect(end.getTime() - NOW.getTime()).toBeLessThanOrEqual(14 * DAY);
      }

      // Un second passage ne change rien.
      await rotateThemes(tx, new Date(NOW.getTime() + 60_000), ctx.log);
      expect(await themesOnSale(tx, NOW)).toEqual(sale);
    });
  });

  it("enchaîne deux autres anciens pour deux semaines quand la rotation se termine", async () => {
    await inTx(async (tx) => {
      const old = await oldThemes(tx, 4);
      await rotateThemes(tx, NOW, ctx.log);
      const end = new Date((await themesOnSale(tx, NOW))[0]!.ends_at);
      const next = new Date(end.getTime() + 30_000);
      await rotateThemes(tx, next, ctx.log);
      const sale = await themesOnSale(tx, next);
      expect(ids(sale)).toEqual(old.slice(2, 4));
      for (const t of sale) expect(new Date(t.ends_at).getTime()).toBe(end.getTime() + 14 * DAY);
    });
  });

  it("complète un seul nouveau booster avec un ancien", async () => {
    await inTx(async (tx) => {
      const old = await oldThemes(tx, 2);
      const fresh = await freshTheme(tx, NOW);
      await rotateThemes(tx, NOW, ctx.log);
      const sale = await themesOnSale(tx, NOW);
      expect(ids(sale)).toEqual([old[0]!, fresh].sort((a, b) => a - b));
      expect(sale.find((t) => Number(t.id) === fresh)!.rerun).toBe(false);
    });
  });

  it("retire tout de suite les anciens en trop quand de nouveaux boosters arrivent", async () => {
    await inTx(async (tx) => {
      await oldThemes(tx, 2);
      await rotateThemes(tx, NOW, ctx.log);
      const later = new Date(NOW.getTime() + DAY);
      const first = await freshTheme(tx, later);
      await rotateThemes(tx, later, ctx.log);
      let sale = await themesOnSale(tx, later);
      expect(sale).toHaveLength(2);
      expect(sale.filter((t) => t.rerun)).toHaveLength(1);

      const second = await freshTheme(tx, later);
      await rotateThemes(tx, later, ctx.log);
      sale = await themesOnSale(tx, later);
      expect(ids(sale)).toEqual([first, second]);
    });
  });

  it("aligne un ancien ajouté en cours de rotation sur la fin de celui qui reste", async () => {
    await inTx(async (tx) => {
      const old = await oldThemes(tx, 3);
      await rotateThemes(tx, NOW, ctx.log);
      const end = new Date((await themesOnSale(tx, NOW))[0]!.ends_at);
      // L'admin termine un des deux anciens.
      await tx
        .update(schema.themes)
        .set({ endsAt: new Date(NOW.getTime() + 1_000) })
        .where(inArray(schema.themes.id, [old[0]!]));
      const later = new Date(NOW.getTime() + DAY);
      await rotateThemes(tx, later, ctx.log);
      const sale = await themesOnSale(tx, later);
      expect(ids(sale)).toEqual([old[1]!, old[2]!]);
      for (const t of sale) expect(new Date(t.ends_at)).toEqual(end);
    });
  });

  it("écarte un ancien booster trop petit, même le moins récemment vendu", async () => {
    await inTx(async (tx) => {
      const [small] = await tx
        .insert(schema.themes)
        .values({
          name: "Trop petit",
          price: 200,
          startsAt: new Date(Date.UTC(1999, 0, 1)),
          endsAt: new Date(Date.UTC(1999, 0, 2)),
          cardCount: 4,
        })
        .returning({ id: schema.themes.id });
      const old = await oldThemes(tx, 2);
      await rotateThemes(tx, NOW, ctx.log);
      const sale = await themesOnSale(tx, NOW);
      expect(ids(sale)).toEqual(old);
      expect(ids(sale)).not.toContain(small!.id);
    });
  });
});

describe("fin d'une rotation", () => {
  it("tombe toujours un lundi 23 h 59 à Paris, 7 à 14 jours plus tard, changements d'heure compris", async () => {
    const instants: Date[] = [];
    for (let t = Date.UTC(2099, 0, 1); t < Date.UTC(2100, 0, 1); t += 13 * 3_600_000 + 7 * 60_000)
      instants.push(new Date(t));
    // Bords : lundi 23 h 58 59 et 23 h 59 pile à Paris, en heure d'hiver puis d'été, et autour des changements.
    instants.push(
      new Date("2099-01-12T22:58:59Z"),
      new Date("2099-01-12T22:59:00Z"),
      new Date("2099-06-15T21:58:59Z"),
      new Date("2099-06-15T21:59:00Z"),
      new Date("2099-03-22T12:00:00Z"),
      new Date("2099-10-18T12:00:00Z"),
    );
    for (const now of instants) {
      const end = await windowEnd(ctx.db, now);
      expect(paris(end), now.toISOString()).toBe("Monday 23:59");
      expect(end.getTime() - now.getTime(), now.toISOString()).toBeGreaterThan(7 * DAY - 3_600_000);
      expect(end.getTime() - now.getTime(), now.toISOString()).toBeLessThanOrEqual(14 * DAY + 3_600_000);
    }
  });
});

describe("enchaînement autour des changements d'heure", () => {
  it("dure deux semaines quand une rotation suit la précédente, heure d'été ou d'hiver", async () => {
    // Lundi 23 h 59 30 à Paris, juste avant le passage à l'heure d'hiver puis à l'heure d'été (2026).
    expect(await windowEnd(ctx.db, new Date("2026-10-19T21:59:30Z"))).toEqual(new Date("2026-11-02T22:59:00Z"));
    expect(await windowEnd(ctx.db, new Date("2026-03-23T22:59:30Z"))).toEqual(new Date("2026-04-06T21:59:00Z"));
  });
});

describe("job de rotation", () => {
  const scheduled = (testMode: boolean) => {
    const names: [string, string][] = [];
    registerJobs({
      config: { GAME_TEST_MODE: testMode, WIKIMEDIA_DISABLED: true },
      jobs: { define: () => {}, schedule: (name: string, cron: string) => names.push([name, cron]) },
    } as unknown as Ctx);
    return names;
  };

  it("tourne chaque minute en prod, jamais en mode test (E2E)", () => {
    expect(scheduled(false)).toContainEqual([ROTATION_JOB, "* * * * *"]);
    expect(scheduled(true).map(([name]) => name)).not.toContain(ROTATION_JOB);
  });
});

const season = async (tx: Tx) =>
  Number((await tx.execute<{ id: number }>(sql`select id from seasons where status = 'active'`))[0]!.id);

/** Ancienne collection en quatre niveaux, remplie des cartes les plus lues de la saison (sauf `without`). */
async function oldCollection(tx: Tx, collection: string, endsAt: Date, without?: Rarity) {
  const s = await season(tx);
  for (const tier of CASE_TIERS) {
    const [box] = await tx
      .insert(schema.caseBoxes)
      .values({ collection, tier, season: s, startsAt: new Date(endsAt.getTime() - 7 * DAY), endsAt })
      .returning({ id: schema.caseBoxes.id });
    let pos = 0;
    for (const [rarity, n] of Object.entries(CASE_CONTENT[tier])) {
      if (rarity === without) continue;
      const rows = await tx.execute<{ id: string }>(sql`
        select id from cards where season = ${s} and rarity = ${rarity}::rarity order by views_12m desc, id limit ${n}
      `);
      expect(rows.length).toBeGreaterThan(0);
      await tx
        .insert(schema.caseCards)
        .values(rows.map((r) => ({ caseId: box!.id, cardId: Number(r.id), rarity: rarity as Rarity, pos: pos++ })));
    }
  }
}

async function casesOnSale(tx: Tx, now: Date) {
  return tx.execute<{ id: string; collection: string; tier: string; season: number; rerun: boolean }>(sql`
    select id, collection, tier, season, rerun from cases
    where starts_at <= ${now.toISOString()}::timestamptz and ends_at > ${now.toISOString()}::timestamptz
    order by collection, id
  `);
}

describe("rotation des caisses", () => {
  it("remet en vente deux anciennes collections en quatre niveaux, contenu recalculé sur la saison active", async () => {
    await inTx(async (tx) => {
      // La plus ancienne n'a plus de légendaire : sautée.
      await oldCollection(tx, "Incomplète", new Date(Date.UTC(1999, 0, 1)), "L");
      await oldCollection(tx, "Ancienne A", new Date(Date.UTC(2000, 0, 1)));
      await oldCollection(tx, "Ancienne B", new Date(Date.UTC(2000, 0, 2)));
      await rotateCases(tx, NOW, ctx.log);
      const sale = await casesOnSale(tx, NOW);
      const s = await season(tx);
      expect([...new Set(sale.map((c) => c.collection))]).toEqual(["Ancienne A", "Ancienne B"]);
      expect(sale).toHaveLength(2 * CASE_TIERS.length);
      for (const box of sale) {
        expect(box.rerun).toBe(true);
        expect(Number(box.season)).toBe(s);
        // Même saison : le contenu recalculé est celui du même niveau de l'ancienne collection.
        const content = await tx.execute<{ card_id: string; rarity: Rarity }>(sql`
          select card_id, rarity from case_cards where case_id = ${box.id} order by pos
        `);
        const before = await tx.execute<{ card_id: string; rarity: Rarity }>(sql`
          select cc.card_id, cc.rarity from case_cards cc join cases k on k.id = cc.case_id
          where k.collection = ${box.collection} and k.tier = ${box.tier} and not k.rerun
        `);
        const key = (r: { card_id: string; rarity: Rarity }) => `${r.card_id}:${r.rarity}`;
        expect(content.map(key).sort()).toEqual(before.map(key).sort());
        // Affichage : rareté décroissante.
        const ranks = content.map((r) => RARITIES.indexOf(r.rarity));
        expect(ranks).toEqual([...ranks].sort((a, b) => b - a));
      }

      await rotateCases(tx, new Date(NOW.getTime() + 60_000), ctx.log);
      expect(await casesOnSale(tx, NOW)).toEqual(sale);
    });
  });

  it("ne remet rien en vente quand deux nouvelles collections sont en vente, et retire les anciennes en trop", async () => {
    await inTx(async (tx) => {
      await oldCollection(tx, "Ancienne A", new Date(Date.UTC(2000, 0, 1)));
      await oldCollection(tx, "Ancienne B", new Date(Date.UTC(2000, 0, 2)));
      await rotateCases(tx, NOW, ctx.log);
      const later = new Date(NOW.getTime() + DAY);
      await oldCollection(tx, "Nouvelle 1", new Date(later.getTime() + 7 * DAY));
      await oldCollection(tx, "Nouvelle 2", new Date(later.getTime() + 7 * DAY));
      await rotateCases(tx, later, ctx.log);
      const sale = await casesOnSale(tx, later);
      expect([...new Set(sale.map((c) => c.collection))]).toEqual(["Nouvelle 1", "Nouvelle 2"]);
      expect(sale.every((c) => !c.rerun)).toBe(true);
    });
  });
  it("complète une seule nouvelle collection, retire une seule ancienne et aligne le complément", async () => {
    await inTx(async (tx) => {
      await oldCollection(tx, "Ancienne A", new Date(Date.UTC(2000, 0, 1)));
      await oldCollection(tx, "Ancienne B", new Date(Date.UTC(2000, 0, 2)));
      await oldCollection(tx, "Ancienne C", new Date(Date.UTC(2000, 0, 3)));
      await rotateCases(tx, NOW, ctx.log);
      const end = await tx.execute<{ ends_at: Date }>(sql`select max(ends_at) as ends_at from cases where rerun`);

      // Une nouvelle collection arrive : une seule ancienne part, avec ses quatre niveaux.
      const later = new Date(NOW.getTime() + DAY);
      await oldCollection(tx, "Nouvelle", new Date(later.getTime() + 7 * DAY));
      await rotateCases(tx, later, ctx.log);
      let sale = await casesOnSale(tx, later);
      const names = () => [...new Set(sale.map((c) => c.collection))];
      expect(names()).toHaveLength(2);
      expect(names()).toContain("Nouvelle");
      expect(sale.filter((c) => c.rerun)).toHaveLength(CASE_TIERS.length);

      // La nouvelle se termine : une autre ancienne revient, jusqu'à la fin de celle qui reste.
      const after = new Date(later.getTime() + 8 * DAY);
      await rotateCases(tx, after, ctx.log);
      sale = await casesOnSale(tx, after);
      expect(names()).toHaveLength(2);
      expect(sale.every((c) => c.rerun)).toBe(true);
      const ends = await tx.execute<{ ends_at: Date }>(sql`
        select distinct ends_at from cases
        where rerun and starts_at <= ${after.toISOString()}::timestamptz and ends_at > ${after.toISOString()}::timestamptz
      `);
      expect(ends.map((r) => new Date(r.ends_at))).toEqual([new Date(end[0]!.ends_at)]);
    });
  });

  it("enchaîne les collections les moins récemment vendues, deux semaines de plus", async () => {
    await inTx(async (tx) => {
      for (const [i, name] of ["A", "B", "C", "D"].entries())
        await oldCollection(tx, `Ancienne ${name}`, new Date(Date.UTC(2000, 0, 1 + i)));
      await rotateCases(tx, NOW, ctx.log);
      let sale = await casesOnSale(tx, NOW);
      expect([...new Set(sale.map((c) => c.collection))]).toEqual(["Ancienne A", "Ancienne B"]);
      const [row] = await tx.execute<{ ends_at: Date }>(sql`select max(ends_at) as ends_at from cases where rerun`);
      const end = row!.ends_at;
      const next = new Date(new Date(end).getTime() + 30_000);
      await rotateCases(tx, next, ctx.log);
      sale = await casesOnSale(tx, next);
      expect([...new Set(sale.map((c) => c.collection))]).toEqual(["Ancienne C", "Ancienne D"]);
      const ends = await tx.execute<{ ends_at: Date }>(sql`
        select distinct ends_at from cases where rerun and ends_at > ${next.toISOString()}::timestamptz
      `);
      expect(ends.map((r) => new Date(r.ends_at).getTime())).toEqual([new Date(end).getTime() + 14 * DAY]);
    });
  });
});

/**
 * Passe à la saison suivante dans la transaction : les cartes de la collection y sont recopiées, sauf
 * `drop`, avec la rareté changée pour `change`.
 */
async function nextSeason(tx: Tx, collection: string, drop: number[], change: Map<number, Rarity>) {
  const s = await season(tx);
  await tx.execute(sql`update seasons set status = 'archived' where id = ${s}`);
  await tx.execute(sql`insert into seasons (id, status) values (${s + 1}, 'active')`);
  await tx.execute(sql`
    insert into cards (id, season, title, rarity, atk, def, views_12m, page_len)
    select id, ${s + 1}, title, rarity, atk, def, views_12m, page_len from cards
    where season = ${s}
      and id in (select cc.card_id from case_cards cc join cases k on k.id = cc.case_id where k.collection = ${collection})
      and id not in (select jsonb_array_elements_text(${JSON.stringify(drop)}::jsonb)::bigint)
  `);
  for (const [id, rarity] of change)
    await tx.execute(sql`update cards set rarity = ${rarity}::rarity where season = ${s + 1} and id = ${id}`);
  return s + 1;
}

async function collectionCards(tx: Tx, collection: string, rarity: Rarity) {
  const rows = await tx.execute<{ card_id: string }>(sql`
    select distinct cc.card_id from case_cards cc join cases k on k.id = cc.case_id
    where k.collection = ${collection} and cc.rarity = ${rarity}::rarity order by cc.card_id
  `);
  return rows.map((r) => Number(r.card_id));
}

describe("rotation des caisses au changement de saison", () => {
  it("recalcule le contenu sur les cartes de la nouvelle saison", async () => {
    await inTx(async (tx) => {
      await oldCollection(tx, "Saison", new Date(Date.UTC(1990, 0, 1)));
      const [dropped] = await collectionCards(tx, "Saison", "UR");
      const [changed] = await collectionCards(tx, "Saison", "R");
      const next = await nextSeason(tx, "Saison", [dropped!], new Map([[changed!, "SR" as Rarity]]));
      await rotateCases(tx, NOW, ctx.log);

      const boxes = (await casesOnSale(tx, NOW)).filter((c) => c.collection === "Saison");
      expect(boxes).toHaveLength(CASE_TIERS.length);
      for (const box of boxes) expect(Number(box.season)).toBe(next);
      const content = await tx.execute<{ card_id: string; rarity: Rarity; now: Rarity | null }>(sql`
        select cc.card_id, cc.rarity, c.rarity as now from case_cards cc
        join cases k on k.id = cc.case_id
        left join cards c on c.season = ${next} and c.id = cc.card_id
        where k.rerun and k.collection = 'Saison'
      `);
      expect(content.length).toBeGreaterThan(0);
      for (const r of content) expect(r.rarity).toBe(r.now);
      expect(content.map((r) => Number(r.card_id))).not.toContain(dropped);
      expect(content.filter((r) => Number(r.card_id) === changed).every((r) => r.rarity === "SR")).toBe(true);
    });
  });

  it("saute une collection dont un niveau perd toute une rareté dans la nouvelle saison", async () => {
    await inTx(async (tx) => {
      await oldCollection(tx, "Saison", new Date(Date.UTC(1990, 0, 1)));
      await nextSeason(tx, "Saison", await collectionCards(tx, "Saison", "L"), new Map());
      await rotateCases(tx, NOW, ctx.log);
      expect((await casesOnSale(tx, NOW)).filter((c) => c.collection === "Saison")).toHaveLength(0);
    });
  });
});
