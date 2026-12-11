import { eq, inArray, schema, sql } from "@palacards/db";
import { MAX_LEVEL, recycleValue } from "@palacards/game";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { progressionIdle } from "../src/services/progression.js";
import { makeApp, signUp, type Client } from "./helpers.js";

const { app, ctx } = await makeApp();
afterAll(() => app.close());

const ci = schema.cardInstances;

/**
 * Ouvre un paquet ; sans brillante ni doublon tirés au hasard, pour des comptes exacts (avec peu de cartes
 * légendaires ou UR dans la base de test, un paquet sort parfois deux fois le même article).
 */
async function freshCollection(p: Client, { unique = true } = {}) {
  const pulled = (await p.post("/packs/open")).body.cards as { instanceId: number; cardId: number; rarity: string }[];
  const seen = new Set<number>();
  const cards = unique ? pulled.filter((c) => !seen.has(c.cardId) && seen.add(c.cardId)) : pulled;
  const twins = pulled.filter((c) => !cards.includes(c)).map((c) => c.instanceId);
  if (twins.length) await ctx.db.delete(ci).where(inArray(ci.id, twins));
  await ctx.db.update(ci).set({ shiny: false }).where(eq(ci.ownerId, p.userId));
  await progressionIdle();
  return cards;
}

/** Ajoute `n` copies (niveau 1, mêmes stats) d'un exemplaire. Renvoie leurs ids. */
async function addCopies(instanceId: number, n: number, over: Partial<typeof ci.$inferInsert> = {}) {
  const [row] = await ctx.db.select().from(ci).where(eq(ci.id, instanceId));
  const { id: _id, obtainedAt: _o, pinnedSlot: _p, lockedBy: _l, ...base } = row!;
  const inserted = await ctx.db
    .insert(ci)
    .values(Array.from({ length: n }, () => ({ ...base, level: 1, favorite: false, shiny: false, ...over })))
    .returning({ id: ci.id });
  return inserted.map((r) => r.id);
}

const ids = (body: { items: { instanceId: number }[] }) => body.items.map((c) => c.instanceId).sort((a, b) => a - b);

