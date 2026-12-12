import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  ensureReadOnlyWorkspaceSkillMountSources,
  resolveCreatedMountSourceDirectories,
} from "./workspace-mounts.js";

// fs-safe resolves paths with native path.resolve before walking to the
// existing ancestor, so on Windows it reports the ancestor with native
// backslash separators while the sandbox host-path normalizer produces
// forward-slash drive paths. Doubling the separators reproduces that
// same-form mismatch on POSIX hosts, where the real helpers collapse to one.
vi.mock("../../infra/fs-safe.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../infra/fs-safe.js")>();
  return {
    ...original,
    findExistingAncestor: async (filePath: string) => {
      const ancestor = await original.findExistingAncestor(filePath);
      return ancestor === null ? null : ancestor.replaceAll("/", "//");
    },
  };
});

const dirs = useAutoCleanupTempDirTracker(afterEach);
function makeTempWorkspace() {
  const workspace = dirs.make("openclaw-sandbox-mounts-ancestor-form-");
  return workspace;
}

describe("resolveCreatedMountSourceDirectories", () => {
  it("collects directories up to a Windows ancestor reported in native form", () => {
    expect(
      resolveCreatedMountSourceDirectories("C:/Users/dev/ws/skills", "C:\\Users\\dev\\ws"),
    ).toEqual(["C:/Users/dev/ws/skills"]);
  });

  it("collects every created level between a deep source and its ancestor", () => {
    expect(
      resolveCreatedMountSourceDirectories("C:/Users/dev/ws/skills", "C:\\Users\\dev"),
    ).toEqual(["C:/Users/dev/ws/skills", "C:/Users/dev/ws"]);
  });

  it("returns nothing when the source already is the ancestor", () => {
    expect(resolveCreatedMountSourceDirectories("/tmp/ws/skills", "/tmp/ws/skills")).toEqual([]);
  });

  it("keeps POSIX host paths unchanged", () => {
    expect(resolveCreatedMountSourceDirectories("/tmp/ws/skills", "/tmp/ws")).toEqual([
      "/tmp/ws/skills",
    ]);
  });

  it("stops at a filesystem root instead of looping forever", () => {
    expect(resolveCreatedMountSourceDirectories("/a/b", "/elsewhere")).toEqual(["/a/b", "/a"]);
  });
});

describe("ensureReadOnlyWorkspaceSkillMountSources ancestor form mismatch", () => {
  it("terminates when the reported ancestor uses a different path form", async () => {
    const workspaceDir = makeTempWorkspace();
    const created = await ensureReadOnlyWorkspaceSkillMountSources({
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      workdir: "/workspace",
      workspaceAccess: "none",
    });
    expect(created).toEqual([
      path.join(workspaceDir, "skills"),
      path.join(workspaceDir, ".agents", "skills"),
      path.join(workspaceDir, ".agents"),
    ]);
    expect(fs.existsSync(path.join(workspaceDir, "skills"))).toBe(true);
    expect(fs.existsSync(path.join(workspaceDir, ".agents", "skills"))).toBe(true);
  });
});
