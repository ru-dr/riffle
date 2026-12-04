// The per-score reasons ("why this rank": the features that moved it most), written by the
// explainer (services/explainer). Not built yet: this renders nothing, and the PR page shows its own
// placeholder around it. The explainer's work fills this component; its props are the only contract.
export function ExplanationSlot({ scoreDeliveryId }: { scoreDeliveryId: string }) {
  void scoreDeliveryId;
  return null;
}
