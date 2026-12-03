import { AsyncResource } from "node:async_hooks";
import { option, Option } from "scats";
import log4js from "log4js";
import { ScheduledTask } from "./tasks-model.js";
import { TimeUtils } from "./time-utils.js";
import { Clock, SystemClock } from "./clock.js";
import { MetricsService } from "application-metrics";
import { poolMetricName } from "./metrics-utils.js";

const defaultLoopInterval = TimeUtils.minute;

enum PipelineNextOperationType {
  PollNext,
  Sleep,
}

type PipelineNextOperation =
  | { type: PipelineNextOperationType.PollNext }
  | { type: PipelineNextOperationType.Sleep; delayMs: number };

const PipelineNextOperationFactory = {
  pollNext: {
    type: PipelineNextOperationType.PollNext,
  } as PipelineNextOperation,
  sleep: (delayMs: number = defaultLoopInterval): PipelineNextOperation => ({
    type: PipelineNextOperationType.Sleep,
    delayMs,
  }),
};

const logger = log4js.getLogger("TasksPipeline");

const noop: () => void = () => {
  // nothing to do
};

export interface TasksPipelineState {
  maxConcurrentTasks: number;
  tasksInProcess: number;
  loopRunning: boolean;
  loopStartedAt: number;
  lastPollStartedAt: number;
  lastPollFinishedAt: number;
  lastSuccessfulPollAt: number;
  lastPollDurationMs: number;
  nextLoopTime: number;
}

/**
 * Class responsible for polling and processing tasks from a queue.
 * Tasks are processed concurrently, with a limit on the maximum number of concurrently running tasks.
 */
export class TasksPipeline {
  // AsyncLocalStorage from a caller (for example an open transaction) must not leak into pool loops or tasks.
  private readonly runDetached = AsyncResource.bind(
    <T>(fn: () => T): T => fn(),
  );
  private tasksInProcess = 0;
  private loopRunning = false;
  // a wake-up that arrived while a loop was running; the loop polls once more instead of losing it
  private loopRequested = false;
  private nextLoopTime = 0;
  private periodicTaskFetcher: NodeJS.Timeout | null = null;
  private stopRequested = false;
  private tasksCountListener: (n: number) => void = noop;
  private readonly loopTimer: () => Promise<void>;
  private loopStartedAt = 0;
  private lastPollStartedAt = 0;
  private lastPollFinishedAt = 0;
  private lastSuccessfulPollAt = 0;
  private lastPollDurationMs = 0;

  /**
   * Creates an instance of TasksPipeline.
   *
   * @param maxConcurrentTasks Maximum number of tasks to be processed concurrently.
   * @param pollNextTask A function to fetch the next task to process.
   * @param peekNextStartAfter a function to fetch next start_after value to reduce sleep time
   * @param processTask A function that processes a fetched task.
   * @param loopInterval Interval in milliseconds between polling attempts if no tasks are found.
   */
  constructor(
    private readonly maxConcurrentTasks: number,
    private readonly pollNextTask: () => Promise<Option<ScheduledTask>>,
    private readonly peekNextStartAfter: () => Promise<Option<Date>>,
    private readonly processTask: (t: ScheduledTask) => Promise<void>,
    private readonly loopInterval = defaultLoopInterval,
    private readonly clock: Clock = new SystemClock(),
    private readonly poolName: string = "default",
  ) {
    this.registerMetrics();
    this.loopTimer = async () => {
      this.periodicTaskFetcher = null;
      let sleepInterval = this.loopInterval;
      try {
        sleepInterval = await this.loop();
      } finally {
        if (!this.periodicTaskFetcher) {
          this.nextLoopTime = this.nowMs() + sleepInterval;
          this.periodicTaskFetcher = setTimeout(
            () => this.runDetached(() => this.loopTimer()),
            Math.min(this.loopInterval, sleepInterval),
          );
        }
      }
    };
  }

