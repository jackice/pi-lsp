import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";

const execFileAsync = promisify(execFile);

export interface JavaCheck {
  ok: boolean;
  javaPath: string;
  javaHome?: string;
  major?: number;
  message: string;
}

export async function checkJava(javaHome: string | undefined, minimumMajor: number): Promise<JavaCheck> {
  const javaPath = javaHome === undefined ? "java" : join(javaHome, "bin", "java");
  try {
    const { stdout, stderr } = await execFileAsync(javaPath, ["-version"], { timeout: 5_000 });
    const output = `${stderr}${stdout}`;
    const match = /version "(\d+)(?:\.(\d+))?/.exec(output);
    if (match === null) {
      return { ok: false, javaPath, ...(javaHome === undefined ? {} : { javaHome }), message: "cannot parse java -version" };
    }
    const major = Number(match[1]) === 1 ? Number(match[2] ?? 0) : Number(match[1]);
    if (major < minimumMajor) {
      return {
        ok: false,
        javaPath,
        ...(javaHome === undefined ? {} : { javaHome }),
        major,
        message: `Java ${major} is too old; JDT LS requires Java ${minimumMajor}+`,
      };
    }
    return {
      ok: true,
      javaPath,
      ...(javaHome === undefined ? {} : { javaHome }),
      major,
      message: `Java ${major}`,
    };
  } catch (error) {
    return {
      ok: false,
      javaPath,
      ...(javaHome === undefined ? {} : { javaHome }),
      message: `java executable not usable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
