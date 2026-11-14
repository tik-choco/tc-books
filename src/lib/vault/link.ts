import { consumeVaultLink, parseVaultCode } from "@tik-choco/mistvault";

export function consumeDeviceLink(): string | null {
  const url = new URL(window.location.href);
  if (!url.hash.startsWith("#/")) return consumeVaultLink();

  const body = url.hash.slice(1);
  const separator = body.search(/[?&]/);
  if (separator < 0) return null;
  const route = body.slice(0, separator);
  const delimiter = body[separator];
  const params = new URLSearchParams(body.slice(separator + 1));
  if (!params.has("tc-vault")) return null;

  const code = parseVaultCode(params.get("tc-vault"));
  params.delete("tc-vault");
  const remaining = params.toString();
  url.hash = route + (remaining ? delimiter + remaining : "");
  history.replaceState(history.state, "", url.href);
  return code;
}