  /**
   * Starts the periodic task polling loop.
   */
  start() {
    this.stopRequested = false;
    option(this.periodicTaskFetcher).foreach((t) => clearTimeout(t));

    this.nextLoopTime = this.nowMs() + 1;
    this.periodicTaskFetcher = setTimeout(
      () => this.runDetached(() => this.loopTimer()),
      1,
    );
  }

  async runOnce(): Promise<void> {
    await this.loop();
  }

  getState(): TasksPipelineState {
    return {
      maxConcurrentTasks: this.maxConcurrentTasks,
      tasksInProcess: this.tasksInProcess,
      loopRunning: this.loopRunning,
      loopStartedAt: this.loopStartedAt,
      lastPollStartedAt: this.lastPollStartedAt,
      lastPollFinishedAt: this.lastPollFinishedAt,
      lastSuccessfulPollAt: this.lastSuccessfulPollAt,
      lastPollDurationMs: this.lastPollDurationMs,
      nextLoopTime: this.nextLoopTime,
    };
  }

  /**
   * Stops the task polling loop and waits for all running tasks to complete.
   */
  async stop() {
    this.stopRequested = true;
    option(this.periodicTaskFetcher).foreach((t) => clearTimeout(t));
    if (this.tasksInProcess > 0) {
      await new Promise<void>((resolve) => {
        this.tasksCountListener = (n) => {
          if (n <= 0) {
            this.tasksCountListener = noop;
            resolve();
          }
        };
      });
    }
  }

  /**
   * Triggers the polling loop immediately.
   *
   * If a loop is already running, it polls once more after it finishes, so a task
   * scheduled while the loop was busy is not left waiting for `loopInterval`.
   */
  triggerLoop() {
    if (this.stopRequested) {
      return;
    }
    if (this.loopRunning) {
      this.loopRequested = true;
    } else {
      setTimeout(() => this.runDetached(() => this.loop()), 1);
    }
  }

  /**
   * Internal method that performs a single polling loop.
   * It attempts to fetch and start processing tasks until the maximum number of concurrent tasks is reached.
   */
  private async loop() {
    if (this.loopRunning || this.stopRequested) {
      // the running loop may have already polled, so ask it to poll again when it finishes
      if (this.loopRunning && !this.stopRequested) {
        this.loopRequested = true;
      }
      return this.loopInterval;
    }
    this.loopRunning = true;
    this.loopRequested = false;
    this.loopStartedAt = this.nowMs();
    this.lastPollStartedAt = this.loopStartedAt;
    MetricsService.counter(
      poolMetricName(this.poolName, "loop_poll_started_total"),
    ).inc();
    let sleepInterval = this.loopInterval;
    let completedSuccessfully = false;
    try {
      let nextOp = PipelineNextOperationFactory.pollNext;
      while (nextOp.type !== PipelineNextOperationType.Sleep) {
        if (
          this.tasksInProcess < this.maxConcurrentTasks &&
          !this.stopRequested
        ) {
          nextOp = await this.fetchNextTask();
        } else {
          nextOp = PipelineNextOperationFactory.sleep(this.loopInterval);
        }
      }
      sleepInterval = Math.min(nextOp.delayMs, this.loopInterval);
      completedSuccessfully = true;
    } finally {
      const finishedAt = this.nowMs();
      this.lastPollFinishedAt = finishedAt;
      this.lastPollDurationMs = finishedAt - this.loopStartedAt;
      if (completedSuccessfully) {
        this.lastSuccessfulPollAt = finishedAt;
      }
      this.loopRunning = false;
      this.loopStartedAt = 0;
      MetricsService.counter(
        poolMetricName(this.poolName, "loop_poll_finished_total"),
      ).inc();
    }

    if (this.loopRequested && !this.stopRequested) {
      this.loopRequested = false;
      setImmediate(() => this.runDetached(() => this.loop()));
    }

    const nextTriggerTime = this.nowMs() + sleepInterval;
    if (this.periodicTaskFetcher && this.nextLoopTime > nextTriggerTime) {
      logger.trace(
        `Resetting loop timer to closer time: from ${new Date(this.nextLoopTime)} to new ${new Date(nextTriggerTime)}`,
      );
      clearTimeout(this.periodicTaskFetcher);
      this.nextLoopTime = nextTriggerTime;
      this.periodicTaskFetcher = setTimeout(
        () => this.runDetached(() => this.loopTimer()),
        Math.min(this.loopInterval, sleepInterval),
      );
    }

    return sleepInterval;
  }

