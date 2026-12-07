import { expect, test } from "@playwright/test";
import { apiCall, newPlayer } from "./helpers";

test("notifications pop-up : fermeture d'un clic, puis option coupée", async ({ browser }) => {
  const bob = await newPlayer(browser, "pop");
  const alice = await newPlayer(browser, "popa");
  const carol = await newPlayer(browser, "popc");
  const toasts = bob.page.locator("[data-sonner-toast]");

  // Option activée (par défaut) : la demande d'ami s'affiche en pop-up, que la croix referme.
  await apiCall(alice.page, "POST", "/friends", { username: bob.name });
  const fromAlice = toasts.filter({ hasText: `${alice.name} veut t'ajouter en ami.` });
  await expect(fromAlice).toBeVisible();
  await fromAlice.getByRole("button", { name: "Fermer" }).click();
  await expect(fromAlice).toHaveCount(0);

  // Option coupée : réglage mémorisé, même après rechargement.
  await bob.page.goto("settings");
  const option = bob.page.getByRole("checkbox", { name: /Afficher les notifications pop-up/ });
  await expect(option).toBeChecked();
  await option.uncheck();
  await expect(bob.page.getByText(/Plus de pop-up/)).toBeVisible();
  await bob.page.reload();
  await expect(option).not.toBeChecked();

  // Plus aucune pop-up, mais la notification arrive bien (compteur de non-lues).
  await apiCall(carol.page, "POST", "/friends", { username: bob.name });
  await expect(bob.page.getByRole("link", { name: "Notifications (2 non lues)" })).toBeVisible();
  await expect(toasts.filter({ hasText: carol.name })).toHaveCount(0);

  // La liste reste complète.
  await bob.page.goto("notifications");
  await expect(bob.page.getByText(`${alice.name} veut t'ajouter en ami.`)).toBeVisible();
  await expect(bob.page.getByText(`${carol.name} veut t'ajouter en ami.`)).toBeVisible();
});
