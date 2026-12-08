import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { z } from "zod";
import { FileStateManager, readJsonFile, writeJsonFile } from "./fs.ts";

const testStateSchema = z.object({
  agents: z.record(z.string(), z.string()),
  usage: z.number().optional(),
});

type TestState = z.infer<typeof testStateSchema>;

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "acpella-fs-test-"));
}

test("FileStateManager.set reloads external writes before applying updater", ({
  onTestFinished,
}) => {
  const dir = createTempDir();
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");

  const createManager = () =>
    new FileStateManager<TestState>({
      file,
      parse: (data) => testStateSchema.parse(data),
      defaultValue: () => ({ agents: { test: "test-cmd" } }),
    });

  // Service initializes state and persists it
  const serviceState = createManager();
  serviceState.set((data) => {
    data.usage = 100;
  });

  // External process (e.g. `acpella exec`) writes a new agent before FileWatcher reloads
  const externalState = createManager();
  externalState.set((data) => {
    data.agents["my-agent"] = "my-agent-cmd";
  });

  // Service writes again (e.g. mid-turn `usage_update`) without calling reload() first
  serviceState.set((data) => {
    data.usage = 250;
  });

  const expected: TestState = {
    agents: {
      test: "test-cmd",
      "my-agent": "my-agent-cmd",
    },
    usage: 250,
  };
  expect(serviceState.state).toEqual(expected);
  expect(readJsonFile<TestState>(file)).toEqual(expected);
});

test("FileStateManager.set keeps reloaded disk state if updater produces invalid data", ({
  onTestFinished,
}) => {
  const dir = createTempDir();
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");

  const manager = new FileStateManager<TestState>({
    file,
    parse: (data) => testStateSchema.parse(data),
    defaultValue: () => ({ agents: { test: "test-cmd" } }),
  });

  writeJsonFile(file, {
    agents: { test: "test-cmd", external: "external-cmd" },
    usage: 10,
  });

  expect(() => {
    manager.set((data) => {
      (data as { usage: unknown }).usage = "not-a-number";
    });
  }).toThrow();

  const expected: TestState = {
    agents: { test: "test-cmd", external: "external-cmd" },
    usage: 10,
  };
  expect(manager.state).toEqual(expected);
  expect(readJsonFile<TestState>(file)).toEqual(expected);
});

test("writeJsonFile writes atomically without leaving temp files", ({ onTestFinished }) => {
  const dir = createTempDir();
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "nested", "state.json");

  writeJsonFile(file, { hello: "world" });
  expect(readJsonFile(file)).toEqual({ hello: "world" });
  expect(fs.readdirSync(path.dirname(file))).toEqual(["state.json"]);
});
