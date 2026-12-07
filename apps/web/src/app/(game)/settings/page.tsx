"use client";

import { AutoRecycle } from "@/components/AutoRecycle";
import { avatarImage, AVATARS, type MeDTO } from "@palacards/shared";
import { Download, ImageUp, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";
import { Avatar } from "@/components/Avatar";
import { SoundNote, SoundSettings } from "@/components/SoundSettings";
import { ConfirmDialog } from "@/components/ui";
import { api, API_BASE, ApiError, BASE_PATH } from "@/lib/api";
import { prepareAvatar } from "@/lib/avatar-image";
import { authClient, authErrorMessage } from "@/lib/auth-client";
import { useAuthMode } from "@/lib/auth-mode";
import { fmt, reasonLabel, relative } from "@/lib/format";
import { useMe } from "@/lib/game";
import { setTheme, useTheme } from "@/lib/theme";

const GROUPS: Record<string, string> = {
  market: "Marché (enchères, ventes, wishlist)",
  trades: "Échanges",
  social: "Amis, guilde et portfolios partagés",
  battles: "Duels",
  packs: "Stock de paquets plein",
  achievements: "Succès",
};
const THEMES = [
  { value: "system", label: "Comme le système" },
  { value: "light", label: "Clair" },
  { value: "dark", label: "Sombre" },
] as const;
const SPEEDS = [
  { value: "normal", label: "Animée" },
  { value: "fast", label: "Rapide" },
  { value: "instant", label: "Instantanée" },
] as const;
function Section({ title, id, children }: { title: string; id?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20">
      <h2 className="section-title mt-0">{title}</h2>
      {children}
    </section>
  );
}

/** Filtres d'images : un interrupteur par thème (arthropodes d'origine, puis blessures et nudité, coupés par défaut). */
const IMAGE_FILTERS: {
  key: "hideArthropods" | "hideGore" | "hideNudity";
  label: string;
  hint: string;
  on: string;
  off: string;
}[] = [
  {
    key: "hideArthropods",
    label: "Flouter les arthropodes",
    hint: "Araignées, scorpions, acariens, insectes, mille-pattes : leur image reste floue jusqu’à ce que tu touches « Afficher ». Les crustacés et les papillons restent visibles.",
    on: "Les arthropodes seront floutés.",
    off: "Images d’arthropodes de nouveau visibles.",
  },
  {
    key: "hideGore",
    label: "Flouter les blessures, le gore et les maladies",
    hint: "Plaies, chirurgie, maladies de peau, cadavres, autopsies… : l’image reste floue jusqu’à ce que tu touches « Afficher ». Aux questions du boss et des duels, ces images ne sont jamais proposées.",
    on: "Les images de blessures et de maladies seront floutées.",
    off: "Images de blessures et de maladies de nouveau visibles.",
  },
  {
    key: "hideNudity",
    label: "Flouter la nudité",
    hint: "Nus en peinture, en sculpture ou en photo, naturisme, anatomie : l’image reste floue jusqu’à ce que tu touches « Afficher ».",
    on: "Les images de nudité seront floutées.",
    off: "Images de nudité de nouveau visibles.",
  },
];

export default function SettingsPage() {
  const { me, mutateMe } = useMe();
  const theme = useTheme();
  const authMode = useAuthMode();
  const [username, setUsername] = useState("");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [deletePassword, setDeletePassword] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const prefs = useSWR<{ group: string; enabled: boolean }[]>("/settings/notifications");
  const history =
    useSWR<{ id: number; delta: number; balanceAfter: number; reason: string; createdAt: string }[]>("/wallet/history");

  async function run(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
    } catch (err) {
      toast.error(err instanceof ApiError || err instanceof Error ? err.message : "Réglage non enregistré.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteAccount() {
    setBusy(true);
    const res = await authClient.deleteUser(authMode?.mode === "sso" ? {} : { password: deletePassword });
    if (res.error) {
      setBusy(false);
      const message = authErrorMessage(res.error.code, res.error.message);
      // Authentik : la suppression exige une connexion récente, on propose de se reconnecter.
      if (res.error.code === "SESSION_EXPIRED") {
        toast.error(message, {
          action: {
            label: "Me reconnecter",
            onClick: async () => {
              await authClient.signOut();
              window.location.assign(`${BASE_PATH}/login?next=${encodeURIComponent("/settings")}`);
            },
          },
        });
      } else toast.error(message);
      return;
    }
    // Rechargement complet : plus aucun cache du compte supprimé. Connexion palawi.fr : on enchaîne sur
    // la suppression du compte Authentik (droit à l'effacement), que le joueur confirme là-bas.
    window.location.assign(
      authMode?.mode === "sso" ? (authMode.deleteAccountUrl ?? authMode.accountUrl) : `${BASE_PATH}/login`,
    );
  }

  if (!me) return <div className="h-96 animate-pulse rounded-xl bg-panel" aria-busy />;

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <h1 className="page-title">Paramètres</h1>

      <Section title="Profil">
        <div className="flex flex-col gap-4">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await mutateMe(api<MeDTO>("/settings/username", { body: { username } }), { revalidate: false });
                setUsername("");
              }, "Pseudo modifié.");
            }}
          >
            <label className="min-w-56 flex-1">
              <span className="label">Pseudo (actuel : {me.displayName})</span>
              <input
                className="field"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Nouveau pseudo"
                maxLength={20}
                autoCapitalize="none"
              />
            </label>
            <button type="submit" className="btn" disabled={busy || username.trim().length < 3}>
              Changer de pseudo
            </button>
          </form>
          <fieldset>
            <legend className="label">Avatar</legend>
            <div className="mb-4 flex flex-wrap items-center gap-4">
              <Avatar name={me.displayName} avatar={me.avatar} size="lg" />
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap gap-2">
                  <label
                    className="btn btn-sm cursor-pointer has-[:disabled]:cursor-default has-[:disabled]:opacity-50 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent"
                    aria-busy={busy}
                  >
                    <ImageUp aria-hidden className="size-4" />
                    {avatarImage(me.avatar) ? "Changer de photo" : "Importer une photo"}
                    <input
                      type="file"
                      accept="image/*"
                      className="sr-only"
                      disabled={busy}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (!file) return;
                        void run(async () => {
                          const image = await prepareAvatar(file);
                          await mutateMe(api<MeDTO>("/me/avatar", { method: "PUT", body: { image } }), {
                            revalidate: false,
                          });
                        }, "Photo de profil mise à jour.");
                      }}
                    />
                  </label>
                  {avatarImage(me.avatar) && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={busy}
                      onClick={() =>
                        run(
                          () => mutateMe(api<MeDTO>("/me/avatar", { method: "DELETE" }), { revalidate: false }),
                          "Photo retirée.",
                        )
                      }
                    >
                      <Trash2 aria-hidden className="size-4" />
                      Retirer la photo
                    </button>
                  )}
                </div>
                <p className="text-xs text-muted">Recadrée en carré au centre. Ou choisis un emblème :</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                aria-pressed={!me.avatar}
                className="rounded-full p-0.5 transition-shadow duration-150 hover:ring-2 hover:ring-line-strong aria-pressed:ring-2 aria-pressed:ring-accent"
                onClick={() =>
                  run(
                    () =>
                      mutateMe(api<MeDTO>("/me/settings", { method: "PATCH", body: { avatar: null } }), {
                        revalidate: false,
                      }),
                    "Avatar mis à jour.",
                  )
                }
                aria-label="Initiale du pseudo"
              >
                <Avatar name={me.displayName} avatar={null} size="sm" />
              </button>
              {AVATARS.map((a) => (
                <button
                  key={a}
                  type="button"
                  aria-pressed={me.avatar === a}
                  className="grid size-9 place-items-center rounded-full border border-line-strong text-lg aria-pressed:border-accent aria-pressed:bg-accent/15"
                  onClick={() =>
                    run(
                      () =>
                        mutateMe(api<MeDTO>("/me/settings", { method: "PATCH", body: { avatar: a } }), {
                          revalidate: false,
                        }),
                      "Avatar mis à jour.",
                    )
                  }
                >
                  {a}
                </button>
              ))}
            </div>
          </fieldset>
        </div>
      </Section>

      <Section title="Mot de passe">
        {authMode?.mode === "sso" ? (
          <p className="text-sm text-muted">
            Ton mot de passe et ta double authentification se gèrent sur ton compte palawi.fr.{" "}
            <a href={authMode.accountUrl} className="article-link" target="_blank" rel="noreferrer">
              Ouvrir mon compte
            </a>
          </p>
        ) : (
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const res = await authClient.changePassword({
                  currentPassword: current,
                  newPassword: next,
                  revokeOtherSessions: true,
                });
                if (res.error) throw new Error(authErrorMessage(res.error.code, "Mot de passe actuel incorrect."));
                setCurrent("");
                setNext("");
              }, "Mot de passe modifié. Tes autres sessions sont déconnectées.");
            }}
          >
            <label>
              <span className="label">Mot de passe actuel</span>
              <input
                type="password"
                className="field"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
              />
            </label>
            <label>
              <span className="label">Nouveau (8 caractères min.)</span>
              <input
                type="password"
                className="field"
                autoComplete="new-password"
                value={next}
                onChange={(e) => setNext(e.target.value)}
                minLength={8}
              />
            </label>
            <button type="submit" className="btn" disabled={busy || !current || next.length < 8}>
              Modifier
            </button>
          </form>
        )}
      </Section>

      <Section title="Apparence">
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Thème">
          {THEMES.map((t) => (
            <button
              key={t.value}
              type="button"
              role="radio"
              aria-checked={theme === t.value}
              className="chip h-9 px-4 aria-checked:border-accent aria-checked:bg-accent aria-checked:text-accent-ink"
              onClick={() => setTheme(t.value)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-faint">Enregistré sur cet appareil.</p>
      </Section>

      <Section title="Sons" id="sons">
        <SoundSettings />
        <SoundNote />
      </Section>

      <Section title="Ouverture des paquets">
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Vitesse d'ouverture">
          {SPEEDS.map((s) => (
            <button
              key={s.value}
              type="button"
              role="radio"
              aria-checked={me.animationSpeed === s.value}
              className="chip h-9 px-4 aria-checked:border-accent aria-checked:bg-accent aria-checked:text-accent-ink"
              onClick={() =>
                run(
                  () =>
                    mutateMe(api<MeDTO>("/me/settings", { method: "PATCH", body: { animationSpeed: s.value } }), {
                      revalidate: false,
                    }),
                  "Réglage enregistré.",
                )
              }
            >
              {s.label}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Confort">
        <div className="flex flex-col gap-2">
          {IMAGE_FILTERS.map((f) => (
            <label
              key={f.key}
              className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-line bg-panel px-3 py-2.5"
            >
              <span className="min-w-0">
                <span className="block">{f.label}</span>
                <span className="mt-0.5 block text-xs text-faint">{f.hint}</span>
              </span>
              <input
                type="checkbox"
                className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
                checked={me[f.key]}
                onChange={(e) => {
                  const on = e.target.checked;
                  void run(
                    () =>
                      mutateMe(api<MeDTO>("/me/settings", { method: "PATCH", body: { [f.key]: on } }), {
                        optimisticData: (m) => (m ? { ...m, [f.key]: on } : m!),
                        revalidate: false,
                      }),
                    on ? f.on : f.off,
                  );
                }}
              />
            </label>
          ))}
          <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-line bg-panel px-3 py-2.5">
            <span className="min-w-0">
              <span className="block">Upgrader sans animation</span>
              <span className="mt-0.5 block text-xs text-faint">
                L’aiguille s’arrête tout de suite sur le tirage et la carte gagnée s’affiche face visible. Les chances
                et le résultat ne changent pas.
              </span>
            </span>
            <input
              type="checkbox"
              className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
              checked={me.quickUpgrade}
              onChange={(e) => {
                const quickUpgrade = e.target.checked;
                void run(
                  () =>
                    mutateMe(api<MeDTO>("/me/settings", { method: "PATCH", body: { quickUpgrade } }), {
                      optimisticData: (m) => (m ? { ...m, quickUpgrade } : m!),
                      revalidate: false,
                    }),
                  quickUpgrade ? "L’Upgrader ira droit au résultat." : "L’aiguille de l’Upgrader tourne de nouveau.",
                );
              }}
            />
          </label>
          <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-line bg-panel px-3 py-2.5">
            <span className="min-w-0">
              <span className="block">Confirmer avant de recycler</span>
              <span className="mt-0.5 block text-xs text-faint">
                Le bouton « Recycler » d’une carte tout juste tirée ouvre une fenêtre de confirmation, avec sa rareté et
                les points wiki gagnés. Dans la collection et sur les fiches, la confirmation est toujours demandée ; le
                recyclage automatique n’est pas concerné.
              </span>
            </span>
            <input
              type="checkbox"
              className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
              checked={me.confirmRecycle}
              onChange={(e) => {
                const confirmRecycle = e.target.checked;
                void run(
                  () =>
                    mutateMe(api<MeDTO>("/me/settings", { method: "PATCH", body: { confirmRecycle } }), {
                      optimisticData: (m) => (m ? { ...m, confirmRecycle } : m!),
                      revalidate: false,
                    }),
                  confirmRecycle
                    ? "Chaque recyclage te demandera confirmation."
                    : "Les cartes d’un paquet se recyclent de nouveau en un clic.",
                );
              }}
            />
          </label>
        </div>
      </Section>

      <Section title="Confidentialité">
        <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-line bg-panel px-3 py-2.5">
          <span className="min-w-0">
            <span className="block">Partager mes tags</span>
            <span className="mt-0.5 block text-xs text-faint">
              Sur ton profil et pendant un échange, les autres joueurs peuvent filtrer ta collection par tes tags. Tes
              tags restent privés tant que la case n’est pas cochée.
            </span>
          </span>
          <input
            type="checkbox"
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
            checked={me.publicTags}
            onChange={(e) => {
              const publicTags = e.target.checked;
              void run(
                () =>
                  mutateMe(api<MeDTO>("/me/settings", { method: "PATCH", body: { publicTags } }), {
                    optimisticData: (m) => (m ? { ...m, publicTags } : m!),
                    revalidate: false,
                  }),
                publicTags ? "Tes tags sont partagés." : "Tes tags restent privés.",
              );
            }}
          />
        </label>
      </Section>

      <Section title="Recyclage automatique">
        <AutoRecycle />
      </Section>

      <Section title="Notifications">
        <label className="mb-3 flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-line bg-panel px-3 py-2.5">
          <span className="min-w-0">
            <span className="block">Afficher les notifications pop-up</span>
            <span className="mt-0.5 block text-xs text-faint">
              Une bulle s’affiche quelques secondes quand une notification arrive ou qu’un pote tire une Légendaire ;
              ferme-la d’un clic sur sa croix ou d’un balayage. Décochée, plus aucune bulle ni bruitage : tout reste
              dans l’onglet « Notifications », avec son compteur, et dans le fil.
            </span>
          </span>
          <input
            type="checkbox"
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
            checked={me.notificationToasts}
            onChange={(e) => {
              const notificationToasts = e.target.checked;
              void run(
                () =>
                  mutateMe(api<MeDTO>("/me/settings", { method: "PATCH", body: { notificationToasts } }), {
                    optimisticData: (m) => (m ? { ...m, notificationToasts } : m!),
                    revalidate: false,
                  }),
                notificationToasts
                  ? "Les notifications s’afficheront de nouveau en pop-up."
                  : "Plus de pop-up : tes notifications t’attendent dans l’onglet « Notifications ».",
              );
            }}
          />
        </label>
        <p className="mb-2 text-sm text-muted">Notifications à recevoir :</p>
        <ul className="flex flex-col divide-y divide-line rounded-xl border border-line bg-panel">
          {(prefs.data ?? []).map((p) => (
            <li key={p.group}>
              <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5">
                <span>{GROUPS[p.group] ?? p.group}</span>
                <input
                  type="checkbox"
                  className="size-4 accent-[var(--color-accent)]"
                  checked={p.enabled}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    void run(async () => {
                      // Mise à jour optimiste, un seul groupe envoyé (le serveur fusionne).
                      await prefs.mutate(
                        async () => {
                          await api("/settings/notifications", { method: "PUT", body: { [p.group]: enabled } });
                          return undefined;
                        },
                        {
                          optimisticData: (cur) =>
                            (cur ?? []).map((x) => (x.group === p.group ? { ...x, enabled } : x)),
                          populateCache: false,
                          revalidate: true,
                          rollbackOnError: true,
                        },
                      );
                    }, "Préférences enregistrées.");
                  }}
                />
              </label>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Portefeuille" id="wallet">
        <p className="tnum mb-3 text-sm text-muted">
          Solde : <strong className="text-text">{fmt(me.wallet.balance)} PW</strong>, dont {fmt(me.wallet.locked)}{" "}
          bloqués dans des enchères ou des échanges.
        </p>
        {history.data?.length ? (
          <table className="tnum w-full text-sm">
            <tbody>
              {history.data.map((l) => (
                <tr key={l.id} className="border-b border-line">
                  <td className="py-1.5 pr-3 text-faint">{relative(l.createdAt)}</td>
                  <td className="py-1.5 pr-3">{reasonLabel(l.reason)}</td>
                  <td className={`py-1.5 pr-3 text-right font-semibold ${l.delta > 0 ? "text-good" : "text-danger"}`}>
                    {l.delta > 0 ? "+" : ""}
                    {fmt(l.delta)}
                  </td>
                  <td className="py-1.5 text-right text-faint">{fmt(l.balanceAfter)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-sm text-faint">Aucun mouvement.</p>
        )}
      </Section>

      <Section title="Mes données" id="donnees">
        <p className="mb-3 max-w-prose text-sm text-muted">
          Tout ce que le jeu garde sur toi (compte, sessions, cartes, historique, échanges, messages…) dans un fichier
          JSON.{" "}
          <Link href="/confidentialite" className="article-link">
            Politique de confidentialité
          </Link>
        </p>
        <a className="btn" href={`${API_BASE}/me/export`} download>
          <Download aria-hidden className="size-4" />
          Télécharger mes données
        </a>

        <form
          className="mt-6 flex flex-col gap-3 rounded-xl border border-danger/40 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            setConfirmDelete(true);
          }}
        >
          <h3 className="font-display text-xl uppercase leading-none">Supprimer mon compte</h3>
          <p className="max-w-prose text-sm text-muted">
            Définitif et immédiat : cartes, points wiki, historique, amis et messages sont effacés. Tes ventes sans
            offre, échanges et défis en attente sont annulés ; si tu diriges une guilde, elle passe à un autre membre.
            {authMode?.mode === "sso" &&
              " Tu arrives ensuite sur auth.palawi.fr pour supprimer aussi ton compte palawi.fr (mot de passe" +
                " demandé) ; tu peux t'arrêter là si tu veux le garder pour d'autres apps."}
          </p>
          <div className="flex flex-wrap items-end gap-2">
            {authMode?.mode !== "sso" && (
              <label className="min-w-56 flex-1">
                <span className="label">Mot de passe</span>
                <input
                  type="password"
                  className="field"
                  autoComplete="current-password"
                  value={deletePassword}
                  onChange={(e) => setDeletePassword(e.target.value)}
                />
              </label>
            )}
            <button
              type="submit"
              className="btn btn-danger"
              disabled={busy || !authMode || (authMode.mode !== "sso" && !deletePassword)}
            >
              <Trash2 aria-hidden className="size-4" />
              Supprimer mon compte
            </button>
          </div>
        </form>
        <ConfirmDialog
          open={confirmDelete}
          title="Supprimer ton compte ?"
          confirmLabel="Oui, tout supprimer"
          danger
          onConfirm={() => void deleteAccount()}
          onClose={() => setConfirmDelete(false)}
        >
          {me.displayName}, ta collection et tout ton historique seront effacés. Impossible de revenir en arrière.
          {authMode?.mode === "sso" &&
            " Ensuite : suppression de ton compte palawi.fr, à confirmer sur auth.palawi.fr."}
        </ConfirmDialog>
      </Section>
    </div>
  );
}
