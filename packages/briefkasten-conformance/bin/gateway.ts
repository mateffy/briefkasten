import { main, stopOn } from "../src/main";

/** The entry of `dist/gateway.mjs`: the command line on this process. */
main(process.argv.slice(2), {
  write: (line) => process.stdout.write(line),
  stopped: stopOn(process, process.stdin),
}).then(
  () => process.exit(0),
  (error: unknown) => {
    process.stderr.write(`${String(error)}\n`);
    process.exit(2);
  },
);
