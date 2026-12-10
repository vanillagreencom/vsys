import type { ProcessMessage, ProcessReply } from "./process-thread";
import { ProcessCollector } from "./procs";

declare const self: Worker;

/**
 * One collector for the life of this thread, set up by the host's first
 * message, and one answer per request after it. The host sends a request
 * only after the last one settled, and stops this thread by ending it.
 */
let collector: ProcessCollector | undefined;

function read(
  source: ProcessCollector,
  message: Exclude<ProcessMessage, { kind: "setup" }>,
) {
  switch (message.kind) {
    case "collect":
      return source.read(message.request);
    case "herdr-core":
      return source.readHerdrCore();
    case "files":
      return source.files(message.pids, message.dirs);
  }
}

self.onmessage = (event: MessageEvent<ProcessMessage>) => {
  const message = event.data;
  switch (message.kind) {
    case "setup":
      collector = new ProcessCollector(
        message.config,
        message.ticksPerSecond,
        message.pageSize,
        message.tools,
      );
      return;
    case "collect":
    case "herdr-core":
    case "files": {
      let reply: ProcessReply;
      try {
        if (!collector)
          throw new Error("Process thread was asked to read before its setup");
        reply = {
          kind: "answer",
          id: message.id,
          value: read(collector, message),
        };
      } catch (error) {
        reply = {
          kind: "failed",
          id: message.id,
          message: error instanceof Error ? error.message : String(error),
        };
      }
      self.postMessage(JSON.stringify(reply));
      return;
    }
    default: {
      const unhandled: never = message;
      throw new Error(
        `Process thread received an unknown message: ${JSON.stringify(unhandled)}`,
      );
    }
  }
};
