export function validBookRoom(roomId: unknown): roomId is string {
  return typeof roomId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(roomId);
}

export function newBookRoom(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
