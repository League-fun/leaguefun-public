import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("validator runner failure handling", { concurrent: false }, () => {
  test("rejects a pre-existing listener before launching a validator", async () => {
    const fixtures = fixturesFor("occupied");
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(18999, "127.0.0.1", resolve);
    });
    try {
      const result = run(fixtures, fixtures.sleepingValidator, 1);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/EADDRINUSE/);
      expect(existsSync(fixtures.validatorPid)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("fails on a wall-clock readiness deadline and cleans its process group", () => {
    const fixtures = fixturesFor("deadline");
    const result = run(fixtures, fixtures.sleepingValidator, 1);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/after 1 seconds/);
    expectProcessGone(Number(readFileSync(fixtures.validatorPid, "utf8")));
  });

  test("force-kills a TERM-ignoring readiness probe at the deadline", () => {
    const fixtures = fixturesFor("hanging-probe");
    const startedAt = Date.now();
    const result = run(
      fixtures,
      fixtures.sleepingValidator,
      1,
      false,
      undefined,
      fixtures.hangingProbe,
    );
    expect(result.status).not.toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/after 1 seconds/);
    expectProcessGone(Number(readFileSync(fixtures.probePid, "utf8")));
  });

  test("fails closed when the validator exits before readiness", () => {
    const fixtures = fixturesFor("early-exit");
    const result = run(fixtures, fixtures.exitingValidator, 2);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(
      /exited before readiness/,
    );
  });

  test("TERM exits 143 and cleans validator and test descendants", async () => {
    const fixtures = fixturesFor("interrupt");
    const child = spawn(
      "sh",
      ["scripts/run-validator-tests.sh", "regression"],
      {
        cwd: process.cwd(),
        env: environment(fixtures, fixtures.sleepingValidator, 10, true),
        stdio: "ignore",
      },
    );
    await waitForFile(fixtures.validatorPid);
    await waitForFile(fixtures.testPid);
    child.kill("SIGTERM");
    const result = await new Promise<{
      code: number | null;
      signal: string | null;
    }>((resolve) =>
      child.once("close", (code, signal) => resolve({ code, signal })),
    );
    expect(result).toEqual({ code: 143, signal: null });
    expectProcessGone(Number(readFileSync(fixtures.validatorPid, "utf8")));
    expectProcessGone(Number(readFileSync(fixtures.testPid, "utf8")));
  });

  test("cleans a validator descendant after its process-group leader exits", () => {
    const fixtures = fixturesFor("validator-orphan");
    const result = run(fixtures, fixtures.exitingValidatorWithChild, 2);
    expect(result.status).not.toBe(0);
    expectProcessGone(Number(readFileSync(fixtures.validatorChildPid, "utf8")));
  });

  test("cleans a test descendant after its process-group leader exits", () => {
    const fixtures = fixturesFor("test-orphan");
    const result = run(
      fixtures,
      fixtures.sleepingValidator,
      2,
      true,
      fixtures.exitingTestWithChild,
    );
    expect(result.status).toBe(0);
    expectProcessGone(Number(readFileSync(fixtures.testChildPid, "utf8")));
  });

  test("public acceptance rejects every runner override", () => {
    const result = spawnSync("sh", ["scripts/test.sh"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, LF_SOLANA_RUNNER_TEST_MODE: "1" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(
      /rejects runner overrides/i,
    );
  });

  test("TERM during preparation exits 143 and cleans owned descendants", async () => {
    const fixtures = fixturesFor("preparation-term");
    const child = spawn("sh", ["scripts/test-lifecycle.sh", "regression"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        LF_SOLANA_RUNNER_LOCK_NAME: `.preparation-runner-regression.${process.pid}.${fixtures.suffix}`,
        LF_SOLANA_RUNNER_PREPARATION_COMMAND: fixtures.sleepingTest,
      },
      stdio: "ignore",
    });
    await waitForFile(fixtures.testPid);
    child.kill("SIGTERM");
    const result = await new Promise<{
      code: number | null;
      signal: string | null;
    }>((resolve) =>
      child.once("close", (code, signal) => resolve({ code, signal })),
    );
    expect(result).toEqual({ code: 143, signal: null });
    expectProcessGone(Number(readFileSync(fixtures.testPid, "utf8")));
  });
});

