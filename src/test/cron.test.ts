/*
Coverage checklist:

- /cron
  - [x] bare help output
  - [x] status
  - [x] start
  - [x] stop
  - [x] add
  - [ ] add rejects missing delivery target
  - [ ] add rejects invalid args
  - [ ] add rejects invalid id
  - [ ] add rejects invalid schedule
  - [ ] add refreshes runner
  - [x] add --once flag
  - [x] update
  - [x] list
  - [x] show
  - [ ] show unknown id
  - [x] enable
  - [ ] enable unknown id
  - [x] disable
  - [ ] disable unknown id
  - [x] delete
  - [ ] delete unknown id
  - [x] runner executes repl cron job through handler prompt
  - [x] runner renews stale session when cron prompt crosses daily boundary
  - [ ] runner records failed delivery
  - [x] runner disables once job after successful run
  - [x] runner disables once job after failed run
*/

import { expect, test, vi } from "vitest";
import { writeJsonFile } from "../utils/fs.ts";
import { advanceTimersTo, waitUntil } from "./helper.ts";
import { createHandlerTester } from "./tester.ts";

test("cron auto reloads external cron file changes", async ({ onTestFinished }) => {
  // Timeline:
  // - 07:00: runner starts with no jobs.
  // - 07:00: write file-job directly to cron.json.
  // - 07:00: watcher polls, reloads, and refreshes the scheduler.
  // - 07:02: file-job fires with hello-from-file.
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();

  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });
  expect(await session.request("/cron list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    No cron jobs."
  `);

  const externalTester = await createHandlerTester({
    home: tester.config.home,
    start: false,
  });
  expect(
    await externalTester
      .createSession("test", { metadata: { cronDeliveryTarget: { repl: true } } })
      .request("/cron add file-job 2 * * * * -- hello-from-file"),
  ).toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: file-job"
  `);

  vi.advanceTimersByTime(1250);
  expect(await session.request("/cron list --full")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - file-job [enabled]
      schedule: 2 * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: 2026-04-18T07:02:00+07:00
      last: none"
  `);

  {
    using consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    writeJsonFile(tester.config.cronFile, {
      version: 12.34,
      jobs: {},
    });
    vi.advanceTimersByTime(1250);
    expect(consoleError.mock.calls).toMatchInlineSnapshot(`
      [
        [
          "[cron] Failed to reload cron jobs after external cron file change: [
        {
          "code": "invalid_value",
          "values": [
            1
          ],
          "path": [
            "version"
          ],
          "message": "Invalid input: expected 1"
        }
      ]",
        ],
      ]
    `);
  }
  expect(await session.request("/cron list --full")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - file-job [enabled]
      schedule: 2 * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: 2026-04-18T07:02:00+07:00
      last: none"
  `);

  advanceTimersTo("2026-04-18T07:02:00+07:00");
  await waitUntil(() => tester.cronDeliveries.length > 0);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`
    [
      "[cron: file-job at 07:02]
    echo: <trigger_metadata>
    trigger: cron
    cron_id: file-job
    scheduled_at: 2026-04-18T07:02:00+07:00
    started_at: 2026-04-18T07:02:00+07:00
    timezone: Asia/Jakarta
    session_name: test
    </trigger_metadata>

    hello-from-file
    ",
    ]
  `);
});

test("cron add and update preserve multiline prompt bodies", async () => {
  const tester = await createHandlerTester();
  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });

  expect(await session.request("/cron add multiline * * * * * -- first\n\nsecond -- later"))
    .toMatchInlineSnapshot(`
      "[⚙️ System]
      Added cron job: multiline"
    `);
  expect(tester.cronStore.getJob("multiline")?.prompt).toBe("first\n\nsecond -- later");

  expect(await session.request("/cron update multiline * * * * * -- updated\n- one\n- two"))
    .toMatchInlineSnapshot(`
      "[⚙️ System]
      Updated cron job: multiline"
    `);
  expect(tester.cronStore.getJob("multiline")?.prompt).toBe("updated\n- one\n- two");
});

