import { AsyncLocalStorage } from "node:async_hooks";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "@jest/globals";
import { TasksQueueService } from "../../src/tasks-queue.service.js";
import type { TaskContext } from "../../src/tasks-model.js";
import { TasksWorker } from "../../src/tasks-worker.js";
import { BaseIntegrationTest } from "./base-integration-test.js";

class QueueIntegrationTest extends BaseIntegrationTest {}

class CallbackWorker extends TasksWorker {
  onProcess: ((context: TaskContext) => Promise<void>) | undefined;

  override async process(_payload: any, context: TaskContext): Promise<void> {
    if (this.onProcess) {
      await this.onProcess(context);
    }
  }
}

const waitForTask = (queue: string) =>
  new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`Timed out waiting for ${queue}`)),
      5000,
    );
    const worker = workers.get(queue);
    if (!worker) {
      clearTimeout(timeout);
      reject(new Error(`No worker registered for ${queue}`));
      return;
    }
    worker.onProcess = async () => {
      clearTimeout(timeout);
      worker.onProcess = undefined;
      resolve();
    };
  });

const workers = new Map<string, CallbackWorker>();

describe("Caller transaction scheduling integration", () => {
  const test = new QueueIntegrationTest();
  const loopInterval = 60_000;
  let service: TasksQueueService;

  beforeAll(async () => {
    await test.start();
    service = new TasksQueueService(
      test.tasksQueueDao,
      test.manageTasksQueueService,
      { concurrency: 1, runAuxiliaryWorker: false, loopInterval },
    );
    for (const queue of ["caller-transaction", "als-isolation"]) {
      const worker = new CallbackWorker();
      workers.set(queue, worker);
      service.registerWorker(queue, worker);
    }
    service.start();
  });

  afterAll(async () => {
    await service.stop();
    workers.clear();
    await test.stop();
  });

  beforeEach(async () => {
    await test.reset();
    for (const worker of workers.values()) {
      worker.onProcess = undefined;
    }
  });

  it("rolls back a task scheduled through a caller client", async () => {
    const client = await test.db.connect();
    let taskId: number;
    try {
      await client.query("BEGIN");
      const scheduled = await service.schedule(
        { queue: "caller-transaction" },
        { client },
      );
      taskId = scheduled.get;
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    const result = await test.db.query(
      "select id from tasks_queue where id = $1",
      [taskId!],
    );
    expect(result.rowCount).toBe(0);
  });

  it("waits for commit and notifyQueue before processing a caller-transaction task", async () => {
    const client = await test.db.connect();
    let taskId: number;
    try {
      await client.query("BEGIN");
      const scheduled = await service.schedule(
        { queue: "caller-transaction" },
        { client },
      );
      taskId = scheduled.get;

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(
        await test.db.query("select id from tasks_queue where id = $1", [
          taskId,
        ]),
      ).toMatchObject({ rowCount: 0 });
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const processed = waitForTask("caller-transaction");
    service.notifyQueue("caller-transaction");
    await expect(processed).resolves.toBeUndefined();
  });

  it("does not pass the scheduling caller's AsyncLocalStorage context to workers", async () => {
    const als = new AsyncLocalStorage<{ tx: number }>();
    const worker = workers.get("als-isolation")!;
    let observedStore: { tx: number } | undefined;
    let taskProcessed = false;
    let resolveProcessed!: () => void;
    let processTimeout: NodeJS.Timeout;
    const processed = new Promise<void>((resolve, reject) => {
      resolveProcessed = () => {
        clearTimeout(processTimeout);
        resolve();
      };
      processTimeout = setTimeout(
        () => reject(new Error("Timed out waiting for the worker")),
        5000,
      );
    });
    worker.onProcess = async () => {
      observedStore = als.getStore();
      taskProcessed = true;
      worker.onProcess = undefined;
      resolveProcessed();
    };

    await als.run({ tx: 1 }, async () => {
      await service.schedule({ queue: "als-isolation" });
    });

    await expect(processed).resolves.toBeUndefined();

    expect(taskProcessed).toBe(true);
    expect(observedStore).toBeUndefined();
  });
});