describe("filtres de la collection", () => {
  let p: Client;
  let cards: Awaited<ReturnType<typeof freshCollection>>;

  beforeAll(async () => {
    p = await signUp(app);
    cards = await freshCollection(p);
  });

  it("filtre les brillantes, les favorites, ou tout sauf les favorites", async () => {
    const [shiny, fav] = cards;
    await ctx.db.update(ci).set({ shiny: true }).where(eq(ci.id, shiny!.instanceId));
    await p.post(`/collection/${fav!.instanceId}/favorite`, { favorite: true });

    expect(ids((await p.get("/collection?shiny=true")).body)).toEqual([shiny!.instanceId]);
    expect(ids((await p.get("/collection?favorites=only")).body)).toEqual([fav!.instanceId]);
    // Ancienne forme, toujours acceptée.
    expect(ids((await p.get("/collection?favorites=true")).body)).toEqual([fav!.instanceId]);
    const without = await p.get("/collection?favorites=exclude&limit=120");
    expect(without.body.total).toBe(cards.length - 1);
    expect(ids(without.body)).not.toContain(fav!.instanceId);
    expect((await p.get("/collection?favorites=maybe")).status).toBe(400);
  });

  it("exclut les favorites, brillantes, doublons, cartes taguées ou un tag précis, et le compte suit", async () => {
    const q = await signUp(app);
    const own = await freshCollection(q);
    const [shiny, fav, twin, tagA, tagB] = own;
    await ctx.db.update(ci).set({ shiny: true }).where(eq(ci.id, shiny!.instanceId));
    await q.post(`/collection/${fav!.instanceId}/favorite`, { favorite: true });
    const [copy] = await addCopies(twin!.instanceId, 1);
    await q.post("/collection/tags", { instanceIds: [tagA!.instanceId, tagB!.instanceId], add: "garde" });
    await q.post("/collection/tags", { instanceIds: [tagB!.instanceId], add: "vente" });
    const all = own.map((c) => c.instanceId).concat(copy!);
    const except = (...out: number[]) => all.filter((id) => !out.includes(id)).sort((a, b) => a - b);
    const get = async (query: string) => (await q.get(`/collection?${query}&limit=120`)).body;

    const noFavShiny = await get("favorites=exclude&shiny=exclude");
    expect(ids(noFavShiny)).toEqual(except(fav!.instanceId, shiny!.instanceId));
    expect(noFavShiny.total).toBe(all.length - 2);
    expect(ids(await get("shiny=only"))).toEqual([shiny!.instanceId]);
    expect(ids(await get("duplicates=exclude"))).toEqual(except(twin!.instanceId, copy!));
    expect(ids(await get("tagged=only"))).toEqual([tagA!.instanceId, tagB!.instanceId].sort((a, b) => a - b));
    expect(ids(await get("tagged=exclude"))).toEqual(except(tagA!.instanceId, tagB!.instanceId));
    expect(ids(await get("notTag=vente"))).toEqual(except(tagB!.instanceId));
    // Se combine au reste (ici : un tag gardé, l'autre écarté).
    expect(ids(await get("tag=garde&notTag=vente"))).toEqual([tagA!.instanceId]);
    // `false` : indifférent, comme avant ; valeur inconnue refusée.
    expect((await get("shiny=false")).total).toBe(all.length);
    expect((await q.get("/collection?duplicates=sans")).status).toBe(400);

    // « Tout sélectionner » et la fusion en masse suivent les mêmes exclusions.
    const selectable = (await q.get("/collection/selectable?shiny=exclude&favorites=exclude")).body;
    expect(selectable.items.map((i: { id: number }) => i.id).sort((a: number, b: number) => a - b)).toEqual(
      except(fav!.instanceId, shiny!.instanceId),
    );
    expect((await q.get("/collection/fusions?duplicates=exclude")).body.consumed).toBe(0);
  });

  it("cherche aussi dans le résumé Wikipédia quand on le demande", async () => {
    const target = cards[4]!;
    await ctx.db
      .insert(schema.wikiSummaries)
      .values({
        pageId: target.cardId,
        extract: "Une forteresse médiévale perchée sur un éperon rocheux.",
        status: "ok",
      })
      .onConflictDoUpdate({
        target: schema.wikiSummaries.pageId,
        set: { extract: "Une forteresse médiévale perchée sur un éperon rocheux." },
      });
    expect((await p.get("/collection?q=eperon")).body.total).toBe(0);
    const found = await p.get("/collection?q=%C3%A9peron&inSummary=true");
    expect(ids(found.body)).toContain(target.instanceId);
    // `%` et `_` sont cherchés tels quels, pas comme des jokers.
    expect((await p.get("/collection?q=%25&inSummary=true")).body.total).toBe(0);
  });

  it("trie les doublons par nombre d'exemplaires, du plus au moins, sur toutes les pages", async () => {
    const [x, y, z] = cards.slice(5);
    await addCopies(x!.instanceId, 1);
    await addCopies(y!.instanceId, 3);
    await addCopies(z!.instanceId, 2);
    const seen: { cardId: number; copies: number }[] = [];
    for (let page = 0; ; page++) {
      const res = await p.get(`/collection?duplicates=true&sort=copies&limit=4&page=${page}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.items);
      if (!res.body.nextCursor) break;
    }
    expect(seen).toHaveLength(9);
    expect(seen.map((c) => c.copies)).toEqual([4, 4, 4, 4, 3, 3, 3, 2, 2]);
    expect(seen.map((c) => c.cardId)).toEqual([
      ...Array(4).fill(y!.cardId),
      ...Array(3).fill(z!.cardId),
      ...Array(2).fill(x!.cardId),
    ]);
    // Sans le filtre, les articles en un seul exemplaire viennent après.
    const all = (await p.get("/collection?sort=copies&limit=120")).body.items as { copies: number }[];
    expect(all.map((c) => c.copies)).toEqual([...all.map((c) => c.copies)].sort((a, b) => b - a));
    expect(all.at(-1)!.copies).toBe(1);
  });
});

describe("actions en masse", () => {
  let p: Client;
  let cards: Awaited<ReturnType<typeof freshCollection>>;

  beforeAll(async () => {
    p = await signUp(app);
    cards = await freshCollection(p);
  });

  it("met en favori et retire des favoris toute une sélection", async () => {
    const some = cards.slice(0, 4).map((c) => c.instanceId);
    expect((await p.post("/collection/favorite", { instanceIds: some, favorite: true })).body).toEqual({ changed: 4 });
    expect((await p.post("/collection/favorite", { instanceIds: some, favorite: true })).body).toEqual({ changed: 0 });
    expect(ids((await p.get("/collection?favorites=only")).body)).toEqual([...some].sort((a, b) => a - b));
    expect(
      (await p.post("/collection/favorite", { instanceIds: some.slice(0, 2), favorite: false })).body.changed,
    ).toBe(2);
    expect((await p.get("/collection?favorites=only")).body.total).toBe(2);
    // Les cartes d'un autre joueur ne bougent pas.
    const other = await signUp(app);
    expect((await other.post("/collection/favorite", { instanceIds: some, favorite: false })).body.changed).toBe(0);
    expect((await p.get("/collection?favorites=only")).body.total).toBe(2);
    expect((await p.post("/collection/favorite", { instanceIds: [], favorite: true })).status).toBe(400);
  });

  it("ajoute et retire un tag sur toute une sélection, sans dépasser 10 tags par carte", async () => {
    const some = cards.slice(0, 5).map((c) => c.instanceId);
    const full = some[0]!;
    await p.put(`/collection/${full}/tags`, { tags: Array.from({ length: 10 }, (_, i) => `t${i}`) });
    const added = await p.post("/collection/tags", { instanceIds: some, add: "  Châteaux " });
    expect(added.body).toEqual({ changed: 4, skipped: 1 });
    expect((await p.post("/collection/tags", { instanceIds: some, add: "châteaux" })).body).toEqual({
      changed: 0,
      skipped: 1,
    });
    const tagged = await p.get("/collection?tag=ch%C3%A2teaux");
    expect(tagged.body.total).toBe(4);
    expect(tagged.body.items[0].tags).toContain("châteaux");
    expect((await p.post("/collection/tags", { instanceIds: some, remove: "CHÂTEAUX" })).body.changed).toBe(4);
    expect((await p.get("/collection?tag=ch%C3%A2teaux")).body.total).toBe(0);
    expect((await p.post("/collection/tags", { instanceIds: some, add: " " })).status).toBe(400);
  });
});

describe("fusion en masse des doublons", () => {
  let p: Client;
  let cards: Awaited<ReturnType<typeof freshCollection>>;

  beforeAll(async () => {
    p = await signUp(app);
    cards = await freshCollection(p);
  });

  it("annonce puis applique les fusions, sans toucher aux exemplaires protégés", async () => {
    const [a, b] = cards;
    // Article A : 6 doublons (le meilleur monte au niveau 5, il en reste 2), dont un favori jamais consommé.
    const dupA = await addCopies(a!.instanceId, 6);
    await ctx.db.update(ci).set({ favorite: true }).where(eq(ci.id, dupA[0]!));
    // Article B : un doublon brillant (protégé) et un doublon engagé dans une vente.
    const [shinyB] = await addCopies(b!.instanceId, 1, { shiny: true });
    const [lockedB] = await addCopies(b!.instanceId, 1, { lockedBy: "auction" });

    const preview = (await p.get("/collection/fusions")).body;
    // La brillante B devient le meilleur exemplaire : l'original de B y est fusionné.
    expect(preview).toMatchObject({ cards: 2, consumed: 5, levels: 5, toMax: 1 });
    expect(preview.forgonePw).toBe(4 * recycleValue(a!.rarity as never) + recycleValue(b!.rarity as never));

    const done = await p.post("/collection/fusions");
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ cards: 2, consumed: 5, levels: 5 });
    const [best] = await ctx.db.select().from(ci).where(eq(ci.id, a!.instanceId));
    expect(best!.level).toBe(MAX_LEVEL);
    const left = await ctx.db
      .select({ id: ci.id })
      .from(ci)
      .where(inArray(ci.id, [...dupA, shinyB!, lockedB!, b!.instanceId]));
    const kept = left.map((r) => r.id);
    expect(kept).toContain(dupA[0]);
    expect(kept).toContain(shinyB);
    expect(kept).toContain(lockedB);
    expect(kept).not.toContain(b!.instanceId);
    const [shiny] = await ctx.db.select().from(ci).where(eq(ci.id, shinyB!));
    expect(shiny!.level).toBe(2);
    const [ledger] = await ctx.db.execute<{ delta: number }>(
      sql`select delta from ledger where user_id = ${p.userId} and reason = 'fusion' order by id desc limit 1`,
    );
    expect(Number(ledger!.delta)).toBe(-5);
    await progressionIdle();
    expect((await p.get("/collection/fusions")).body).toMatchObject({ cards: 0, consumed: 0 });
  });

  it("respecte les filtres en cours", async () => {
    const c = cards[5]!;
    const d = cards.slice(2).find((x) => x.rarity !== c.rarity && x.cardId !== c.cardId);
    await addCopies(c.instanceId, 1);
    if (d) await addCopies(d.instanceId, 1);
    const only = (await p.get(`/collection/fusions?rarity=${c.rarity}`)).body;
    expect(only).toMatchObject({ consumed: 1 });
    expect((await p.post(`/collection/fusions?rarity=${c.rarity}`)).body.consumed).toBe(1);
    if (d) expect((await p.get("/collection/fusions")).body.consumed).toBe(1);
  });
});

describe("recyclage des doublons (suggestion n° 124)", () => {
  it("ne liste que les doublons des raretés demandées, et tous sans filtre de rareté", async () => {
    const p = await signUp(app);
    const [a, b] = await freshCollection(p);
    await ctx.db.update(ci).set({ rarity: "L" }).where(eq(ci.id, a!.instanceId));
    await ctx.db.update(ci).set({ rarity: "C" }).where(eq(ci.id, b!.instanceId));
    // Exemplaires identiques : le meilleur gardé peut être l'original ou une copie, on compte par article.
    const legendary = [a!.instanceId, ...(await addCopies(a!.instanceId, 2))];
    const common = [b!.instanceId, ...(await addCopies(b!.instanceId, 3))];
    const among = (xs: number[], pool: number[]) => xs.filter((x) => pool.includes(x)).length;

    // Toutes les raretés sauf légendaire : aucun doublon légendaire, et le gain annoncé suit.
    const noL = (await p.get("/collection/duplicates?rarity=C,PC,R,SR,UR")).body;
    expect(noL.instanceIds).toHaveLength(3);
    expect(among(noL.instanceIds, common)).toBe(3);
    expect(noL.gain).toBe(3 * recycleValue("C"));
    const onlyL = (await p.get("/collection/duplicates?rarity=L")).body;
    expect(onlyL.instanceIds).toHaveLength(2);
    expect(among(onlyL.instanceIds, legendary)).toBe(2);
    expect(onlyL.gain).toBe(2 * recycleValue("L"));
    // Sans filtre : comportement d'origine, tous les doublons.
    const all = (await p.get("/collection/duplicates")).body;
    expect(all.instanceIds).toHaveLength(5);
    expect(all.gain).toBe(noL.gain + onlyL.gain);
    expect((await p.get("/collection/duplicates?rarity=X")).status).toBe(400);

    // Recycler la liste filtrée laisse les légendaires intactes.
    expect((await p.post("/collection/recycle", { instanceIds: noL.instanceIds })).body.gain).toBe(noL.gain);
    const left = await ctx.db
      .select({ id: ci.id })
      .from(ci)
      .where(inArray(ci.id, [...legendary, ...common]));
    const kept = left.map((r) => r.id);
    expect(among(kept, legendary)).toBe(3);
    expect(among(kept, common)).toBe(1);
  });
});

describe("collection d'un autre joueur (échanges)", () => {
  it("se parcourt en entier, page par page, filtrée par rareté et brillantes, sans favoris ni vues", async () => {
    const owner = await signUp(app);
    for (let i = 0; i < 7; i++) await freshCollection(owner, { unique: false });
    const viewer = await signUp(app);
    const url = `/players/${owner.username}/collection`;
    const first = await viewer.get(`${url}?limit=30`);
    expect(first.body.total).toBe(70);
    expect(first.body.items).toHaveLength(30);
    expect(first.body.nextCursor).toBe("1");
    const third = await viewer.get(`${url}?limit=30&page=2`);
    expect(third.body.items).toHaveLength(10);
    expect(third.body.nextCursor).toBeNull();
    expect(first.body.items[0]).not.toHaveProperty("views12m");
    expect(first.body.items[0]).not.toHaveProperty("favorite");

    const rarity = first.body.items[0].rarity as string;
    const filtered = await viewer.get(`${url}?rarity=${rarity}`);
    expect(filtered.body.items.every((c: { rarity: string }) => c.rarity === rarity)).toBe(true);
    const [one] = first.body.items as { instanceId: number }[];
    await ctx.db.update(ci).set({ shiny: true }).where(eq(ci.id, one!.instanceId));
    expect(ids((await viewer.get(`${url}?shiny=true`)).body)).toEqual([one!.instanceId]);
    expect((await viewer.get(`${url}?sort=views`)).status).toBe(400);

    // Mêmes filtres que sa propre collection : doublons, édition, résumé des menus.
    await addCopies(one!.instanceId, 1);
    // Le paquet peut déjà contenir des doublons : on vérifie seulement que les deux copies ajoutées y sont.
    const dups = (await viewer.get(`${url}?duplicates=true&limit=120`)).body.items as { cardId: number }[];
    const oneCard = first.body.items[0].cardId as number;
    expect(dups.filter((c) => c.cardId === oneCard).length).toBeGreaterThanOrEqual(2);
    expect((await viewer.get(`${url}?season=999`)).body.total).toBe(0);
    const summary = await viewer.get(`${url}/summary`);
    expect(summary.status).toBe(200);
    expect(summary.body.seasons.length).toBeGreaterThan(0);
  });

  it("se filtre par les tags du joueur, sauf s'il les garde pour lui", async () => {
    const owner = await signUp(app);
    const cards = await freshCollection(owner);
    const viewer = await signUp(app);
    const url = `/players/${owner.username}/collection`;
    const tagged = cards.slice(0, 2).map((c) => c.instanceId);
    await owner.post("/collection/tags", { instanceIds: tagged, add: "châteaux" });

    // Privés par défaut : rien dans le menu, et le filtre est ignoré.
    expect((await owner.get("/me")).body.publicTags).toBe(false);
    expect((await viewer.get(`${url}/summary`)).body.tags).toEqual([]);
    expect((await viewer.get(`${url}?tag=${encodeURIComponent("châteaux")}`)).body.total).toBe(cards.length);

    // Partagés : le menu les propose, le filtre se combine aux autres, les cartes restent sans tags.
    expect((await owner.patch("/me/settings", { publicTags: true })).body.publicTags).toBe(true);
    expect((await viewer.get(`${url}/summary`)).body.tags).toEqual(["châteaux"]);
    const byTag = await viewer.get(`${url}?tag=${encodeURIComponent("châteaux")}`);
    expect(ids(byTag.body)).toEqual([...tagged].sort((a, b) => a - b));
    expect(byTag.body.items[0]).not.toHaveProperty("tags");
    const rarity = byTag.body.items[0].rarity as string;
    const both = await viewer.get(`${url}?tag=${encodeURIComponent("châteaux")}&rarity=${rarity}`);
    expect(both.body.items.every((c: { rarity: string }) => c.rarity === rarity)).toBe(true);
    expect(both.body.total).toBeLessThanOrEqual(2);
    expect((await viewer.get(`${url}?tagged=exclude`)).body.total).toBe(cards.length - 2);

    // Repris : rien dans le menu, et le filtre est ignoré (on ne devine pas ses tags en essayant).
    expect((await owner.patch("/me/settings", { publicTags: false })).body.publicTags).toBe(false);
    expect((await viewer.get(`${url}/summary`)).body.tags).toEqual([]);
    expect((await viewer.get(`${url}?tag=${encodeURIComponent("châteaux")}`)).body.total).toBe(cards.length);
    expect((await viewer.get(`${url}?tag=inconnu`)).body.total).toBe(cards.length);
    expect((await viewer.get(`${url}?tagged=exclude`)).body.total).toBe(cards.length);
    expect((await viewer.get(`${url}?notTag=${encodeURIComponent("châteaux")}`)).body.total).toBe(cards.length);
    // Sa propre collection garde le filtre.
    expect((await owner.get("/collection/summary")).body.tags).toEqual(["châteaux"]);
  });
});

describe("exemplaires par id", () => {
  it("ne renvoie que les siens, dans l'ordre demandé", async () => {
    const p = await signUp(app);
    const [a, b] = await freshCollection(p);
    const other = await signUp(app);
    const mine = await p.get(`/collection/instances?ids=${b!.instanceId},${a!.instanceId}`);
    expect(mine.body.map((c: { instanceId: number }) => c.instanceId)).toEqual([b!.instanceId, a!.instanceId]);
    expect((await other.get(`/collection/instances?ids=${a!.instanceId}`)).body).toEqual([]);
    expect((await p.get("/collection/instances?ids=abc")).status).toBe(400);
  });
});

describe("option « flouter les arthropodes »", () => {
  it("s'active dans les réglages et repère les cartes d'arthropodes depuis leur résumé", async () => {
    const p = await signUp(app);
    expect((await p.get("/me")).body.hideArthropods).toBe(false);
    expect((await p.patch("/me/settings", { hideArthropods: true })).body.hideArthropods).toBe(true);

    const [spider, plain, unknown] = await freshCollection(p);
    const summary = (pageId: number, description: string) =>
      ctx.db
        .insert(schema.wikiSummaries)
        .values({ pageId, description, status: "ok" })
        .onConflictDoUpdate({ target: schema.wikiSummaries.pageId, set: { description, arthropod: null } });
    await summary(spider!.cardId, "espèce d'araignées");
    await summary(plain!.cardId, "château fort de France");
    await ctx.db.delete(schema.wikiSummaries).where(eq(schema.wikiSummaries.pageId, unknown!.cardId));

    const res = await p.get(`/cards/arthropods?ids=${spider!.cardId},${plain!.cardId},${unknown!.cardId}`);
    expect(res.body).toEqual({ arthropods: [spider!.cardId], pending: [unknown!.cardId] });
    // Le drapeau calculé est gardé en cache.
    const [row] = await ctx.db
      .select({ arthropod: schema.wikiSummaries.arthropod })
      .from(schema.wikiSummaries)
      .where(eq(schema.wikiSummaries.pageId, plain!.cardId));
    expect(row!.arthropod).toBe(false);
    expect((await p.get("/cards/arthropods?ids=")).status).toBe(400);
  });
});

describe("option « Afficher les notifications pop-up »", () => {
  it("est activée par défaut et se mémorise pour le joueur", async () => {
    const p = await signUp(app);
    expect((await p.get("/me")).body.notificationToasts).toBe(true);
    expect((await p.patch("/me/settings", { notificationToasts: false })).body.notificationToasts).toBe(false);
    expect((await p.get("/me")).body.notificationToasts).toBe(false);
    expect((await p.patch("/me/settings", { notificationToasts: "non" })).status).toBe(400);
    expect((await (await signUp(app)).get("/me")).body.notificationToasts).toBe(true);
  });
});

describe("option « Upgrader sans animation »", () => {
  it("est désactivée par défaut et se mémorise pour le joueur", async () => {
    const p = await signUp(app);
    expect((await p.get("/me")).body.quickUpgrade).toBe(false);
    expect((await p.patch("/me/settings", { quickUpgrade: true })).body.quickUpgrade).toBe(true);
    expect((await p.get("/me")).body.quickUpgrade).toBe(true);
    expect((await p.patch("/me/settings", { quickUpgrade: "oui" })).status).toBe(400);
    // Réglage propre à chaque joueur.
    expect((await (await signUp(app)).get("/me")).body.quickUpgrade).toBe(false);
  });
});

describe("option « Confirmer avant de recycler » (suggestion n° 127)", () => {
  it("est désactivée par défaut et se mémorise pour le joueur", async () => {
    const p = await signUp(app);
    expect((await p.get("/me")).body.confirmRecycle).toBe(false);
    expect((await p.patch("/me/settings", { confirmRecycle: true })).body.confirmRecycle).toBe(true);
    expect((await p.get("/me")).body.confirmRecycle).toBe(true);
    expect((await p.patch("/me/settings", { confirmRecycle: false })).body.confirmRecycle).toBe(false);
    expect((await p.patch("/me/settings", { confirmRecycle: "oui" })).status).toBe(400);
    expect((await (await signUp(app)).get("/me")).body.confirmRecycle).toBe(false);
  });

  it("les doublons à recycler sont comptés par rareté pour la fenêtre de confirmation", async () => {
    const p = await signUp(app);
    for (let i = 0; i < 3; i++) await p.post("/packs/open");
    const dups = (await p.get("/collection/duplicates")).body as {
      instanceIds: number[];
      rarities: { rarity: string; count: number }[];
    };
    expect(dups.rarities.reduce((s, r) => s + r.count, 0)).toBe(dups.instanceIds.length);
  });
});

describe("filtres de stats et de niveau (suggestion n° 115)", () => {
  let p: Client;
  /** Trois exemplaires aux stats et niveaux connus : A (1 000/500, niv. 1), B (1 000/2 000, niv. 3), C (3 000/100, niv. 5). */
  let a: number, b: number, c: number;

  beforeAll(async () => {
    p = await signUp(app);
    const cards = await freshCollection(p);
    [a, b, c] = cards.map((x) => x.instanceId) as [number, number, number];
    await ctx.db.delete(ci).where(sql`${ci.ownerId} = ${p.userId} and ${ci.id} not in (${a}, ${b}, ${c})`);
    await ctx.db.update(ci).set({ atk: 1000, def: 500, level: 1, rarity: "C" }).where(eq(ci.id, a));
    await ctx.db.update(ci).set({ atk: 1000, def: 2000, level: 3, rarity: "R" }).where(eq(ci.id, b));
    await ctx.db.update(ci).set({ atk: 3000, def: 100, level: 5, rarity: "C" }).where(eq(ci.id, c));
  });

  const list = async (query: string) => ids((await p.get(`/collection?${query}`)).body);

  it("filtre par niveau seul, un ou plusieurs niveaux cochés", async () => {
    expect(await list("levels=3")).toEqual([b]);
    expect(await list("levels=1,5")).toEqual([a, c].sort((x, y) => x - y));
    expect((await p.get("/collection?levels=6")).status).toBe(400);
  });

  it("compte l'ATK et la DEF minimales niveau compris, comme sur la carte", async () => {
    // B : 1 000 × 1,08 = 1 080 d'ATK au niveau 3.
    expect(await list("minAtk=1080")).toEqual([b, c].sort((x, y) => x - y));
    expect(await list("minAtk=1081")).toEqual([c]);
    expect(await list("minDef=2160")).toEqual([b]);
  });

  it("cumule tous les filtres (ET logique)", async () => {
    expect(await list("levels=1,3,5&minAtk=1000&rarity=C")).toEqual([a, c].sort((x, y) => x - y));
    expect(await list("levels=1,3,5&minAtk=1000&minDef=400&rarity=C")).toEqual([a]);
    expect(await list("levels=3&rarity=C")).toEqual([]);
  });

  it("trie par niveau, et applique les filtres à la sélection et à la fusion", async () => {
    const sorted = (await p.get("/collection?sort=level")).body.items.map((x: { instanceId: number }) => x.instanceId);
    expect(sorted).toEqual([c, b, a]);
    const selectable = (await p.get("/collection/selectable?levels=1&minAtk=500")).body;
    expect(selectable.items.map((i: { id: number }) => i.id)).toEqual([a]);
    // Doublon de A au niveau 1 : la fusion ne voit que lui avec le filtre « niveau 1 », rien avec « niveau 5 ».
    await addCopies(a, 1);
    expect((await p.get("/collection/fusions?levels=1")).body.consumed).toBe(1);
    expect((await p.get("/collection/fusions?levels=5")).body.consumed).toBe(0);
  });
});

describe("très grosses collections (plus de 65 535 cartes)", () => {
  it("les doublons, l'aperçu de fusion et le recyclage passent au-delà de la limite de paramètres de Postgres", async () => {
    const p = await signUp(app);
    const [card] = await freshCollection(p);
    // 70 000 copies d'un même article : la liste des exemplaires libres dépasse les 65 535 paramètres d'une requête.
    await ctx.db.execute(sql`
      insert into card_instances (owner_id, card_id, season, rarity, atk, def, source)
      select owner_id, card_id, season, rarity, atk, def, source
      from card_instances, generate_series(1, 70000)
      where id = ${card!.instanceId}
    `);

    const dups = await p.get("/collection/duplicates");
    expect(dups.status).toBe(200);
    expect(dups.body.instanceIds.length).toBeGreaterThanOrEqual(70000);

    expect((await p.get("/collection/fusions")).status).toBe(200);

    const batch = (dups.body.instanceIds as number[]).slice(0, 500);
    const recycled = await p.post("/collection/recycle", { instanceIds: batch });
    expect(recycled.status).toBe(200);
    expect(recycled.body.gain).toBeGreaterThan(0);

    await ctx.db.delete(ci).where(eq(ci.ownerId, p.userId));
  }, 120_000);
});
