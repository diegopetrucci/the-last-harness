import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { deliverTimeoutRequest } from "../../src/runs/background/control-channel.ts";

// Deliver the runner's timeout only after the child has exited and the log is closing.
if (/^subagent-runner\.[jt]s$/.test(path.basename(process.argv[1] ?? ""))) {
  const original = fs.createWriteStream;
  fs.createWriteStream = (file, options) => {
    if (path.basename(file) !== "output-0.log") return original(file, options);
    const asyncDir = path.dirname(file);
    return original(file, {
      ...options,
      fs: {
        open: fs.open,
        write: fs.write,
        close(fd, callback) {
          fs.close(fd, (error) => {
            if (error) return callback(error);
            deliverTimeoutRequest({ asyncDir, source: "log-close-test" });
            const deadline = Date.now() + 5000;
            const poll = setInterval(() => {
              const status = JSON.parse(
                fs.readFileSync(path.join(asyncDir, "status.json"), "utf8"),
              );
              if (!status.steps[0].timedOut && Date.now() < deadline) return;
              clearInterval(poll);
              if (status.steps[0].timedOut)
                fs.writeFileSync(path.join(asyncDir, "timeout-during-close"), "");
              callback();
            }, 10);
          });
        },
      },
    });
  };
  syncBuiltinESMExports();
}
