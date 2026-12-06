import { describe } from "vitest";
import { conformance } from "../conformance";
import { slackInteractivity } from "./slack-interactivity";

describe("the slack-interactivity preset", () => {
  conformance(slackInteractivity);
});
