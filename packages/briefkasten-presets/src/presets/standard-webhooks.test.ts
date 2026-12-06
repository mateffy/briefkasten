import { describe } from "vitest";
import { conformance } from "../conformance";
import { standardWebhooks } from "./standard-webhooks";

describe("the standard-webhooks preset", () => {
  conformance(standardWebhooks);
});
