import { defineBriefkasten } from "briefkasten";
import { fake } from "./fake-adapter.mjs";

export default defineBriefkasten({
  mode: "single",
  server: { port: 18083 },
  sources: { ci: fake("ci-secret") },
});
