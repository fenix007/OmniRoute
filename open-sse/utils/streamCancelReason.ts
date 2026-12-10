export function formatStreamCancelReason(reason: unknown): string {
  if (Array.isArray(reason)) {
    const parts = reason
      .map((entry) => formatStreamCancelReason(entry))
      .filter((part) => part && part !== "cancelled");
    return parts.length > 0 ? parts.join(", ") : "cancelled";
  }
  if (typeof reason === "string") {
    const trimmed = reason.trim();
    return trimmed || "cancelled";
  }
  if (reason instanceof Error && reason.message) {
    return reason.message;
  }
  return "cancelled";
}
