import { render } from "preact";
import "./index.css";
import { App } from "./app.tsx";
import { writeAppManifest } from "./lib/appManifest";
import { BUS_VERSION } from "./lib/sharedBus";
import { startBooksBackupPublisher } from "./lib/booksBackupPublisher";
import { startBooksMcp } from "./lib/mcpProvider";
import { moveOldSharedIdentity } from "./lib/sharedIdentity";
import { consumeDeviceLink } from "./lib/vault/link";

import { getLocale } from "./lib/locale";

document.documentElement.lang = getLocale();

const initialVaultCode = consumeDeviceLink();
render(<App initialVaultCode={initialVaultCode} />, document.getElementById("app")!);

writeAppManifest({
  app: "tc-books",
  busVersion: BUS_VERSION,
  publishes: ["books-backup"],
  consumes: [],
  reads: [],
});

// Mirror every ledger change into tc-storage's drive (encrypted, debounced).
startBooksBackupPublisher();

// Reconnect MCP if the user has left it enabled.
startBooksMcp();

void moveOldSharedIdentity();
