"use client";

import { Toaster as Sonner } from "sonner";
import { useResolvedTheme } from "@/lib/theme";
import { PHONE_QUERY, useMediaQuery } from "@/lib/use-media-query";

/**
 * Toasts aux couleurs du thème affiché (y compris un thème forcé différent du système). Sur téléphone,
 * ils descendent sous la barre du haut : en bas, ils couvriraient les boutons du pouce (« Suivante »…).
 * Chacun se ferme d'un clic sur sa croix ou d'un balayage (vers le bord, à gauche ou à droite).
 */
export function Toaster() {
  const phone = useMediaQuery(PHONE_QUERY);
  return (
    <Sonner
      theme={useResolvedTheme()}
      position={phone ? "top-center" : "bottom-center"}
      mobileOffset={{ top: 64, left: 12, right: 12 }}
      closeButton
      swipeDirections={[phone ? "top" : "bottom", "left", "right"]}
      // Couleurs reprises par la croix de fermeture (Sonner la dessine avec ses propres variables).
      style={
        {
          "--normal-bg": "var(--color-panel-2)",
          "--normal-bg-hover": "var(--color-panel)",
          "--normal-border": "var(--color-line-strong)",
          "--normal-border-hover": "var(--color-line-strong)",
          "--normal-text": "var(--color-text)",
          "--gray2": "var(--color-panel)",
          "--gray5": "var(--color-line-strong)",
        } as React.CSSProperties
      }
      toastOptions={{
        closeButtonAriaLabel: "Fermer",
        style: {
          background: "var(--color-panel-2)",
          border: "1px solid var(--color-line-strong)",
          borderRadius: "12px",
          color: "var(--color-text)",
          fontFamily: "var(--font-sans)",
        },
      }}
    />
  );
}
