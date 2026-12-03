import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ScheduleStore } from "@roll-agent/runtime";
import {
  createDaemonRecord,
  removeDaemonRecord,
  writeDaemonRecord,
} from "../../scheduler-host/daemon-record.ts";
import { computeFeishuWebhookSign } from "../../scheduler-host/notifications.ts";
import { resolveScheduleController } from "./ui.ts";
import { createDefaultScheduleController } from "./ui-schedule-controller.ts";

test("UI queries read a legacy-daemon ledger without migration while writes stay fenced", async () => {
  const root = mkdtempSync(join(tmpdir(), "roll-ui-legacy-read-"));
  const oldCwd = process.cwd();
  const oldHome = process.env["HOME"];
  const oldUserProfile = process.env["USERPROFILE"];
  const dataDir = join(root, "ledger");
  const recordPath = join(dataDir, "daemon.json");
  const record = createDaemonRecord("ui-legacy-fixture");
  try {
    process.chdir(root);
    process.env["HOME"] = root;
    process.env["USERPROFILE"] = root;
    writeFileSync(
      join(root, "roll.config.yaml"),
      JSON.stringify({
        scheduler: { "data-dir": dataDir },
        agents: { "data-dir": join(root, "agents") },
      }),
    );
    const emptyController = await createDefaultScheduleController();
    assert.deepEqual(await emptyController.listSchedules(), []);
    assert.deepEqual(await emptyController.listRuns(undefined), []);
    await emptyController.getStatus();
    assert.equal(
      existsSync(dataDir),
      false,
      "UI diagnostic reads must not create a ledger directory",
    );
    const store = new ScheduleStore(dataDir);
    const schedule = store.createSchedule({
      name: "legacy",
      prompt: "noop",
      cwd: root,
      trigger: { kind: "interval", everyMs: 60_000 },
      maxRounds: 2,
    });
    store.close();
    const path = join(dataDir, "schedules.db");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA user_version=8");
    db.close();
    const before = readFileSync(path);
    writeDaemonRecord(recordPath, record);
    const controller = await createDefaultScheduleController();
    const rows = await controller.listSchedules();
    assert.ok(Array.isArray(rows));
    assert.equal(rows.length, 1);
    assert.deepEqual(await controller.listRuns(undefined), []);
    const status = await controller.getStatus();
    assert.ok(typeof status === "object" && status !== null && "daemon" in status);
    assert.ok(
      typeof status.daemon === "object" &&
        status.daemon !== null &&
        "requiresRestart" in status.daemon,
    );
    assert.equal(status.daemon.requiresRestart, true);
    assert.deepEqual(readFileSync(path), before);
    await assert.rejects(async () => controller.pauseSchedule({ id: schedule.id }), /版本不兼容/u);
    assert.deepEqual(readFileSync(path), before);
    removeDaemonRecord(recordPath, record);
    await controller.pauseSchedule({ id: schedule.id });
    const reader = new ScheduleStore(dataDir, { readOnly: true });
    try {
      assert.equal(reader.getSchedule(schedule.id)?.status, "paused");
    } finally {
      reader.close();
    }
  } finally {
    process.chdir(oldCwd);
    if (oldHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = oldHome;
    if (oldUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = oldUserProfile;
    rmSync(root, { recursive: true, force: true });
  }
});

test("roll ui --config 绑定 B 配置时，从目录 A 启动的调度控制器与测试通知仅读取并发送到 B", async () => {
  const root = mkdtempSync(join(tmpdir(), "roll-ui-bound-config-"));
  const dirA = join(root, "dir-a");
  const dirB = join(root, "dir-b");
  const oldCwd = process.cwd();
  const oldHome = process.env["HOME"];
  const oldUserProfile = process.env["USERPROFILE"];
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const received: Array<{ readonly path: string; readonly body: Record<string, unknown> }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      received.push({ path: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, msg: "success" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    process.env["HOME"] = root;
    process.env["USERPROFILE"] = root;
    const ledgerA = join(dirA, "ledger-a");
    const ledgerB = join(dirB, "ledger-b");
    const configBPath = join(dirB, "roll.config.yaml");

    writeFileSync(
      join(dirA, "roll.config.yaml"),
      JSON.stringify({
        scheduler: {
          "data-dir": ledgerA,
          notifications: {
            desktop: false,
            "webhook-url": `http://127.0.0.1:${String(port)}/hook-a`,
            "webhook-secret": "secret-a",
            "webhook-format": "feishu",
          },
        },
      }),
    );
    writeFileSync(
      configBPath,
      JSON.stringify({
        scheduler: {
          "data-dir": ledgerB,
          notifications: {
            desktop: false,
            "webhook-url": `http://127.0.0.1:${String(port)}/hook-b`,
            "webhook-secret": "secret-b",
            "webhook-format": "feishu",
          },
        },
      }),
    );

    // 模拟从目录 A 启动 `roll ui --config <B>`
    process.chdir(dirA);
    const controller = await resolveScheduleController(configBPath);
    assert.ok(controller);

    const status = (await controller.getStatus()) as { readonly dataDir: string };
    assert.equal(status.dataDir, ledgerB);

    const testResult = (await controller.testNotification()) as {
      readonly ok: boolean;
      readonly webhook: { readonly attempted: boolean; readonly ok: boolean };
    };
    assert.equal(testResult.ok, true);
    assert.equal(testResult.webhook.ok, true);
    assert.equal(received.length, 1);
    assert.equal(received[0]?.path, "/hook-b");
    const ts = String(received[0]?.body.timestamp ?? "");
    assert.ok(ts.length > 0);
    assert.equal(received[0]?.body.sign, computeFeishuWebhookSign(ts, "secret-b"));

    // 当绑定目标尚不存在（新建配置未落盘）时，绝不回退串台到目录 A 的配置
    const missingPath = join(root, "uncreated", "roll.config.yaml");
    const freshController = await resolveScheduleController(missingPath);
    assert.ok(freshController);
    const freshStatus = (await freshController.getStatus()) as { readonly dataDir: string };
    assert.notEqual(freshStatus.dataDir, ledgerA);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.chdir(oldCwd);
    if (oldHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = oldHome;
    if (oldUserProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = oldUserProfile;
    rmSync(root, { recursive: true, force: true });
  }
});
