import { describe } from "vitest";
import { conformance } from "../conformance";
import { supabase } from "./supabase";

describe("the supabase preset", () => {
  conformance(supabase);
});
