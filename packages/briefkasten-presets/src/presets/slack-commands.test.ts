import { describe } from "vitest";
import { conformance } from "../conformance";
import { slackCommands } from "./slack-commands";

describe("the slack-commands preset", () => {
  conformance(slackCommands);
});
