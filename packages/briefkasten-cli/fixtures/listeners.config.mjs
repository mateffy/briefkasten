import { defineBriefkasten } from "briefkasten";
import { fake } from "./fake-adapter.mjs";

export default defineBriefkasten({
  mode: "single",
  server: { port: 18082, publicUrl: "http://localhost:18082" },
  sources: { ci: fake("ci-secret") },
  tokens: { worker: { scope: "subscribe", token: "worker-token" } },
  listeners: [
    { name: "deploy", on: "*:fake:ci:deploy/**", exec: ["./deploy.sh"], timeoutMs: 1000 },
    { name: "notify", on: ["**"], run: () => undefined, concurrency: "drop", enabled: false },
  ],
});
