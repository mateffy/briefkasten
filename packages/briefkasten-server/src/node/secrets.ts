import { constants } from "node:fs";
import { access, chmod, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { BriefkastenError, recordOf, type SecretStore } from "briefkasten";

/**
 * Where secrets are kept on Node: the environment (read-only), or a JSON file only its owner
 * can read, which the management API writes when it creates a source or rotates its secret.
 */

const FILE_MODE = 0o600;

/** The environment cannot be written: a put or a delete is refused. */
function refuse(): Promise<never> {
  return Promise.reject(
    new BriefkastenError(
      "read_only",
      "secrets come from the environment here, and the environment cannot be written: give a secrets file (secrets: { file }) to keep new ones",
    ),
  );
}

/** The environment's variables as secrets: `{ "$env": "NAME" }` reads one. */
export function envSecrets(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SecretStore {
  return {
    get: (key) => {
      const value = env[key];
      return Promise.resolve(value === undefined || value === "" ? undefined : value);
    },
    put: refuse,
    delete: refuse,
  };
}

const SecretsFile = z.record(z.string(), z.string());

function missing(error: unknown): boolean {
  return recordOf(error)["code"] === "ENOENT";
}

async function writable(path: string): Promise<boolean> {
  try {
    await access(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** A JSON file `{ key: value }`, mode 600, written atomically (a temporary file, then a rename). */
export function fileSecrets(path: string): SecretStore {
  async function read(): Promise<Record<string, string>> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (missing(error)) {
        return {};
      }
      throw error;
    }
    return SecretsFile.parse(JSON.parse(text));
  }

  async function write(values: Record<string, string>): Promise<void> {
    const dir = dirname(path);
    const exists = await access(path).then(
      () => true,
      () => false,
    );
    // The file when it is there, else the directory it is to be made in.
    if (!(await writable(exists ? path : dir))) {
      throw new BriefkastenError(
        "read_only",
        `the secrets file ${path} (or its directory) is not writable: make it writable by the gateway's user`,
      );
    }
    const temporary = join(dir, `.${basename(path)}.${process.pid}.tmp`);
    await writeFile(temporary, `${JSON.stringify(values, undefined, 2)}\n`, { mode: FILE_MODE });
    await chmod(temporary, FILE_MODE);
    await rename(temporary, path);
  }

  return {
    get: async (key) => (await read())[key],
    put: async (key, value) => {
      await write({ ...(await read()), [key]: value });
    },
    delete: async (key) => {
      const values = await read();
      if (key in values) {
        await write(Object.fromEntries(Object.entries(values).filter(([each]) => each !== key)));
      }
    },
  };
}
