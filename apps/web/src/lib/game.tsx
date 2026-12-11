"use client";

import type { ClientToServerEvents, MeDTO, ServerToClientEvents } from "@palacards/shared";
import { RARITY_LABELS } from "@palacards/game";
import { useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { io, type Socket } from "socket.io-client";
import useSWR, { SWRConfig, type KeyedMutator } from "swr";
import { toast } from "sonner";
import { api, API_URL, ApiError, fetcher, SOCKET_PATH } from "./api";
import { describe } from "./notifications";
import { play, unlockAudioOnGestures, type Sfx } from "./sfx";
import { setImageThemes } from "./image-filters";
import { pushMedia } from "./media";

type GameSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

interface GameContextValue {
  socket: GameSocket | null;
  /** Incrémenté à chaque (re)connexion : les abonnements aux salles doivent être refaits. */
  connection: number;
  me: MeDTO | undefined;
  mutateMe: KeyedMutator<MeDTO>;
  /** Retient les nouvelles (voir `useHoldNews`) ; renvoie la fonction qui les relâche. */
  holdNews: () => () => void;
  /** Lance `fn` tout de suite, ou à la fin de la retenue en cours. */
  afterHold: (fn: () => void) => void;
  /** Met en attente les toasts d'ambiance (voir `useQuietToasts`) ; renvoie la fonction qui les relâche. */
  quietToasts: () => () => void;
}

/**
 * Événements qui pourraient trahir le lot d'un tirage en cours (solde, paquets, succès, quêtes, fil) :
 * retenus pendant l'animation d'une roue ou de l'upgrader.
 */
const NEWS_EVENTS = new Set<keyof ServerToClientEvents>([
  "wallet:update",
  "packs:update",
  "notification:new",
  "progress:update",
  "feed:new",
]);

const GameContext = createContext<GameContextValue | null>(null);

function useGame(): GameContextValue {
  const ctx = useContext(GameContext);
  if (!ctx) throw new Error("GameProvider manquant");
  return ctx;
}

export const useMe = () => {
  const { me, mutateMe } = useGame();
  return { me, mutateMe };
};
export const useSocket = () => useGame().socket;
export const useConnection = () => useGame().connection;

/**
 * Suspense d'un tirage : `hold()` fige le profil affiché (solde, paquets, compteurs du menu) et met de côté
 * les notifications et nouvelles en direct jusqu'à l'appel de la fonction renvoyée, à la fin de l'animation.
 * Le serveur a déjà tout enregistré : seul l'affichage attend. Relâché aussi si la page est quittée.
 */
export function useHoldNews() {
  const { holdNews } = useGame();
  const release = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      release.current?.();
      release.current = null;
    },
    [],
  );
  const hold = useCallback(() => {
    release.current?.();
    const done = holdNews();
    const once = () => {
      if (release.current !== once) return;
      release.current = null;
      done();
    };
    release.current = once;
    return once;
  }, [holdNews]);
  return hold;
}

/**
 * Tant que `active` est vrai, les toasts d'ambiance (notifications, gros tirages des potes) attendent : sur
 * téléphone, ils couvriraient la pile de cartes en cours d'ouverture. Ils s'affichent dès que `active`
 * repasse à faux ou que le composant est démonté. Rien d'autre n'attend (solde, compteurs, duels).
 */
export function useQuietToasts(active: boolean) {
  const { quietToasts } = useGame();
  useEffect(() => (active ? quietToasts() : undefined), [active, quietToasts]);
}

/** Écoute un événement temps réel tant que le composant est monté. */
export function useSocketEvent<E extends keyof ServerToClientEvents>(event: E, handler: ServerToClientEvents[E]) {
  const { socket, afterHold } = useGame();
  const onEvent = useEffectEvent((...args: Parameters<ServerToClientEvents[E]>) => {
    (handler as (...a: Parameters<ServerToClientEvents[E]>) => void)(...args);
  });
  useEffect(() => {
    if (!socket) return;
    const listener = ((...args: Parameters<ServerToClientEvents[E]>) =>
      NEWS_EVENTS.has(event) ? afterHold(() => onEvent(...args)) : onEvent(...args)) as never;
    socket.on(event, listener);
    return () => {
      socket.off(event, listener);
    };
  }, [socket, event, afterHold]);
}