  /**
   * Fetches the next pending task using the poll function and schedules it for processing.
   *
   * @returns The next operation to perform in the loop.
   */
  private async fetchNextTask(): Promise<PipelineNextOperation> {
    const task = await this.pollNextTask();
    return task.match({
      some: async (t) => {
        if (this.stopRequested) {
          return PipelineNextOperationFactory.sleep(this.loopInterval);
        }
        this.tasksInProcess++;
        setImmediate(() => this.runDetached(() => this.processTaskInLoop(t)));
        return this.tasksInProcess < this.maxConcurrentTasks
          ? PipelineNextOperationFactory.pollNext
          : PipelineNextOperationFactory.sleep(this.loopInterval);
      },
      none: async () => {
        if (this.stopRequested) {
          return PipelineNextOperationFactory.sleep(this.loopInterval);
        }
        const nextTimeOpt = await this.peekNextStartAfter();
        const delayMs = nextTimeOpt
          .map((startAfter) => {
            const delay = startAfter.getTime() - this.nowMs();
            return Math.max(0, delay);
          })
          .getOrElseValue(this.loopInterval); // fallback if no future task
        return PipelineNextOperationFactory.sleep(delayMs);
      },
    });
  }

  /**
   * Starts processing a task and handles any errors that might occur.
   * Once processing is finished, triggers the next polling loop.
   *
   * @param t The task to be processed.
   */
  private async processTaskInLoop(t: ScheduledTask): Promise<void> {
    if (this.stopRequested) {
      return;
    }
    try {
      logger.debug(
        `Starting task (id=${t.id}) in queue ${t.queue} (active ${this.tasksInProcess} of ${this.maxConcurrentTasks})`,
      );
      await this.processTask(t);
    } catch (error) {
      logger.warn(`Failed to process task ${t.id} in queue ${t.queue} `, error);
    } finally {
      this.taskIsDone();
      logger.debug(
        `Finished working with task ${t.id} in queue ${t.queue} (active ${this.tasksInProcess} of ${this.maxConcurrentTasks})`,
      );
      setImmediate(() => this.runDetached(() => this.loop()));
    }
  }

  /**
   * Marks a task as completed, decreases the number of active tasks and notifies the listener if needed.
   */
  private taskIsDone() {
    this.tasksInProcess--;
    this.tasksCountListener(this.tasksInProcess);
  }

  private nowMs(): number {
    return this.clock.now().getTime();
  }

  private registerMetrics(): void {
    MetricsService.gauge(
      poolMetricName(this.poolName, "slots_total"),
      () => this.maxConcurrentTasks,
    );
    MetricsService.gauge(
      poolMetricName(this.poolName, "slots_busy"),
      () => this.tasksInProcess,
    );
    MetricsService.gauge(poolMetricName(this.poolName, "loop_running"), () =>
      this.loopRunning ? 1 : 0,
    );
    MetricsService.gauge(
      poolMetricName(this.poolName, "loop_running_ms"),
      () => (this.loopRunning ? this.nowMs() - this.loopStartedAt : 0),
    );
    MetricsService.gauge(
      poolMetricName(this.poolName, "loop_last_poll_duration_ms"),
      () => this.lastPollDurationMs,
    );
    MetricsService.gauge(
      poolMetricName(this.poolName, "loop_last_poll_started_at"),
      () => this.lastPollStartedAt,
    );
    MetricsService.gauge(
      poolMetricName(this.poolName, "loop_last_poll_finished_at"),
      () => this.lastPollFinishedAt,
    );
    MetricsService.gauge(
      poolMetricName(this.poolName, "loop_last_successful_poll_at"),
      () => this.lastSuccessfulPollAt,
    );
    MetricsService.gauge(
      poolMetricName(this.poolName, "loop_next_at"),
      () => this.nextLoopTime,
    );
  }
}
