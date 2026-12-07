import { metaTest } from "@briefkasten/testing/meta";
import config from "../vitest.config";

metaTest({
  root: new URL("..", import.meta.url),
  config,
});
