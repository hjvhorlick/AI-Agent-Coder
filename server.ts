import crypto from "node:crypto";
import { attachPreviewUpgrade, createHttpApp } from "./src/httpApp.js";
import { defaultSecretStore } from "./src/secretStore.js";
import { AppService } from "./src/service.js";
import { appDataDir, SettingsStore } from "./src/settings.js";

export const DEFAULT_HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || DEFAULT_HOST;

const API_KEY = crypto.randomBytes(24).toString("base64url");
const dataDir = appDataDir();
const settingsStore = new SettingsStore(undefined, dataDir);
const secretStore = defaultSecretStore(dataDir);
const service = new AppService(settingsStore, secretStore);

const app = createHttpApp(service, API_KEY);

const server = app.listen(PORT, HOST, () => {
  const addr = server.address();
  if (typeof addr === "object" && addr && addr.port) {
    service.preview.setWorkspacePort(addr.port);
  }
  console.log(`AI Coding Assistant listening on http://${HOST}:${PORT}`);
});
attachPreviewUpgrade(server, service);

const cleanupPreview = () => service.preview.killSync();
process.on("exit", cleanupPreview);
process.on("SIGINT", () => {
  cleanupPreview();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanupPreview();
  process.exit(0);
});