/** Bruitages des notifications reçues en direct (les autres restent silencieuses). */
const NOTIFICATION_SFX: Partial<Record<string, Sfx>> = {
  achievement: "achievement",
  achievement_backfill: "achievement",
  title_won: "achievement",
  quest_completed: "coin",
  pass_level: "achievement",
  community_goal: "achievement",
  boss_killed: "victory",
  boss_phase: "victory",
  boss_mvp: "achievement",
  guild_objective: "achievement",
  auction_sold: "coin",
  auction_won: "coin",
};

/**
 * Durée d'affichage des pop-up d'ambiance (notifications, gros tirages des potes), plus courte que celle
 * de Sonner (4 s) : elles disent « il s'est passé quelque chose », le détail reste dans l'onglet.
 */
export const AMBIENT_TOAST_MS = 3000;

/**
 * Session de jeu : profil (`/me`), connexion Socket.IO unique et mises à jour en direct
 * du solde, du stock de paquets et des compteurs de non-lus.
 */
export function GameProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [socket, setSocket] = useState<GameSocket | null>(null);
  const [connection, setConnection] = useState(0);
  const { data: me, mutate: mutateMe, error } = useSWR<MeDTO>("/me", fetcher);
  const meId = useRef<string | null>(null);
  useEffect(() => {
    meId.current = me?.id ?? null;
  }, [me?.id]);

  // Retenue des nouvelles pendant un tirage (voir `useHoldNews`) : profil figé et événements en file.
  const latestMe = useRef(me);
  useEffect(() => {
    latestMe.current = me;
  }, [me]);
  const holds = useRef(0);
  const held = useRef<(() => void)[]>([]);
  const [frozenMe, setFrozenMe] = useState<MeDTO | null>(null);
  const afterHold = useCallback((fn: () => void) => {
    if (holds.current) held.current.push(fn);
    else fn();
  }, []);
  const holdNews = useCallback(() => {
    if (holds.current++ === 0) setFrozenMe(latestMe.current ?? null);
    return () => {
      if (--holds.current > 0) return;
      setFrozenMe(null);
      const queue = held.current;
      held.current = [];
      for (const fn of queue) fn();
    };
  }, []);

  // Toasts d'ambiance en attente (voir `useQuietToasts`).
  const quiet = useRef(0);
  const quieted = useRef<(() => void)[]>([]);
  const afterQuiet = useCallback((fn: () => void) => {
    if (quiet.current) quieted.current.push(fn);
    else fn();
  }, []);
  const quietToasts = useCallback(() => {
    quiet.current++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--quiet.current > 0) return;
      const queue = quieted.current;
      quieted.current = [];
      for (const fn of queue) fn();
    };
  }, []);

  useEffect(() => {
    if (error instanceof ApiError && error.status === 401) router.replace("/login");
  }, [error, router]);

  // Les navigateurs n'autorisent le son qu'après un geste : on (re)lance l'audio aux gestes du joueur.
  useEffect(() => unlockAudioOnGestures(), []);

  useEffect(() => {
    const s: GameSocket = io(API_URL || undefined, { path: SOCKET_PATH, withCredentials: true });
    // Relecture complète de /me regroupée : une rafale d'événements (upgrade en série : un par lot, libérés
    // d'un coup après l'animation) faisait jusqu'à 300 relectures en une seconde, qui ralentissaient tout le jeu.
    let meTimer: ReturnType<typeof setTimeout> | null = null;
    const refreshMe = () => {
      meTimer ??= setTimeout(() => {
        meTimer = null;
        void mutateMe();
      }, 800);
    };
    // Nouvelles d'un tirage : rien ne doit s'afficher avant la fin de son animation.
    const news =
      <A extends unknown[]>(fn: (...a: A) => void) =>
      (...a: A) =>
        afterHold(() => fn(...a));
    s.on(
      "wallet:update",
      news((wallet) => void mutateMe((m) => (m ? { ...m, wallet } : m), { revalidate: false })),
    );
    s.on(
      "packs:update",
      news((packs) => void mutateMe((m) => (m ? { ...m, packs } : m), { revalidate: false })),
    );
    s.on(
      "notification:new",
      news((n) => {
        void mutateMe((m) => (m ? { ...m, unreadNotifications: n.unread } : m), { revalidate: false });
        const { text, href } = describe(n);
        afterQuiet(() => {
          // Pop-up coupées dans les Paramètres : la notification reste dans l'onglet (et son compteur), sans bruit.
          if (latestMe.current?.notificationToasts === false) return;
          const sound = NOTIFICATION_SFX[n.type];
          if (sound) play(sound);
          toast(text, {
            duration: AMBIENT_TOAST_MS,
            action: { label: "Voir", onClick: () => router.push(href) },
          });
        });
      }),
    );
    s.on("message:new", refreshMe);
    // Défi accepté : le duel attend le challenger sur son écran (2 minutes pour le rejoindre).
    s.on("battle:update", ({ battleId, started, opponent, matched }) => {
      if (!started || window.location.pathname.endsWith(`/battle/${battleId}`)) return;
      play("deal");
      // Adversaire trouvé dans la file pendant que le joueur attend sur la page Bataille : il y va directement.
      if (matched && window.location.pathname.endsWith("/battle")) {
        router.push(`/battle/${battleId}`);
        return;
      }
      toast(
        matched ? `Adversaire trouvé : ${opponent ?? "?"} !` : `${opponent ?? "Ton adversaire"} a accepté ton duel !`,
        {
          duration: 30_000,
          action: { label: "Rejoindre", onClick: () => router.push(`/battle/${battleId}`) },
        },
      );
    });
    // File de matchmaking : pastille « Bataille » du menu (les autres joueurs qui attendent).
    s.on("battle:queue", ({ waiting }) => {
      void mutateMe((m) => (m ? { ...m, battleQueue: waiting.filter((id) => id !== m.id).length } : m), {
        revalidate: false,
      });
    });
    s.on("card:media", (m) => {
      if (m.imageThemes) setImageThemes(m.cardId, m.imageThemes);
      else if (m.arthropod !== undefined) setImageThemes(m.cardId, m.arthropod ? ["arthropods"] : []);
      pushMedia(m);
    });
    // Quêtes, passe, succès : les compteurs du menu suivent.
    s.on("progress:update", news(refreshMe));
    // Boss du jour : la phase en cours suit les coups de toute la bande.
    s.on("boss:update", (b) => {
      if (b.fell.length)
        void mutateMe((m) => (m ? { ...m, boss: { ...m.boss, phase: b.phase } } : m), { revalidate: false });
    });
    // Gros tirage d'un pote (Légendaire ou brillante) : on le dit à toute la bande.
    s.on(
      "feed:new",
      news((item) => {
        if (item.user.id === meId.current) return;
        if (item.card.rarity !== "L" && !item.card.shiny) return;
        const what = `${RARITY_LABELS[item.card.rarity]}${item.card.shiny ? " brillante" : ""}`;
        const verb = item.source === "shop" ? "a acheté en boutique" : "a tiré";
        afterQuiet(() => {
          // Comme les notifications : pop-up coupées, le tirage reste visible dans le fil.
          if (latestMe.current?.notificationToasts === false) return;
          toast(`${item.user.name} ${verb} ${item.card.title} (${what}) !`, {
            duration: AMBIENT_TOAST_MS,
            action: { label: "Voir", onClick: () => router.push("/feed") },
          });
        });
      }),
    );
    // Exposé aux composants une fois connecté ; après une coupure, on relit l'état manqué.
    s.on("connect", () => {
      setSocket(s);
      setConnection((c) => c + 1);
      void mutateMe();
    });
    return () => {
      if (meTimer) clearTimeout(meTimer);
      s.disconnect();
    };
  }, [mutateMe, router, afterHold, afterQuiet]);

  // Bonus de connexion du jour, réclamé une fois par chargement (le serveur l'accorde une fois par jour).
  // Aussi au retour sur l'onglet et après une reconnexion : un onglet ouvert passé minuit le touche.
  const loggedIn = !!me;
  useEffect(() => {
    if (!loggedIn) return;
    const claim = () =>
      api<{ claimed: boolean; reward?: number; streak?: number }>("/daily", { method: "POST" })
        .then((r) => {
          if (!r.claimed) return;
          play("coin");
          toast.success(
            `Bonus du jour : +${r.reward} PW${r.streak && r.streak > 1 ? ` (série de ${r.streak} jours)` : ""}`,
          );
        })
        .catch(() => {});
    void claim();
    const onVisible = () => document.visibilityState === "visible" && void claim();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [loggedIn, connection]);

  return (
    <GameContext.Provider
      value={{ socket, connection, me: frozenMe ?? me, mutateMe, holdNews, afterHold, quietToasts }}
    >
      {children}
    </GameContext.Provider>
  );
}

export function SwrProvider({ children }: { children: ReactNode }) {
  return (
    <SWRConfig
      value={{
        // Cache propre à la session : rien ne survit à une déconnexion (sortie des pages de jeu).
        provider: () => new Map(),
        fetcher,
        revalidateOnFocus: true,
        shouldRetryOnError: (err) => !(err instanceof ApiError && err.status < 500),
      }}
    >
      {children}
    </SWRConfig>
  );
}
