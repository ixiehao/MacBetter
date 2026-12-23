import { appendFileSync } from "node:fs";

export default class PublicLayoutReporter {
  onBegin(_config, suite) {
    this.tests = suite.allTests();
  }

  onEnd({ status }) {
    const counts = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
    for (const test of this.tests ?? []) counts[test.outcome()]++;

    const summary = [
      `Layout checks: ${status}`,
      `Expected: ${counts.expected} · Unexpected: ${counts.unexpected} · Flaky: ${counts.flaky} · Skipped: ${counts.skipped}`
    ];
    process.stdout.write(`${summary.join("\n")}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${summary.join("\n\n")}\n`);
    }
  }
}
