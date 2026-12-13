import { describe, expect, it } from "vitest";
import { ROTATION_SLOTS, rotationPlan } from "./rotation.js";

describe("rotationPlan", () => {
  it("remet deux anciens en vente quand rien n'est en vente", () => {
    expect(rotationPlan(0, 0)).toEqual({ start: ROTATION_SLOTS, stop: 0 });
  });

  it("complète un seul nouveau avec un ancien", () => {
    expect(rotationPlan(1, 0)).toEqual({ start: 1, stop: 0 });
    expect(rotationPlan(1, 1)).toEqual({ start: 0, stop: 0 });
  });

  it("ne touche à rien quand la rotation est déjà complète", () => {
    expect(rotationPlan(0, 2)).toEqual({ start: 0, stop: 0 });
  });

  it("complète une rotation entamée", () => {
    expect(rotationPlan(0, 1)).toEqual({ start: 1, stop: 0 });
  });

  it("retire les anciens en trop quand des nouveaux arrivent", () => {
    expect(rotationPlan(1, 2)).toEqual({ start: 0, stop: 1 });
    expect(rotationPlan(2, 2)).toEqual({ start: 0, stop: 2 });
    expect(rotationPlan(3, 1)).toEqual({ start: 0, stop: 1 });
  });

  it("ne remet rien en vente avec deux nouveaux ou plus", () => {
    expect(rotationPlan(2, 0)).toEqual({ start: 0, stop: 0 });
    expect(rotationPlan(5, 0)).toEqual({ start: 0, stop: 0 });
  });
});