test("cron command", async ({ onTestFinished }) => {
  // Timeline:
  // - 07:00: add test-job for every minute.
  // - 07:01: test-job fires with hello-cron.
  // - 07:01: add other-job for minute 3, disable test-job.
  // - 07:03: other-job fires with its added prompt, hello-other.
  // - 07:03: update other-job to minute 4, then update its prompt.
  // - 07:04: other-job fires with its updated prompt, hello-updated.
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();

  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });
  expect(await session.request("/cron status")).toMatchInlineSnapshot(`
    "[⚙️ System]
    cron runner: running
    jobs: 0
    enabled jobs: 0"
  `);
  expect(await session.request("/cron stop")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Cron runner stopped."
  `);
  expect(await session.request("/cron status")).toMatchInlineSnapshot(`
    "[⚙️ System]
    cron runner: stopped
    jobs: 0
    enabled jobs: 0"
  `);
  expect(await session.request("/cron start")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Cron runner started."
  `);
  expect(await session.request("/cron status")).toMatchInlineSnapshot(`
    "[⚙️ System]
    cron runner: running
    jobs: 0
    enabled jobs: 0"
  `);
  expect(await session.request("/cron add test-job * * * * * -- hello-cron"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: test-job"
  `);
  expect(await session.request("/cron list --full")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - test-job [enabled]
      schedule: * * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: 2026-04-18T07:01:00+07:00
      last: none"
  `);
  expect(await session.request("/cron list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Apr 18 (Sat) | 07:01 | test-job"
  `);
  expect(await session.request("/cron show test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: test-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:01:00+07:00
    last: none
    prompt: hello-cron"
  `);
  expect(await session.request("/cron status")).toMatchInlineSnapshot(`
    "[⚙️ System]
    cron runner: running
    jobs: 1
    enabled jobs: 1"
  `);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`[]`);

  advanceTimersTo("2026-04-18T07:01:00+07:00");
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`[]`);
  expect(await session.request("/cron show test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: test-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:02:00+07:00
    last: running, scheduled 2026-04-18T07:01:00+07:00
    prompt: hello-cron"
  `);

  await waitUntil(() => tester.cronDeliveries.length > 0);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`
    [
      "[cron: test-job at 07:01]
    echo: <trigger_metadata>
    trigger: cron
    cron_id: test-job
    scheduled_at: 2026-04-18T07:01:00+07:00
    started_at: 2026-04-18T07:01:00+07:00
    timezone: Asia/Jakarta
    session_name: test
    </trigger_metadata>

    hello-cron
    ",
    ]
  `);
  expect(await session.request("/cron show test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: test-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:02:00+07:00
    last: succeeded, scheduled 2026-04-18T07:01:00+07:00, finished 2026-04-18T07:01:00+07:00
    prompt: hello-cron"
  `);
  tester.cronDeliveries.length = 0;

  expect(await session.request("/cron add other-job 3 * * * * -- hello-other"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: other-job"
  `);
  expect(await session.request("/cron disable test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Disabled cron job: test-job"
  `);
  expect(await session.request("/cron list --full")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - test-job [disabled]
      schedule: * * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: none
      last: succeeded, scheduled 2026-04-18T07:01:00+07:00, finished 2026-04-18T07:01:00+07:00

    - other-job [enabled]
      schedule: 3 * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: 2026-04-18T07:03:00+07:00
      last: none"
  `);
  expect(await session.request("/cron list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Apr 18 (Sat) | 07:03 | other-job

    disabled:
    - test-job"
  `);

  advanceTimersTo("2026-04-18T07:03:00+07:00");
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`[]`);
  expect(await session.request("/cron show other-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: other-job
    enabled: yes
    once: no
    schedule: 3 * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T08:03:00+07:00
    last: running, scheduled 2026-04-18T07:03:00+07:00
    prompt: hello-other"
  `);

  await waitUntil(() => tester.cronDeliveries.length > 0);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`
    [
      "[cron: other-job at 07:03]
    echo: <trigger_metadata>
    trigger: cron
    cron_id: other-job
    scheduled_at: 2026-04-18T07:03:00+07:00
    started_at: 2026-04-18T07:03:00+07:00
    timezone: Asia/Jakarta
    session_name: test
    </trigger_metadata>

    hello-other
    ",
    ]
  `);
  tester.cronDeliveries.length = 0;

  expect(await session.request("/cron update other-job 4 * * * *")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Updated cron job: other-job"
  `);
  expect(await session.request("/cron show other-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: other-job
    enabled: yes
    once: no
    schedule: 4 * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:04:00+07:00
    last: succeeded, scheduled 2026-04-18T07:03:00+07:00, finished 2026-04-18T07:03:00+07:00
    prompt: hello-other"
  `);
  expect(await session.request("/cron update other-job 4 * * * * -- hello-updated"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Updated cron job: other-job"
  `);

  advanceTimersTo("2026-04-18T07:04:00+07:00");
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`[]`);
  expect(await session.request("/cron show other-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: other-job
    enabled: yes
    once: no
    schedule: 4 * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T08:04:00+07:00
    last: running, scheduled 2026-04-18T07:04:00+07:00
    prompt: hello-updated"
  `);

  await waitUntil(() => tester.cronDeliveries.length > 0);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`
    [
      "[cron: other-job at 07:04]
    echo: <trigger_metadata>
    trigger: cron
    cron_id: other-job
    scheduled_at: 2026-04-18T07:04:00+07:00
    started_at: 2026-04-18T07:04:00+07:00
    timezone: Asia/Jakarta
    session_name: test
    </trigger_metadata>

    hello-updated
    ",
    ]
  `);
  expect(await session.request("/cron list --full")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - test-job [disabled]
      schedule: * * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: none
      last: succeeded, scheduled 2026-04-18T07:01:00+07:00, finished 2026-04-18T07:01:00+07:00

    - other-job [enabled]
      schedule: 4 * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: 2026-04-18T08:04:00+07:00
      last: succeeded, scheduled 2026-04-18T07:04:00+07:00, finished 2026-04-18T07:04:00+07:00"
  `);

  expect(await session.request("/cron enable test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Enabled cron job: test-job"
  `);
  expect(await session.request("/cron status")).toMatchInlineSnapshot(`
    "[⚙️ System]
    cron runner: running
    jobs: 2
    enabled jobs: 2"
  `);
  expect(await session.request("/cron delete test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Deleted cron job: test-job"
  `);
  expect(await session.request("/cron list --full")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - other-job [enabled]
      schedule: 4 * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: 2026-04-18T08:04:00+07:00
      last: succeeded, scheduled 2026-04-18T07:04:00+07:00, finished 2026-04-18T07:04:00+07:00"
  `);
  expect(await session.request("/cron status")).toMatchInlineSnapshot(`
    "[⚙️ System]
    cron runner: running
    jobs: 1
    enabled jobs: 1"
  `);
});

test("cron error delivery", async ({ onTestFinished }) => {
  // Timeline:
  // - 07:00: add test-job for every minute with a failing prompt.
  // - 07:01: test-job starts and records a running state.
  // - 07:01: prompt fails, run records failure, delivery receives an error notice.
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();

  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });
  expect(await session.request("/cron add test-job * * * * * -- __throw_error__"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: test-job"
  `);
  expect(await session.request("/cron show test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: test-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:01:00+07:00
    last: none
    prompt: __throw_error__"
  `);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`[]`);

  advanceTimersTo("2026-04-18T07:01:00+07:00");
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`[]`);
  expect(await session.request("/cron show test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: test-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:02:00+07:00
    last: running, scheduled 2026-04-18T07:01:00+07:00
    prompt: __throw_error__"
  `);

  await waitUntil(() => tester.cronDeliveries.length > 0);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`
    [
      "[cron] test-job failed

    scheduled_at: 2026-04-18T07:01:00+07:00
    started_at: 2026-04-18T07:01:00+07:00
    timezone: Asia/Jakarta
    session_name: test

    Error:
    RequestError: {
      message: 'Internal error',
      code: -32603,
      data: { details: 'simulated error' },
      name: 'RequestError'
    }
    ",
    ]
  `);
  expect(await session.request("/cron show test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: test-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:02:00+07:00
    last: failed, scheduled 2026-04-18T07:01:00+07:00, finished 2026-04-18T07:01:00+07:00, error: RequestError: {
      message: 'Internal error',
      code: -32603,
      data: { details: 'simulated error' },
      name: 'RequestError'
    }
    prompt: __throw_error__"
  `);
  expect(await session.request("/cron list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Apr 18 (Sat) | 07:02 | test-job (failed)"
  `);
});

test("cron suppresses NO_REPLY delivery", async ({ onTestFinished }) => {
  // Timeline:
  // - 07:00: add test-job for every minute with a raw NO_REPLY response.
  // - 07:01: test-job fires, run succeeds, and delivery is suppressed.
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();

  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });
  expect(await session.request("/cron add test-job * * * * * -- __raw:NO_REPLY"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: test-job"
  `);

  advanceTimersTo("2026-04-18T07:01:00+07:00");
  await waitUntil(async () => {
    const output = await session.request("/cron show test-job");
    return output.includes("last: succeeded");
  });
  expect(await session.request("/cron show test-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: test-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:02:00+07:00
    last: succeeded, scheduled 2026-04-18T07:01:00+07:00, finished 2026-04-18T07:01:00+07:00
    prompt: __raw:NO_REPLY"
  `);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`[]`);
});

test("cron with session name", async ({ onTestFinished }) => {
  // Sequence:
  // - Create tg-12345 and tg-12345-678 sessions so --target can target known sessions.
  // - Add tg-job with --target tg-12345 and verify chat-only Telegram delivery.
  // - Update tg-job with --target tg-12345-678 and verify thread Telegram delivery.
  // - Add tg-job2 with --target tg-12345-678 and verify thread Telegram delivery.
  // - Add tg-job3 with a multi-word prompt and verify prompt parsing is preserved.
  // - Add dc-job with --target discord:987654321 and verify Discord delivery target formatting.
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();

  // setup deliver target sessions
  const targetSession1 = tester.createSession("tg-12345");
  await targetSession1.request("hello");
  const targetSession2 = tester.createSession("tg-12345-678");
  await targetSession2.request("hello");
  const targetSession3 = tester.createSession("discord:987654321");
  await targetSession3.request("hello");

  // setup cron from repl
  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });

  // With only chatId
  expect(await session.request("/cron add tg-job * * * * * --target tg-12345 -- hello-cron"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: tg-job"
  `);
  expect(await session.request("/cron show tg-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: tg-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: tg-12345
    delivery target: telegram:12345
    next: 2026-04-18T07:01:00+07:00
    last: none
    prompt: hello-cron"
  `);
  expect(
    await session.request("/cron update tg-job 2 * * * * --target tg-12345-678 -- hello-updated"),
  ).toMatchInlineSnapshot(`
    "[⚙️ System]
    Updated cron job: tg-job"
  `);
  expect(await session.request("/cron show tg-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: tg-job
    enabled: yes
    once: no
    schedule: 2 * * * *
    timezone: Asia/Jakarta
    target session: tg-12345-678
    delivery target: telegram:12345/678
    next: 2026-04-18T07:02:00+07:00
    last: none
    prompt: hello-updated"
  `);

  // With chatId and messageThreadId
  expect(await session.request("/cron add tg-job2 * * * * * --target tg-12345-678 -- hello-thread"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: tg-job2"
  `);
  expect(await session.request("/cron show tg-job2")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: tg-job2
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: tg-12345-678
    delivery target: telegram:12345/678
    next: 2026-04-18T07:01:00+07:00
    last: none
    prompt: hello-thread"
  `);

  // Multi-word prompt with sessionName
  expect(await session.request("/cron add tg-job3 * * * * * --target tg-12345 -- hello world"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: tg-job3"
  `);
  expect(await session.request("/cron show tg-job3")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: tg-job3
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: tg-12345
    delivery target: telegram:12345
    next: 2026-04-18T07:01:00+07:00
    last: none
    prompt: hello world"
  `);

  expect(
    await session.request("/cron add dc-job * * * * * --target discord:987654321 -- hello-discord"),
  ).toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: dc-job"
  `);
  expect(await session.request("/cron show dc-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: dc-job
    enabled: yes
    once: no
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: discord:987654321
    delivery target: discord:987654321
    next: 2026-04-18T07:01:00+07:00
    last: none
    prompt: hello-discord"
  `);
});

test("cron run history is bounded to 5 per job", async ({ onTestFinished }) => {
  // Timeline:
  // - 07:00: add test-job for every minute with a NO_REPLY prompt.
  // - 07:01 – 07:07: test-job fires 7 times.
  // - After all 7 runs, only the latest 5 should be retained in cron-state.json.
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();
  const { cronStore } = tester;

  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });
  expect(await session.request("/cron add test-job * * * * * -- __raw:NO_REPLY"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: test-job"
  `);

  // Fire test-job 7 times, one minute at a time.
  for (let i = 1; i <= 7; i++) {
    advanceTimersTo(`2026-04-18T07:0${i}:00+07:00`);
    await waitUntil(async () => {
      const output = await session.request("/cron show test-job");
      return output.includes(`scheduled 2026-04-18T07:0${i}:00+07:00, finished`);
    });
  }

  const runs = Object.keys(cronStore.stateFile.state.runs["test-job"]);
  expect(runs).toHaveLength(5);
  expect(runs.sort()).toEqual([
    "2026-04-18T00:03:00Z",
    "2026-04-18T00:04:00Z",
    "2026-04-18T00:05:00Z",
    "2026-04-18T00:06:00Z",
    "2026-04-18T00:07:00Z",
  ]);
});

test("cron runner renews stale session after daily boundary", async ({ onTestFinished }) => {
  // Timeline:
  // - 03:30: enable daily renewal at 04:00 and create __testSession1.
  // - 03:30: add renew-job for 04:30.
  // - 04:30: renew-job crosses the boundary and uses __testSession2.
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T03:30:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();

  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });

  expect(await session.request("/session config renew=daily:4")).toMatchInlineSnapshot(`
    "[⚙️ System]
    verbose: thinking
    renew: daily at 04:00 Asia/Jakarta"
  `);
  expect(await session.request("__session")).toMatchInlineSnapshot(`"session: __testSession1"`);

  expect(
    await session.request(
      "/cron add renew-job 30 4 * * * -- __include_session__ cron-after-boundary",
    ),
  ).toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: renew-job"
  `);

  advanceTimersTo("2026-04-18T04:30:00+07:00");

  await waitUntil(() => tester.cronDeliveries.length > 0);
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`
    [
      "[cron: renew-job at 04:30]
    session: __testSession2
    <trigger_metadata>
    trigger: cron
    cron_id: renew-job
    scheduled_at: 2026-04-18T04:30:00+07:00
    started_at: 2026-04-18T04:30:00+07:00
    timezone: Asia/Jakarta
    session_name: test
    </trigger_metadata>

     cron-after-boundary",
    ]
  `);
});

test("cron one-shot: disabled after successful run", async ({ onTestFinished }) => {
  // Timeline:
  // - 07:00: add once-job for every minute with NO_REPLY prompt.
  // - 07:01: once-job fires; run succeeds; job is disabled automatically.
  // - 07:02: scheduler no longer fires once-job (it is disabled).
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();

  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });
  expect(await session.request("/cron add once-job * * * * * --once -- __raw:NO_REPLY"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: once-job"
  `);
  expect(await session.request("/cron show once-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: once-job
    enabled: yes
    once: yes
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: 2026-04-18T07:01:00+07:00
    last: none
    prompt: __raw:NO_REPLY"
  `);
  expect(await session.request("/cron list --full")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - once-job [enabled, once]
      schedule: * * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: 2026-04-18T07:01:00+07:00
      last: none"
  `);
  expect(await session.request("/cron list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    Apr 18 (Sat) | 07:01 | once-job (once)"
  `);

  advanceTimersTo("2026-04-18T07:01:00+07:00");
  await waitUntil(async () => {
    const output = await session.request("/cron show once-job");
    return output.includes("last: succeeded");
  });

  expect(await session.request("/cron show once-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: once-job
    enabled: no
    once: yes
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: none
    last: succeeded, scheduled 2026-04-18T07:01:00+07:00, finished 2026-04-18T07:01:00+07:00
    prompt: __raw:NO_REPLY"
  `);
  expect(await session.request("/cron list --full")).toMatchInlineSnapshot(`
    "[⚙️ System]
    - once-job [disabled, once]
      schedule: * * * * *
      timezone: Asia/Jakarta
      target session: test
      delivery target: repl
      next: none
      last: succeeded, scheduled 2026-04-18T07:01:00+07:00, finished 2026-04-18T07:01:00+07:00"
  `);
  expect(await session.request("/cron list")).toMatchInlineSnapshot(`
    "[⚙️ System]
    disabled:
    - once-job (once)"
  `);

  // Confirm no second delivery after 07:02.
  advanceTimersTo("2026-04-18T07:02:00+07:00");
  await waitUntil(async () => {
    const output = await session.request("/cron show once-job");
    return output.includes("enabled: no");
  });
  expect(tester.cronDeliveries).toMatchInlineSnapshot(`[]`);
});

test("cron one-shot: disabled after failed run", async ({ onTestFinished }) => {
  // Timeline:
  // - 07:00: add once-job for every minute with a failing prompt.
  // - 07:01: once-job fires; run fails; job is still disabled.
  vi.useFakeTimers({
    now: Date.parse("2026-04-18T07:00:00+07:00"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const tester = await createHandlerTester();

  const session = tester.createSession("test", {
    metadata: { cronDeliveryTarget: { repl: true } },
  });
  expect(await session.request("/cron add once-job * * * * * --once -- __throw_error__"))
    .toMatchInlineSnapshot(`
    "[⚙️ System]
    Added cron job: once-job"
  `);

  advanceTimersTo("2026-04-18T07:01:00+07:00");
  await waitUntil(() => tester.cronDeliveries.length > 0);

  // Job is disabled even after a failed run.
  expect(await session.request("/cron show once-job")).toMatchInlineSnapshot(`
    "[⚙️ System]
    id: once-job
    enabled: no
    once: yes
    schedule: * * * * *
    timezone: Asia/Jakarta
    target session: test
    delivery target: repl
    next: none
    last: failed, scheduled 2026-04-18T07:01:00+07:00, finished 2026-04-18T07:01:00+07:00, error: RequestError: {
      message: 'Internal error',
      code: -32603,
      data: { details: 'simulated error' },
      name: 'RequestError'
    }
    prompt: __throw_error__"
  `);
});