function fixturesFor(name: string) {
  const directory = mkdtempSync(join(tmpdir(), `leaguefun-runner-${name}-`));
  temporaryDirectories.push(directory);
  const validatorPid = join(directory, "validator.pid");
  const testPid = join(directory, "test.pid");
  const validatorChildPid = join(directory, "validator-child.pid");
  const testChildPid = join(directory, "test-child.pid");
  const probePid = join(directory, "probe.pid");
  return {
    suffix: directory.slice(-6),
    lock: `.validator-runner-regression.${process.pid}.${name}.${directory.slice(-6)}`,
    validatorPid,
    testPid,
    validatorChildPid,
    testChildPid,
    probePid,
    sleepingValidator: executable(
      directory,
      "validator-sleep",
      `printf '%s' $$ > '${validatorPid}'\nexec sleep 300`,
    ),
    exitingValidator: executable(directory, "validator-exit", "exit 42"),
    exitingValidatorWithChild: executable(
      directory,
      "validator-orphan",
      `sleep 300 &\nprintf '%s' $! > '${validatorChildPid}'\nexit 0`,
    ),
    failingProbe: executable(directory, "probe-fail", "exit 1"),
    hangingProbe: executable(
      directory,
      "probe-hang",
      `printf '%s' $$ > '${probePid}'\ntrap '' TERM\nwhile :; do :; done`,
    ),
    readyProbe: executable(directory, "probe-ready", "exit 0"),
    successfulTest: executable(directory, "test-pass", "exit 0"),
    sleepingTest: executable(
      directory,
      "test-sleep",
      `printf '%s' $$ > '${testPid}'\nexec sleep 300`,
    ),
    exitingTestWithChild: executable(
      directory,
      "test-orphan",
      `sleep 300 &\nprintf '%s' $! > '${testChildPid}'\nexit 0`,
    ),
  };
}

function executable(directory: string, name: string, body: string): string {
  const path = join(directory, name);
  writeFileSync(path, `#!/bin/sh\nset -eu\n${body}\n`);
  chmodSync(path, 0o700);
  return path;
}

function environment(
  fixtures: ReturnType<typeof fixturesFor>,
  validator: string,
  deadline: number,
  ready = false,
  testCommand?: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LF_SOLANA_RUNNER_LOCK_NAME: fixtures.lock,
    LF_SOLANA_RUNNER_VALIDATOR_COMMAND: validator,
    LF_SOLANA_RUNNER_PROBE_COMMAND: ready
      ? fixtures.readyProbe
      : fixtures.failingProbe,
    LF_SOLANA_RUNNER_TEST_COMMAND:
      testCommand ?? (ready ? fixtures.sleepingTest : fixtures.successfulTest),
    LF_SOLANA_RUNNER_READINESS_SECONDS: String(deadline),
  };
}

function run(
  fixtures: ReturnType<typeof fixturesFor>,
  validator: string,
  deadline: number,
  ready = false,
  testCommand?: string,
  probeCommand?: string,
) {
  return spawnSync("sh", ["scripts/run-validator-tests.sh", "regression"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...environment(fixtures, validator, deadline, ready, testCommand),
      ...(probeCommand === undefined
        ? {}
        : { LF_SOLANA_RUNNER_PROBE_COMMAND: probeCommand }),
    },
    timeout: 10_000,
  });
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${path}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function expectProcessGone(pid: number): void {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        return;
      }
      throw error;
    }

    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
      if (state === "Z") {
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new Error(`process ${pid} is still executing`);
}
