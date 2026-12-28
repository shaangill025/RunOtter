import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

// It starts no container. With no Docker, it fails: a test that is silently absent would look like a success.
it("the Docker daemon answers", () => {
  const version = execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 20_000 });
  expect(version.trim()).toMatch(/^\d+\./);
});
